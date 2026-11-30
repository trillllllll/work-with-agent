import type { Prisma, PrismaClient } from '@prisma/client';
import { getAssistantIdentity, isAssistantIdentityId } from '../agent/identities.js';
import { knowledgeHash } from './knowledge-blobs.js';

// Contract for citing original assistant conversations as memory evidence.
// - Evidence ref: { type: 'message', id: <Message.id>, revision: 1, hash: messageEvidenceHash(message) }.
// - A message is citable only when it belongs to an identity with autoMemory enabled and to exactly one
//   AutoMemoryTurn; the turn's topicId is the message's scope.
// - Auto-memory reads one completed turn as a source ('turn', id = turn id) and expands citations of
//   that source into the turn's message refs.
// This module must not import knowledge.ts or auto-memory-types.ts (they import each other at load time).

type Db = Prisma.TransactionClient | PrismaClient;

// The retired writer selects only 'completed'. Persist the direct writer's ownership at completion.
export const DIRECT_TURN_COMPLETE = 'direct_completed';
export const MESSAGE_EVIDENCE_REVISION = 1;
/** Must equal SOURCE_PART_CHARS in auto-memory-types.ts; checked by tests. */
export const CHAT_PART_CHARS = 6_000;
/** A turn with more citable messages is not offered to extraction (evidence lists are capped at 100). */
export const TURN_MESSAGE_LIMIT = 50;
export const LEGACY_EXCERPT_PREFIX = 'auto-chat:';

export type MessageRef = { type: 'message'; id: string; revision: number; hash: string };

export function messageEvidenceHash(message: { role: string; content: string }) {
  return knowledgeHash(JSON.stringify({ role: message.role, content: message.content }));
}

export function messageRef(message: { id: string; role: string; content: string }): MessageRef {
  return { type: 'message', id: message.id, revision: MESSAGE_EVIDENCE_REVISION, hash: messageEvidenceHash(message) };
}

function readIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

export function splitChatText(value: string, size = CHAT_PART_CHARS) {
  const chars = Array.from(value);
  if (!chars.length) return [''];
  const parts: string[] = [];
  for (let index = 0; index < chars.length; index += size) parts.push(chars.slice(index, index + size).join(''));
  return parts;
}

/** Same layout the retired background excerpts used, so legacy rows can be verified against it. */
export function chatTurnText(user: string, assistants: string[]) {
  const parts = [`用户\n\n${user}`];
  for (const content of assistants) parts.push(`助手\n\n${content}`);
  return parts.join('\n\n');
}

export async function identityAllowsMemory(db: Db, conversationId: string) {
  const conversation = await db.conversation.findUnique({ where: { id: conversationId }, select: { identityId: true } });
  // Unknown identities fall back to "work" in getAssistantIdentity; evidence must not inherit that fallback.
  return Boolean(conversation && isAssistantIdentityId(conversation.identityId) && getAssistantIdentity(conversation.identityId).autoMemory);
}

/** The single turn that owns a message, or null when none or more than one claims it. */
export async function turnOfMessage(db: Db, message: { id: string; role: string; conversationId: string }) {
  if (message.role === 'user') {
    const turn = await db.autoMemoryTurn.findUnique({ where: { userMessageId: message.id } });
    return turn && turn.conversationId === message.conversationId ? turn : null;
  }
  const rows = await db.autoMemoryTurn.findMany({ where: { conversationId: message.conversationId, assistantMessageIds: { contains: JSON.stringify(message.id) } }, take: 3 });
  const owners = rows.filter((row) => readIds(row.assistantMessageIds).includes(message.id));
  return owners.length === 1 ? owners[0] : null;
}

export type MessageEvidence = { id: string; conversationId: string; role: 'user' | 'assistant'; content: string; topicId: string | null; hash: string; unavailable: boolean };

/**
 * Resolve one message for evidence. Returns null for messages that are not citable at all
 * (other identities, tool/system rows, no owning turn), which callers report as not found.
 * User text stays citable after a later failure in the same run; assistant text must be completed.
 */
export async function readMessageEvidence(db: Db, messageId: string): Promise<MessageEvidence | null> {
  const message = await db.message.findUnique({ where: { id: messageId }, select: { id: true, conversationId: true, role: true, content: true, status: true } });
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return null;
  if (!(await identityAllowsMemory(db, message.conversationId))) return null;
  const turn = await turnOfMessage(db, message);
  if (!turn) return null;
  const unavailable = message.role === 'assistant' && message.status !== 'completed';
  return { id: message.id, conversationId: message.conversationId, role: message.role, content: message.content, topicId: turn.topicId, hash: messageEvidenceHash(message), unavailable };
}

export async function hasTurnCursor(db: Db, turnId: string) {
  return Boolean(await db.autoMemorySource.findFirst({ where: { sourceType: 'turn', sourceId: turnId }, select: { id: true } }));
}

export type TurnSource = {
  turnId: string;
  conversationId: string;
  topicId: string | null;
  messages: Array<{ id: string; role: 'user' | 'assistant'; content: string }>;
  refs: MessageRef[];
  text: string;
  fingerprint: string;
  pendingReason: string | null;
};

/**
 * Read a finished work-assistant turn as an extraction source. Returns null when the turn must not be
 * offered: not completed, its run did not complete, other identity, already archived as a legacy excerpt,
 * or the user message is gone.
 */
export async function readTurnSource(db: Db, turnId: string): Promise<TurnSource | null> {
  const turn = await db.autoMemoryTurn.findUnique({ where: { id: turnId } });
  if (!turn) return null;
  // A legacy writer may already hold a completed turn with no material rows yet.
  // Preserve direct cursors written by earlier versions, but never infer new ownership from an empty list.
  if (turn.status !== DIRECT_TURN_COMPLETE && !(turn.status === 'completed' && await hasTurnCursor(db, turn.id))) return null;
  if (!(await identityAllowsMemory(db, turn.conversationId))) return null;
  const run = await db.agentRun.findUnique({ where: { sourceUserMessageId: turn.userMessageId }, select: { state: true, conversationId: true } });
  if (run && (run.state !== 'completed' || run.conversationId !== turn.conversationId)) return null;
  const user = await db.message.findUnique({ where: { id: turn.userMessageId } });
  if (!user || user.role !== 'user' || user.conversationId !== turn.conversationId) return null;
  const messages: TurnSource['messages'] = [{ id: user.id, role: 'user', content: user.content }];
  for (const id of readIds(turn.assistantMessageIds)) {
    const row = await db.message.findUnique({ where: { id } });
    if (!row || row.role !== 'assistant' || row.status !== 'completed' || row.conversationId !== turn.conversationId || !row.content.trim()) continue;
    if ((await turnOfMessage(db, row))?.id !== turn.id) return null;
    messages.push({ id: row.id, role: 'assistant', content: row.content });
  }
  const refs = messages.map(messageRef);
  const text = chatTurnText(user.content, messages.slice(1).map((message) => message.content));
  const fingerprint = knowledgeHash(JSON.stringify(refs.map((ref) => [ref.id, ref.hash])));
  const pendingReason = !user.content.trim() ? '无可读正文' : messages.length > TURN_MESSAGE_LIMIT ? '会话消息过多' : null;
  return { turnId: turn.id, conversationId: turn.conversationId, topicId: turn.topicId, messages, refs, text, fingerprint, pendingReason };
}

export type LegacyExcerptCheck =
  | { ok: true; materialId: string; turnId: string; part: number; conversationId: string; messageIds: string[]; originalText: string }
  | { ok: false; materialId: string; turnId: string | null; reason: string };

export function parseLegacyExcerptId(materialId: string) {
  if (!materialId.startsWith(LEGACY_EXCERPT_PREFIX)) return null;
  const rest = materialId.slice(LEGACY_EXCERPT_PREFIX.length);
  const split = rest.lastIndexOf(':');
  if (split <= 0) return null;
  const suffix = rest.slice(split + 1);
  if (!/^(0|[1-9]\d*)$/.test(suffix)) return null;
  const part = Number(suffix);
  if (!Number.isInteger(part) || part < 0) return null;
  return { turnId: rest.slice(0, split), part };
}

/**
 * Verify that a retired background excerpt is an exact, unedited copy of its original messages.
 * Anything that cannot be confirmed (edited, re-versioned, messages changed or gone, metadata mismatch)
 * is reported with a reason and must be kept as-is.
 */
export async function verifyLegacyExcerpt(db: Db, materialId: string): Promise<LegacyExcerptCheck> {
  const parsed = parseLegacyExcerptId(materialId);
  if (!parsed) return { ok: false, materialId, turnId: null, reason: '标识无法解析' };
  const fail = (reason: string): LegacyExcerptCheck => ({ ok: false, materialId, turnId: parsed.turnId, reason });
  const material = await db.material.findUnique({ where: { id: materialId } });
  if (!material) return fail('资料不存在');
  if (material.kind !== 'thread') return fail('资料类型不是会话');
  if (material.revision !== 1) return fail('资料已有后续版本');
  if (material.title !== `聊天摘录 · ${parsed.turnId} · ${parsed.part + 1}`) return fail('资料标题已修改');
  const version = await db.materialVersion.findUnique({ where: { materialId_revision: { materialId, revision: 1 } } });
  if (!version) return fail('缺少版本');
  if (version.authoritativeContent !== null && version.authoritativeContent !== version.content) return fail('正文与原消息不一致');
  if (version.contentHash !== knowledgeHash(`${version.content}\0`)) return fail('正文与原消息不一致');
  let metadata: Record<string, unknown>;
  try { metadata = JSON.parse(version.metadata) as Record<string, unknown>; } catch { return fail('元信息无法读取'); }
  if (!metadata || metadata.provider !== 'builtin' || metadata.completeness !== 'excerpt' || !Array.isArray(metadata.messageIds) || !metadata.messageIds.every((id): id is string => typeof id === 'string')) return fail('元信息与标识不一致');
  const messageIds = metadata.messageIds;
  if (metadata.autoMemoryTurnId !== parsed.turnId || metadata.part !== parsed.part || typeof metadata.sessionId !== 'string' || typeof metadata.partCount !== 'number' || !messageIds.length) return fail('元信息与标识不一致');
  const turn = await db.autoMemoryTurn.findUnique({ where: { id: parsed.turnId } });
  if (!turn) return fail('原轮次不存在');
  if (turn.conversationId !== metadata.sessionId || messageIds[0] !== turn.userMessageId) return fail('原轮次与元信息不一致');
  const registered = readIds(turn.materialIds);
  if (registered.length !== metadata.partCount || registered.some((id, part) => id !== `auto-chat:${turn.id}:${part}`)) return fail('原轮次未登记该摘录');
  if (registered.length > 1 && await db.material.count({ where: { id: { in: registered } } }) !== registered.length) return fail('同轮摘录片段不完整');
  if (!registered.includes(materialId)) return fail('原轮次未登记该摘录');
  if ((material.topicId ?? null) !== (turn.topicId ?? null)) return fail('清单归属不一致');
  if (!(await identityAllowsMemory(db, turn.conversationId))) return fail('会话身份不支持记忆');
  const user = await db.message.findUnique({ where: { id: messageIds[0] } });
  if (!user || user.role !== 'user' || user.conversationId !== turn.conversationId) return fail('原用户消息不可读');
  const assistants: string[] = [];
  if (new Set(messageIds).size !== messageIds.length) return fail('元信息与标识不一致');
  const known = readIds(turn.assistantMessageIds);
  if (JSON.stringify(known) !== JSON.stringify(messageIds.slice(1))) return fail('原轮次与元信息不一致');
  for (const id of known) {
    const row = await db.message.findUnique({ where: { id } });
    if (!row || row.role !== 'assistant' || row.status !== 'completed' || row.conversationId !== turn.conversationId) return fail('原助手消息不可读');
    if ((await turnOfMessage(db, row))?.id !== turn.id) return fail('原助手消息不可读');
    assistants.push(row.content);
  }
  const segments = splitChatText(chatTurnText(user.content, assistants));
  if (segments.length !== metadata.partCount || segments[parsed.part] !== version.content) return fail('正文与原消息不一致');
  return { ok: true, materialId, turnId: parsed.turnId, part: parsed.part, conversationId: turn.conversationId, messageIds, originalText: segments[parsed.part] };
}
