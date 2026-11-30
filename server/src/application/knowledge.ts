import { assertDocumentWritable } from './resources/write-policy.js';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { recordChange, type MutationContext } from './workspace-store.js';
import { assertOwner, assertTopicAccess, type Actor } from './security.js';
import { registerCommandHandler, registerEvidenceValidator, type Command } from './commands.js';
import { registerUndoHandler, type UndoRecord } from './undo-registry.js';
import { jsonSchema } from './command-catalog.js';
import { knowledgeHash, knowledgeStorageRoot, readKnowledgeBlob, storeKnowledgeBlob } from './knowledge-blobs.js';
import { readableMaterial, topicVisible } from './library/access.js';
import { applyLegacyPointer, materialSnapshot, replaceOrganization, restoreOrganization, seedLegacyLink } from './library/links.js';
import { afterMaterialVersion, applyTaskPointer, createMaterialFromUpload, importedUtf8, isTaskOnlyUpdate, isUploadCreate, uploadMaterialInput, uploadPresentation } from './library/material-write.js';
import { versionContent, versionFormat, versionProjection } from './resources/version.js';
import { recordReferences, referencesForVersion } from './resources/service.js';
import { indexCurrentVersion } from './library/links.js';
import { LEGACY_EXCERPT_PREFIX, identityAllowsMemory, parseLegacyExcerptId, readMessageEvidence, verifyLegacyExcerpt } from './conversation-evidence.js';

export { knowledgeHash, knowledgeStorageRoot };

export type KnowledgeDb = Prisma.TransactionClient;
export const knowledgeNow = () => new Date().toISOString();
// 'message' cites one original work-assistant chat message (see conversation-evidence.ts).
const versionedEvidence = z.object({ type: z.enum(['material', 'memory', 'task']), id: z.string().min(1), revision: z.number().int().positive(), hash: z.string().optional() }).strict();
export const evidenceSchema = z.union([versionedEvidence, versionedEvidence.extend({ type: z.literal('message'), revision: z.literal(1), hash: z.string().regex(/^[a-f0-9]{64}$/) })]);
export type EvidenceRef = { type: z.infer<typeof evidenceSchema>['type']; id: string; revision: number; hash?: string };
export type KnowledgeSource = EvidenceRef & { title: string; content: string };
export type KnowledgeSnapshot = { topicId: string | null; sources: KnowledgeSource[]; capturedAt: string; truncated: boolean };
const titleSchema = z.string().trim().min(1).max(300);
const contentSchema = z.string().max(500_000);
const attachmentLimit = 8 * 1024 * 1024;
const materialSchema = z.object({
  topicId: z.string().min(1).nullable().default(null), taskId: z.string().min(1).nullable().optional(),
  kind: z.enum(['text', 'markdown', 'link', 'thread', 'attachment']).default('text'), title: titleSchema,
  content: contentSchema.default(''), uri: z.string().max(4000).nullable().optional(), metadata: z.record(z.unknown()).default({}),
  attachmentBase64: z.string().max(Math.ceil(attachmentLimit / 3) * 4).optional(), fileName: z.string().min(1).max(255).optional(), mimeType: z.string().max(150).optional(),
}).strict();
const materialUpdateSchema = materialSchema.omit({ topicId: true, taskId: true, kind: true }).partial().extend({ reason: z.string().max(1000).optional(), taskId: z.string().min(1).nullable().optional() }).strict();
const memoryKinds = ['fact', 'decision', 'constraint', 'learning', 'question'] as const;
const memoryKindSchema = z.enum([...memoryKinds, 'crystal']);
const originSchema = z.enum(['manual', 'ai', 'mcp']);
const labelsSchema = z.array(z.string().trim().min(1).max(40)).max(20).transform((values) => [...new Set(values)]);
const memorySchema = z.object({ topicId: z.string().min(1).nullable().default(null), kind: z.enum(memoryKinds).default('fact'), title: titleSchema, content: contentSchema.min(1), evidence: z.array(evidenceSchema).max(100).default([]), reason: z.string().trim().min(1).max(1000).default('人工记录'), importance: z.number().int().min(1).max(5).default(3), labels: labelsSchema.default([]), origin: originSchema.optional() }).strict();
const memoryUpdateSchema = z.object({ kind: memoryKindSchema.optional(), title: titleSchema.optional(), content: contentSchema.min(1).optional(), evidence: z.array(evidenceSchema).max(100).optional(), reason: z.string().trim().min(1).max(1000).default('修订记忆'), status: z.enum(['active', 'retired', 'superseded']).optional(), importance: z.number().int().min(1).max(5).optional(), labels: labelsSchema.optional(), origin: originSchema.optional() }).strict();
export const knowledgeFailure = (code: string, message: string, status = 409) => new DomainError(code, message, status);
function normalizedSince(value?: string) {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw knowledgeFailure('INVALID_SINCE', '时间筛选无效', 400);
  return date.toISOString();
}
const parseJson = <T>(value: string, fallback: T): T => { try { return JSON.parse(value) as T; } catch { return fallback; } };
export function readEvidence(value: string): EvidenceRef[] { return parseJson(value, []); }
export function readLabels(value: string): string[] { const parsed = parseJson<unknown>(value, []); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []; }
export function mentionNames(title: string, content: string) {
  const names: string[] = []; const seen = new Set<string>();
  for (const match of `${title}\n${content}`.matchAll(/\[\[([^\]\n]{1,80})\]\]/g)) {
    const name = match[1].trim();
    if (!name || seen.has(name)) continue;
    seen.add(name); names.push(name);
  }
  return names;
}
export function memoryOrigin(actor: Actor, given?: string, existing?: string) {
  if (given) return given;
  if (existing) return existing;
  if (actor.kind === 'connection') return 'mcp';
  return actor.kind === 'user' ? 'manual' : 'ai';
}
export async function syncLabelEntities(tx: KnowledgeDb, memory: { id: string; topicId: string | null; title: string; content: string; labels: string[] }) {
  const desired = new Map<string, 'label' | 'mentions'>();
  for (const name of mentionNames(memory.title, memory.content)) desired.set(name, 'mentions');
  for (const name of memory.labels) desired.set(name, 'label');
  const topicKey = memory.topicId ?? '';
  const timestamp = knowledgeNow();
  const keep = new Set<string>();
  for (const [name, relation] of desired) {
    let entity = await tx.entity.findUnique({ where: { topicKey_name: { topicKey, name } } });
    if (!entity) entity = await tx.entity.create({ data: { topicKey, topicId: memory.topicId, name, kind: 'concept', description: '', createdAt: timestamp, updatedAt: timestamp } });
    keep.add(`${relation}:${entity.id}`);
    const links = await tx.graphLink.findMany({ where: { fromType: 'memory', fromId: memory.id, toType: 'entity', toId: entity.id, relation: { in: ['label', 'mentions'] } } });
    if (!links.some((link) => link.relation === relation)) await tx.graphLink.create({ data: { topicId: memory.topicId, fromType: 'memory', fromId: memory.id, toType: 'entity', toId: entity.id, relation, createdAt: timestamp } });
    const stale = links.filter((link) => link.relation !== relation).map((link) => link.id);
    if (stale.length) await tx.graphLink.deleteMany({ where: { id: { in: stale } } });
  }
  const managed = await tx.graphLink.findMany({ where: { fromType: 'memory', fromId: memory.id, relation: { in: ['label', 'mentions'] } } });
  const remove = managed.filter((link) => !keep.has(`${link.relation}:${link.toId}`)).map((link) => link.id);
  if (remove.length) await tx.graphLink.deleteMany({ where: { id: { in: remove } } });
}
type MemoryRow = { id: string; revision: number; topicId: string | null; title: string; content: string; kind: string; status: string; health: string; evidence: string; importance: number; labels: string; origin: string };
export async function persistMemory(tx: KnowledgeDb, actor: Actor, command: Command, context: MutationContext, spec: { existing: MemoryRow | null; topicId: string | null; title: string; content: string; kind: string; status: string; evidence: EvidenceRef[]; reason: string; importance: number; labels: string[]; origin: string }) {
  const timestamp = knowledgeNow();
  const evidence = JSON.stringify(spec.evidence);
  const labels = JSON.stringify(spec.labels);
  const memory = spec.existing
    ? await tx.memory.update({ where: { id: spec.existing.id, revision: command.expectedRevision }, data: { title: spec.title, content: spec.content, kind: spec.kind, status: spec.status, evidence, importance: spec.importance, labels, origin: spec.origin, health: 'current', revision: { increment: 1 }, updatedAt: timestamp } })
    : await tx.memory.create({ data: { id: context.entityId ?? command.entityId, topicId: spec.topicId, title: spec.title, content: spec.content, kind: spec.kind, status: spec.status, evidence, importance: spec.importance, labels, origin: spec.origin, createdAt: timestamp, updatedAt: timestamp } });
  await tx.memoryVersion.create({ data: { memoryId: memory.id, revision: memory.revision, title: memory.title, content: memory.content, kind: memory.kind, status: memory.status, health: memory.health, evidence: memory.evidence, importance: memory.importance, labels: memory.labels, origin: memory.origin, reason: spec.reason, createdAt: timestamp } });
  await recordChange(tx, 'memory', memory.id, spec.existing ? 'update' : 'create', spec.existing, memory, context);
  await syncLabelEntities(tx, { ...memory, labels: spec.labels });
  return { ...memory, evidence: spec.evidence, labels: spec.labels };
}

export async function checkKnowledgeScope(tx: KnowledgeDb, actor: Actor, topicId: string | null, write = false) {
  assertTopicAccess(actor, topicId);
  if (topicId) {
    const topic = await tx.topic.findUnique({ where: { id: topicId } });
    if (!topic) throw knowledgeFailure('NOT_FOUND', '清单不存在', 404);
    if (write && topic.archivedAt) throw knowledgeFailure('TOPIC_ARCHIVED', '已归档清单的资料不能修改');
    return topic;
  }
  return null;
}
function assertRevision(actual: number, expected: number | undefined) {
  if (!Number.isInteger(expected) || actual !== expected) throw knowledgeFailure('VERSION_CONFLICT', '内容已经变化，请刷新后重试');
}
function materialBytes(value?: string) {
  if (value === undefined) return undefined;
  if (!value || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw knowledgeFailure('INVALID_ATTACHMENT', '附件必须是有效 Base64', 400);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.byteLength > attachmentLimit) throw knowledgeFailure('ATTACHMENT_TOO_LARGE', '附件不能超过 8 MiB', 413);
  return bytes;
}
function validateMaterialInput(input: z.infer<typeof materialSchema>) {
  if (JSON.stringify(input.metadata).length > 32_000) throw knowledgeFailure('INVALID_METADATA', '材料元信息过长', 400);
  if (input.uri) {
    try { if (!['https:', 'http:'].includes(new URL(input.uri).protocol)) throw new Error(); }
    catch { throw knowledgeFailure('INVALID_URI', '材料链接须为 HTTP(S) 地址', 400); }
  }
  if (input.kind === 'link' && !input.uri) throw knowledgeFailure('INVALID_URI', '链接材料需要原始网址', 400);
  if (input.kind === 'thread') {
    if (!['full', 'excerpt', 'summary'].includes(String(input.metadata.completeness))) throw knowledgeFailure('THREAD_COMPLETENESS_REQUIRED', '会话必须标明完整记录、片段或摘要', 400);
    if (!input.content.trim()) throw knowledgeFailure('INVALID_CONTENT', '会话内容不能为空', 400);
  }
  if (input.kind === 'attachment' && !input.attachmentBase64) throw knowledgeFailure('ATTACHMENT_REQUIRED', '请选择需要保存的附件', 400);
  materialBytes(input.attachmentBase64);
}
async function storeAttachment(bytes: Uint8Array) {
  return storeKnowledgeBlob(bytes);
}
function publicVersion<T extends { attachmentPath: string | null; sourceOriginalPath: string | null }>(row: T) {
  const { attachmentPath, sourceOriginalPath, ...rest } = row;
  return { ...rest, hasAttachment: Boolean(attachmentPath), hasSourceOriginal: Boolean(sourceOriginalPath) };
}
function versionReadCapability(kind: string, version: { format: string | null; schemaVersion: number | null; attachmentPath: string | null }) {
  const format = versionFormat(kind, version);
  return { format, schemaVersion: version.schemaVersion, readOnlyProjection: format === 'richdoc-v1' };
}

export async function knowledgeSource(tx: KnowledgeDb, actor: Actor, ref: Pick<EvidenceRef, 'type' | 'id'>): Promise<KnowledgeSource & { topicId: string | null; unavailable?: boolean; status?: string; conversationId?: string }> {
  if (ref.type === 'material') {
    const material = await readableMaterial(tx, actor, ref.id);
    if (!material) throw knowledgeFailure('NOT_FOUND', '来源材料不存在', 404);
    await checkKnowledgeScope(tx, actor, material.topicId);
    const version = await tx.materialVersion.findUniqueOrThrow({ where: { materialId_revision: { materialId: material.id, revision: material.revision } } });
    return { type: 'material', id: material.id, topicId: material.topicId, revision: material.revision, hash: version.contentHash, title: material.title, content: versionProjection(material.kind, version), unavailable: Boolean(material.archivedAt), ...versionReadCapability(material.kind, version) };
  }
  if (ref.type === 'memory') {
    const memory = await tx.memory.findUnique({ where: { id: ref.id } });
    if (!memory) throw knowledgeFailure('NOT_FOUND', '来源记忆不存在', 404);
    await checkKnowledgeScope(tx, actor, memory.topicId);
    return { type: 'memory', id: memory.id, topicId: memory.topicId, revision: memory.revision, hash: knowledgeHash(memory.content), title: memory.title, content: memory.content, unavailable: memory.status !== 'active' };
  }
  if (ref.type === 'message') {
    // Messages of other identities look the same as missing ones. The message body is only used for
    // hashing here; takeKnowledgeSnapshot never selects 'message', so callers outside the review path
    // (including connections) get health and titles, not chat text.
    const message = await readMessageEvidence(tx, ref.id);
    if (!message) throw knowledgeFailure('NOT_FOUND', '来源消息不存在', 404);
    await checkKnowledgeScope(tx, actor, message.topicId);
    return { type: 'message', id: message.id, topicId: message.topicId, revision: 1, hash: message.hash, title: message.role === 'user' ? '会话消息 · 用户' : '会话消息 · 助手', content: message.content, unavailable: message.unavailable, conversationId: message.conversationId };
  }
  const task = await tx.task.findUnique({ where: { id: ref.id } });
  if (!task) throw knowledgeFailure('NOT_FOUND', '来源任务不存在', 404);
  await checkKnowledgeScope(tx, actor, task.topicId);
  const content = JSON.stringify({ title: task.title, description: task.description, status: task.status, dueDate: task.dueDate, resultSummary: task.resultSummary });
  return { type: 'task', id: task.id, topicId: task.topicId, revision: task.revision, hash: knowledgeHash(content), title: task.title, content, status: task.status, unavailable: Boolean(task.deletedAt) };
}

/** Read exactly the cited body; never return neighboring chat messages. Older material references
 * keep their pinned version when their original messages can no longer be verified. */
export async function readChatCitation(tx: KnowledgeDb, actor: Actor, ref: EvidenceRef, topicId: string | null | undefined) {
  assertOwner(actor);
  if (ref.type === 'message') {
    const source = await knowledgeSource(tx, actor, ref);
    if (source.topicId !== topicId) throw knowledgeFailure('SOURCE_SCOPE_MISMATCH', '证据必须属于同一范围', 403);
    if (source.unavailable || ref.revision !== source.revision || ref.hash !== source.hash) throw knowledgeFailure('SOURCE_STALE', '来源已变化或不可用，请重新核对后提交');
    return source.content;
  }
  if (ref.type !== 'material' || !ref.id.startsWith(LEGACY_EXCERPT_PREFIX)) throw knowledgeFailure('NOT_FOUND', '来源材料不存在', 404);
  const material = await readableMaterial(tx, actor, ref.id);
  if (topicId !== undefined && material.topicId !== topicId) throw knowledgeFailure('SOURCE_SCOPE_MISMATCH', '证据必须属于同一范围', 403);
  const parsed = parseLegacyExcerptId(ref.id);
  const turn = parsed && await tx.autoMemoryTurn.findUnique({ where: { id: parsed.turnId } });
  if (turn && (turn.topicId !== material.topicId || !await identityAllowsMemory(tx, turn.conversationId))) throw knowledgeFailure('NOT_FOUND', '来源消息不存在', 404);
  const version = await tx.materialVersion.findUnique({ where: { materialId_revision: { materialId: ref.id, revision: ref.revision } } });
  if (!version) throw knowledgeFailure('NOT_FOUND', '来源材料不存在', 404);
  if (ref.hash && ref.hash !== version.contentHash) throw knowledgeFailure('SOURCE_STALE', '来源已变化或不可用，请重新核对后提交');
  if (ref.revision === 1) {
    const legacy = await verifyLegacyExcerpt(tx, ref.id);
    if (legacy.ok) return legacy.originalText;
  }
  return versionProjection(material.kind, version);
}

/** conversationId/messageIds point a reviewer at the original chat: set for 'message' refs, and for
 * retired background excerpts only when the excerpt is verified to equal its original messages. */
export type EvidenceSummary = { hash?: string; type: EvidenceRef['type']; id: string; revision: number; title?: string; topicId?: string | null; topicName?: string | null; status?: string; unavailable?: boolean; conversationId?: string; messageIds?: string[]; excerpt?: string };
async function summarizeKnowledgeEvidence(tx: KnowledgeDb, actor: Actor, refs: EvidenceRef[], tolerant: boolean): Promise<EvidenceSummary[]> {
  const summaries: EvidenceSummary[] = [];
  for (const ref of refs) {
    try {
      const source = await knowledgeSource(tx, actor, ref);
      const summary: EvidenceSummary = { type: source.type, id: source.id, revision: ref.revision, ...(ref.hash ? { hash: ref.hash } : {}), title: source.title, topicId: source.topicId, topicName: null };
      if (source.type === 'task' && source.status) summary.status = source.status;
      if (source.type === 'message' && source.conversationId) {
        Object.assign(summary, { conversationId: source.conversationId, messageIds: [source.id] });
        // The reviewer needs the cited words; external connections only get the reference.
        if (actor.kind !== 'connection') summary.excerpt = Array.from(source.content.replace(/\s+/g, ' ').trim()).slice(0, 200).join('');
      }
      if (source.type === 'material' && source.id.startsWith(LEGACY_EXCERPT_PREFIX)) {
        const legacy = await verifyLegacyExcerpt(tx, source.id);
        if (legacy.ok) Object.assign(summary, { conversationId: legacy.conversationId, messageIds: legacy.messageIds });
      }
      if (source.unavailable) summary.unavailable = true;
      summaries.push(summary);
    } catch (error) {
      if (!tolerant) throw error;
      summaries.push({ type: ref.type, id: ref.id, revision: ref.revision, unavailable: true });
    }
  }
  const topicIds = [...new Set(summaries.flatMap((summary) => summary.topicId ? [summary.topicId] : []))];
  if (!topicIds.length) return summaries;
  const topics = await tx.topic.findMany({ where: { id: { in: topicIds } }, select: { id: true, name: true } });
  const names = new Map(topics.map((topic) => [topic.id, topic.name]));
  for (const summary of summaries) if (summary.topicId) summary.topicName = names.get(summary.topicId) ?? null;
  return summaries;
}

/** Called both at proposal creation and inside the final confirmation transaction. */
export async function validateKnowledgeEvidence(tx: KnowledgeDb, actor: Actor, refs: EvidenceRef[], topicId?: string | null) {
  const rows = [];
  for (const ref of refs) {
    const current = await knowledgeSource(tx, actor, ref);
    if (topicId !== undefined && current.topicId !== topicId) throw knowledgeFailure('SOURCE_SCOPE_MISMATCH', '证据必须属于同一项目', 403);
    if (current.unavailable || current.revision !== ref.revision || (ref.hash && current.hash !== ref.hash)) throw knowledgeFailure('SOURCE_STALE', '来源已变化或不可用，请重新核对后提交');
    if (ref.type === 'memory') {
      const memory = await tx.memory.findUniqueOrThrow({ where: { id: ref.id } });
      if (await evidenceHealth(tx, actor, readEvidence(memory.evidence), memory.topicId, new Set([ref.id])) !== 'current') throw knowledgeFailure('SOURCE_STALE', '引用的记忆需要复核');
    }
    rows.push({ type: current.type, id: current.id, revision: current.revision, hash: current.hash, topicId: current.topicId });
  }
  return rows.sort((a, b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`));
}

async function evidenceHealth(tx: KnowledgeDb, actor: Actor, evidence: EvidenceRef[], topicId: string | null, seen = new Set<string>()): Promise<string> {
  for (const ref of evidence) {
    try {
      const source = await knowledgeSource(tx, actor, ref);
      if (ref.type === 'message' && (!ref.hash || source.topicId !== topicId)) return 'needs_review';
      if (source.unavailable || source.revision !== ref.revision || (ref.hash && source.hash !== ref.hash)) return 'needs_review';
      if (ref.type === 'memory') {
        if (seen.has(ref.id) || seen.size > 32) return 'needs_review';
        const memory = await tx.memory.findUniqueOrThrow({ where: { id: ref.id } });
        const nested = await evidenceHealth(tx, actor, readEvidence(memory.evidence), memory.topicId, new Set([...seen, ref.id]));
        if (nested !== 'current') return nested;
      }
    } catch { return 'source_unavailable'; }
  }
  return 'current';
}

export async function takeKnowledgeSnapshot(actor: Actor, input: { topicId: string | null; materialIds?: string[]; memoryIds?: string[]; taskIds?: string[] }, tx: KnowledgeDb = prisma): Promise<KnowledgeSnapshot> {
  const topic = await checkKnowledgeScope(tx, actor, input.topicId);
  if (topic?.archivedAt) throw knowledgeFailure('TOPIC_ARCHIVED', '已归档清单不参与上下文装配');
  const selectIds = async (type: 'material' | 'memory' | 'task', explicit?: string[]) => {
    if (explicit) { if (explicit.length > 100) throw knowledgeFailure('TOO_MANY_SOURCES', '每类最多选择 100 个来源', 400); return [...new Set(explicit)]; }
    if (type === 'material') return (await tx.material.findMany({ where: { topicId: input.topicId, archivedAt: null }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: 41 })).map((row) => row.id);
    if (type === 'memory') return (await tx.memory.findMany({ where: { topicId: input.topicId, status: 'active' }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: 41 })).map((row) => row.id);
    return (await tx.task.findMany({ where: { topicId: input.topicId, deletedAt: null }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: 41 })).map((row) => row.id);
  };
  const sources: KnowledgeSource[] = [];
  let truncated = false;
  let remaining = 100_000;
  for (const [type, requested] of [['material', input.materialIds], ['memory', input.memoryIds], ['task', input.taskIds]] as const) {
    const ids = await selectIds(type, requested);
    const limit = requested ? 100 : 40;
    truncated ||= ids.length > limit;
    for (const id of ids.slice(0, limit)) {
      if (sources.length >= 120) { truncated = true; break; }
      const source = await knowledgeSource(tx, actor, { type, id });
      if (source.topicId !== input.topicId) throw knowledgeFailure('SOURCE_SCOPE_MISMATCH', '选择的来源不属于当前清单', 403);
      if (source.unavailable) { if (requested) throw knowledgeFailure('SOURCE_UNAVAILABLE', '选择的来源已归档或失效'); continue; }
      if (type === 'memory') {
        const memory = await tx.memory.findUniqueOrThrow({ where: { id } });
        if (await evidenceHealth(tx, actor, readEvidence(memory.evidence), memory.topicId) !== 'current') { if (requested) throw knowledgeFailure('SOURCE_STALE', '选择的记忆需要复核'); continue; }
      }
      if (remaining <= 0) { truncated = true; continue; }
      const content = source.content.slice(0, Math.min(12_000, remaining));
      truncated ||= content.length !== source.content.length;
      remaining -= content.length;
      sources.push({ type, id, revision: source.revision, hash: source.hash, title: source.title, content });
    }
  }
  return { topicId: input.topicId, sources, capturedAt: knowledgeNow(), truncated };
}

async function inspectKnowledgeCommand(tx: KnowledgeDb, actor: Actor, command: Command) {
  const input = command.input;
  if (command.kind === 'material.create') {
    if (isUploadCreate(input)) {
      const data = uploadMaterialInput.parse(input);
      const topic = await checkKnowledgeScope(tx, actor, data.topicId, true);
      return { preconditions: { topic: topic ? { id: topic.id, revision: topic.revision } : null, uploadId: data.uploadId }, preview: { kind: command.kind, topicId: data.topicId, hasAttachment: true } };
    }
    const data = materialSchema.parse(input);
    validateMaterialInput(data);
    const topic = await checkKnowledgeScope(tx, actor, data.topicId, true);
    let task: { id: string; revision: number } | null = null;
    if (data.taskId) {
      const source = await knowledgeSource(tx, actor, { type: 'task', id: data.taskId });
      if (source.unavailable) throw knowledgeFailure('TASK_NOT_EDITABLE', '回收站中的任务不能关联');
      task = { id: source.id, revision: source.revision };
    }
    return { preconditions: { topic: topic ? { id: topic.id, revision: topic.revision } : null, task }, preview: { kind: command.kind, title: data.title, topicId: data.topicId, hasAttachment: Boolean(data.attachmentBase64) } };
  }
  if (command.kind.startsWith('material.')) {
    const material = await tx.material.findUnique({ where: { id: command.targetId } });
    if (!material) throw knowledgeFailure('NOT_FOUND', '材料不存在', 404);
    const topic = await checkKnowledgeScope(tx, actor, material.topicId, true);
    assertRevision(material.revision, command.expectedRevision);
    if (command.kind === 'material.update') {
      const data = materialUpdateSchema.parse(input);
      const version = await tx.materialVersion.findUniqueOrThrow({ where: { materialId_revision: { materialId: material.id, revision: material.revision } } });
      if (versionFormat(material.kind, version) === 'richdoc-v1' && ['content', 'metadata', 'attachmentBase64', 'fileName', 'mimeType', 'uri'].some((key) => Object.prototype.hasOwnProperty.call(data, key))) {
        throw knowledgeFailure('UNSUPPORTED_FORMAT_WRITE', '富文档不支持旧文本写入，请使用文档工作区的版本化编辑入口');
      }
      validateMaterialInput({ topicId: material.topicId, kind: material.kind as z.infer<typeof materialSchema>['kind'], title: data.title ?? material.title, content: data.content ?? version.content, uri: data.uri === undefined ? material.uri : data.uri, metadata: data.metadata ?? parseJson(version.metadata, {}), attachmentBase64: data.attachmentBase64 ?? (material.kind === 'attachment' ? 'AA==' : undefined), fileName: data.fileName, mimeType: data.mimeType });
      if (data.taskId) {
        const source = await knowledgeSource(tx, actor, { type: 'task', id: data.taskId });
        if (source.unavailable) throw knowledgeFailure('TASK_NOT_EDITABLE', '回收站中的任务不能关联');
      }
    } else z.object({ archived: z.boolean() }).strict().parse(input);
    return { preconditions: { materialId: material.id, revision: material.revision, topicRevision: topic?.revision ?? null }, preview: { kind: command.kind, title: material.title, changes: Object.keys(input).filter((key) => key !== 'attachmentBase64') } };
  }
  const isCreate = command.kind === 'memory.create';
  const existing = isCreate ? null : await tx.memory.findUnique({ where: { id: command.targetId } });
  if (!isCreate && !existing) throw knowledgeFailure('NOT_FOUND', '记忆不存在', 404);
  if (existing) assertRevision(existing.revision, command.expectedRevision);
  const data = isCreate ? memorySchema.parse(input) : memoryUpdateSchema.parse(command.kind === 'memory.retire' ? { ...input, status: 'retired' } : input);
  const topicId = existing?.topicId ?? ('topicId' in data ? data.topicId : null);
  const topic = await checkKnowledgeScope(tx, actor, topicId, true);
  const evidence = data.evidence ?? (existing ? readEvidence(existing.evidence) : []);
  if (actor.kind !== 'user' && evidence.length === 0) throw knowledgeFailure('EVIDENCE_REQUIRED', 'AI 记忆候选必须引用原始来源', 400);
  if (evidence.some((ref) => ref.type === 'memory' && ref.id === existing?.id)) throw knowledgeFailure('CYCLIC_EVIDENCE', '记忆不能引用自身作为依据', 400);
  // A retirement preserves its historical references even if a source is no longer available.
  const evidenceToValidate = command.kind === 'memory.retire'
    ? (data.evidence ?? []).filter(ref => ref.type === 'message')
    : evidence;
  const evidenceState = await validateKnowledgeEvidence(tx, actor, evidenceToValidate, topicId);
  const evidenceSummaries = await summarizeKnowledgeEvidence(tx, actor, evidence, command.kind === 'memory.retire');
  return { preconditions: { memoryId: existing?.id ?? null, revision: existing?.revision ?? null, topicRevision: topic?.revision ?? null, evidence: evidenceState }, preview: { kind: command.kind, title: data.title ?? existing?.title, content: data.content ?? existing?.content, evidence, reason: data.reason, evidenceSummaries } };
}

async function executeKnowledgeCommand(tx: KnowledgeDb, actor: Actor, command: Command, context: MutationContext) {
  await inspectKnowledgeCommand(tx, actor, command);
  const timestamp = knowledgeNow();
  if (command.kind === 'material.create' && isUploadCreate(command.input)) return createMaterialFromUpload(tx, actor, uploadMaterialInput.parse(command.input), context);
  if (command.kind === 'material.create' || command.kind === 'material.update') {
    const existing = command.kind === 'material.update' ? await tx.material.findUniqueOrThrow({ where: { id: command.targetId } }) : null;
    if (existing && isTaskOnlyUpdate(command.input)) return applyTaskPointer(tx, actor, existing, materialUpdateSchema.parse(command.input).taskId ?? null, context);
    const previous = existing ? await tx.materialVersion.findUniqueOrThrow({ where: { materialId_revision: { materialId: existing.id, revision: existing.revision } } }) : null;
    const data = existing ? materialUpdateSchema.parse(command.input) : materialSchema.parse(command.input);
    if (existing && Object.keys(data).every((key) => ['title', 'taskId', 'reason'].includes(key))) {
      const before = await materialSnapshot(tx, existing);
      const title = data.title ?? existing.title;
      const taskId = data.taskId === undefined ? existing.taskId : data.taskId;
      const linkChanged = await applyLegacyPointer(tx, existing, taskId ?? null, actor);
      if (title === existing.title && !linkChanged) return existing;
      const updated = await tx.material.update({ where: { id: existing.id }, data: { title, taskId, organizationRevision: { increment: 1 }, updatedAt: timestamp } });
      await indexCurrentVersion(tx, updated);
      await recordChange(tx, 'material', existing.id, 'update', before, await materialSnapshot(tx, updated), context);
      return updated;
    }
    const beforeSnap = existing ? await materialSnapshot(tx, existing) : null;
    const linkChanged = Boolean(existing && data.taskId !== undefined && data.taskId !== existing.taskId && await applyLegacyPointer(tx, existing, data.taskId ?? null, actor));
    const bytes = materialBytes(data.attachmentBase64);
    const content = data.content ?? previous?.content ?? '';
    const changedImportedText = Boolean(existing && previous?.attachmentPath && data.content !== undefined && ['text', 'markdown'].includes(versionFormat(existing.kind, previous)));
    const bodyBytes = changedImportedText ? Buffer.from(content, 'utf8') : undefined;
    const attachmentPath = bytes ? context.preview ? knowledgeHash(bytes) : await storeAttachment(bytes) : bodyBytes ? context.preview ? knowledgeHash(bodyBytes) : await storeAttachment(bodyBytes) : previous?.attachmentPath ?? null;
    const contentHash = knowledgeHash(`${content}\0${attachmentPath ?? ''}`);
    const fileName = data.fileName ?? previous?.fileName;
    const mimeType = data.mimeType ?? previous?.mimeType;
    const importedKind = bytes ? uploadPresentation(fileName ?? '', mimeType ?? '').kind : null;
    const importedText = bytes && importedKind !== 'attachment' ? importedUtf8(bytes) : null;
    const format = bytes ? importedText === null ? 'binary' : importedKind : previous?.format;
    const authoritativeContent = bytes ? importedText : data.content === undefined ? previous?.authoritativeContent : null;
    const supplementalContent = bytes ? content && importedText !== null && content !== importedText ? content : null : previous?.supplementalContent;
    const material = existing ? await tx.material.update({ where: { id: existing.id, revision: command.expectedRevision }, data: { title: data.title ?? existing.title, ...(data.uri !== undefined ? { uri: data.uri } : {}), ...(data.taskId !== undefined ? { taskId: data.taskId } : {}), ...(linkChanged ? { organizationRevision: { increment: 1 } } : {}), revision: { increment: 1 }, updatedAt: timestamp } }) : await tx.material.create({ data: { id: context.entityId ?? command.entityId, topicId: 'topicId' in data ? data.topicId : null, taskId: 'taskId' in data ? data.taskId : null, kind: 'kind' in data ? data.kind : 'text', title: data.title!, uri: data.uri, createdAt: timestamp, updatedAt: timestamp } });
    await tx.materialVersion.create({ data: { materialId: material.id, revision: material.revision, content, contentHash, metadata: JSON.stringify(data.metadata ?? (previous ? parseJson(previous.metadata, {}) : {})), attachmentPath, sourceOriginalPath: bytes ? attachmentPath : previous?.sourceOriginalPath ?? previous?.attachmentPath, format, authoritativeContent, supplementalContent, schemaVersion: previous?.schemaVersion, fileName, mimeType, createdAt: timestamp } });
    if (!existing && material.taskId) await seedLegacyLink(tx, material.id, material.taskId, actor);
    await afterMaterialVersion(tx, material);
    await recordChange(tx, 'material', material.id, existing ? 'update' : 'create', beforeSnap ? { ...beforeSnap, content: previous?.content ?? '' } : null, { ...await materialSnapshot(tx, material), content, contentHash }, context);
    return { ...material, content, contentHash, hasAttachment: Boolean(attachmentPath) };
  }
  if (command.kind === 'material.archive') {
    const before = await tx.material.findUniqueOrThrow({ where: { id: command.targetId } });
    const beforeSnap = await materialSnapshot(tx, before);
    const data = z.object({ archived: z.boolean() }).parse(command.input);
    const result = await tx.material.update({ where: { id: before.id, revision: command.expectedRevision }, data: { archivedAt: data.archived ? timestamp : null, organizationRevision: { increment: 1 }, updatedAt: timestamp } });
    await indexCurrentVersion(tx, result);
    await recordChange(tx, 'material', before.id, data.archived ? 'archive' : 'restore', beforeSnap, await materialSnapshot(tx, result), context);
    return result;
  }
  const existing = command.kind !== 'memory.create' ? await tx.memory.findUniqueOrThrow({ where: { id: command.targetId } }) : null;
  const data = existing ? memoryUpdateSchema.parse(command.kind === 'memory.retire' ? { ...command.input, status: 'retired' } : command.input) : memorySchema.parse(command.input);
  const evidence = data.evidence ?? (existing ? readEvidence(existing.evidence) : []);
  const labels = data.labels ?? (existing ? readLabels(existing.labels) : []);
  return persistMemory(tx, actor, command, context, { existing, topicId: existing ? existing.topicId : 'topicId' in data ? data.topicId : null, title: data.title ?? existing!.title, content: data.content ?? existing!.content, kind: data.kind ?? existing!.kind, status: ('status' in data && data.status) || existing?.status || 'active', evidence, reason: data.reason, importance: data.importance ?? existing?.importance ?? 3, labels, origin: memoryOrigin(actor, data.origin, existing?.origin) });
}

export function registerKnowledgeCommands() {
  const schemas = { 'material.create': materialSchema, 'material.update': materialUpdateSchema, 'material.archive': z.object({ archived: z.boolean() }).strict(), 'memory.create': memorySchema, 'memory.update': memoryUpdateSchema, 'memory.retire': memoryUpdateSchema };
  const descriptions: Record<string, string> = { 'memory.create': '保存记忆。importance（1到5）、labels 和 origin 都可以省略；省略时重要度为 3，标签为空，来源按调用方记为 manual、ai 或 mcp。', 'memory.update': '修订记忆。省略的字段保持原值；labels 传空数组会清空标签。' };
  for (const [kind, schema] of Object.entries(schemas)) registerCommandHandler(kind, { inspect: inspectKnowledgeCommand, execute: executeKnowledgeCommand, forceProposal: true, inputSchema: jsonSchema(schema), ...(descriptions[kind] ? { description: descriptions[kind] } : {}) });
  registerEvidenceValidator(validateKnowledgeEvidence);
  registerUndoHandler('material', undoKnowledgeChange);
  registerUndoHandler('memory', undoKnowledgeChange);
}

export async function undoKnowledgeChange(tx: KnowledgeDb, actor: Actor, record: UndoRecord, _context: MutationContext) {
  assertOwner(actor);
  if (record.entityType === 'material') assertDocumentWritable();
  const before = record.beforeSnapshot ? JSON.parse(record.beforeSnapshot) : null;
  const after = record.afterSnapshot ? JSON.parse(record.afterSnapshot) : null;
  if (!after) throw knowledgeFailure('UNDO_CONFLICT', '缺少可验证的知识版本');
  if (record.entityType === 'material' && before?.links && before.revision === after.revision) {
    const current = await tx.material.findUnique({ where: { id: record.entityId } });
    if (!current) throw knowledgeFailure('UNDO_CONFLICT', '材料已有后续修改');
    await checkKnowledgeScope(tx, actor, current.topicId, true);
    return restoreOrganization(tx, current, before, after, _context);
  }
  const dependents = await tx.memory.findMany({ where: { status: 'active', id: { not: record.entityId } }, select: { evidence: true } });
  if (dependents.some((row) => readEvidence(row.evidence).some((ref) => ref.type === record.entityType && ref.id === record.entityId && ref.revision === after.revision))) throw knowledgeFailure('UNDO_CONFLICT', '该版本已有后续有效记忆引用，不能撤销');
  const timestamp = knowledgeNow();
  if (record.entityType === 'material') {
    const current = await tx.material.findUnique({ where: { id: record.entityId } });
    if (!current || current.revision !== after.revision) throw knowledgeFailure('UNDO_CONFLICT', '材料已有后续修改');
    await checkKnowledgeScope(tx, actor, current.topicId, true);
    const source = await tx.materialVersion.findUniqueOrThrow({ where: { materialId_revision: { materialId: current.id, revision: before?.revision ?? current.revision } } });
    const references = await referencesForVersion(tx, actor, current.kind, source);
    const result = await tx.material.update({ where: { id: current.id, revision: current.revision }, data: { title: before?.title ?? current.title, uri: before ? before.uri : current.uri, archivedAt: before ? before.archivedAt : timestamp, ...(before ? { taskId: before.taskId ?? null } : {}), revision: { increment: 1 }, updatedAt: timestamp } });
    const { id: _id, ...version } = source;
    await tx.materialVersion.create({ data: { ...version, revision: result.revision, createdAt: timestamp } });
    await recordReferences(tx, result.id, result.revision, references);
    await afterMaterialVersion(tx, result);
    if (before?.links) {
      if (current.organizationRevision !== after.organizationRevision) throw knowledgeFailure('UNDO_CONFLICT', '材料整理已有后续修改');
      await replaceOrganization(tx, result.id, before);
    }
    return result;
  }
  const current = await tx.memory.findUnique({ where: { id: record.entityId } });
  if (!current || current.revision !== after.revision) throw knowledgeFailure('UNDO_CONFLICT', '记忆已有后续修改');
  await checkKnowledgeScope(tx, actor, current.topicId, true);
  const desired = before ?? { ...current, status: 'retired' };
  const result = await tx.memory.update({ where: { id: current.id, revision: current.revision }, data: { title: desired.title, content: desired.content, kind: desired.kind, status: desired.status, health: desired.health, evidence: desired.evidence, importance: desired.importance ?? current.importance, labels: desired.labels ?? current.labels, origin: desired.origin ?? current.origin, revision: { increment: 1 }, updatedAt: timestamp } });
  await tx.memoryVersion.create({ data: { memoryId: result.id, revision: result.revision, title: result.title, content: result.content, kind: result.kind, status: result.status, health: result.health, evidence: result.evidence, importance: result.importance, labels: result.labels, origin: result.origin, reason: `撤销${record.operation}，保留历史版本`, createdAt: timestamp } });
  await syncLabelEntities(tx, { ...result, labels: readLabels(result.labels) });
  return result;
}

async function withCurrentFiles<T extends { id: string; revision: number; taskId: string | null }>(actor: Actor, items: T[]) {
  if (!items.length) return [];
  const versions = await prisma.materialVersion.findMany({ where: { OR: items.map((item) => ({ materialId: item.id, revision: item.revision })) }, select: { materialId: true, fileName: true, mimeType: true } });
  const files = new Map(versions.map((version) => [version.materialId, version]));
  const taskIds = [...new Set(items.flatMap((item) => item.taskId ? [item.taskId] : []))];
  const tasks = taskIds.length ? await prisma.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, title: true, topicId: true } }) : [];
  const titles = new Map(tasks.filter((task) => topicVisible(actor, task.topicId)).map((task) => [task.id, task.title]));
  return items.map((item) => ({ ...item, fileName: files.get(item.id)?.fileName ?? null, mimeType: files.get(item.id)?.mimeType ?? null, taskId: item.taskId && titles.has(item.taskId) ? item.taskId : null, taskTitle: item.taskId && titles.has(item.taskId) ? titles.get(item.taskId) ?? null : null }));
}

export class KnowledgeService {
  async materials(actor: Actor, topicId: string | null, options: { taskId?: string; includeArchived?: boolean; archived?: 'only'; kind?: 'text' | 'markdown' | 'link' | 'thread' | 'attachment'; since?: string; linked?: 'task'; sort?: 'title' | 'kind' | 'updatedAt'; dir?: 'asc' | 'desc'; cursor?: number; limit?: number } = {}) {
    await checkKnowledgeScope(prisma, actor, topicId);
    const limit = Math.min(100, Math.max(1, options.limit ?? 40));
    const offset = Math.max(0, options.cursor ?? 0);
    const since = normalizedSince(options.since);
    const direction = options.dir === 'asc' ? 'asc' as const : 'desc' as const;
    const orderBy = options.sort === 'title' ? [{ title: direction }, { id: 'asc' as const }] : options.sort === 'kind' ? [{ kind: direction }, { id: 'asc' as const }] : [{ updatedAt: direction }, { id: 'asc' as const }];
    // Retired background excerpts hidden by the legacy-excerpt migration stay readable by id and through
    // evidence; the full listing (includeArchived, used by export) still returns them.
    const hideLegacy = options.includeArchived ? {} : { NOT: { managed: true, id: { startsWith: LEGACY_EXCERPT_PREFIX } } };
    const where = { topicId, sourceTaskId: null, ...hideLegacy, ...(options.taskId ? { taskId: options.taskId } : options.linked === 'task' ? { taskId: { not: null } } : {}), ...(options.kind ? { kind: options.kind } : {}), ...(since ? { createdAt: { gte: since } } : {}), ...(options.archived === 'only' ? { archivedAt: { not: null } } : options.includeArchived ? {} : { archivedAt: null }) };
    const [rows, total] = await Promise.all([prisma.material.findMany({ where, orderBy, take: limit, skip: offset }), prisma.material.count({ where })]);
    const items = await withCurrentFiles(actor, rows);
    return { items, total, nextCursor: offset + items.length < total ? offset + items.length : null, hasMore: offset + items.length < total };
  }
  async material(actor: Actor, id: string) {
    const material = await readableMaterial(prisma, actor, id);
    if (!material) throw knowledgeFailure('NOT_FOUND', '材料不存在', 404);
    await checkKnowledgeScope(prisma, actor, material.topicId);
    const versions = await prisma.materialVersion.findMany({ where: { materialId: id }, orderBy: { revision: 'desc' } });
    const [visible] = await withCurrentFiles(actor, [material]);
    return { ...material, taskId: visible.taskId, taskTitle: visible.taskTitle, versions: versions.map((value) => ({ ...publicVersion(value), content: versionProjection(material.kind, value), ...versionReadCapability(material.kind, value), metadata: parseJson(value.metadata, {}) })) };
  }
  async attachment(actor: Actor, id: string, revision: number) {
    const material = await readableMaterial(prisma, actor, id);
    if (!material) throw knowledgeFailure('NOT_FOUND', '材料不存在', 404);
    await checkKnowledgeScope(prisma, actor, material.topicId);
    const version = await prisma.materialVersion.findUnique({ where: { materialId_revision: { materialId: id, revision } } });
    if (!version?.attachmentPath) throw knowledgeFailure('NOT_FOUND', '附件不存在', 404);
    await referencesForVersion(prisma, actor, material.kind, version);
    const bytes = await readKnowledgeBlob(version.attachmentPath);
    return { bytes, fileName: version.fileName ?? 'attachment', mimeType: version.mimeType ?? 'application/octet-stream' };
  }
  async memories(actor: Actor, topicId: string | null, options: { history?: boolean; status?: 'active' | 'history' | 'all'; q?: string; cursor?: number; limit?: number } = {}) {
    await checkKnowledgeScope(prisma, actor, topicId);
    const status = options.status ?? (options.history ? 'all' : 'active');
    const where = { topicId, ...(status === 'active' ? { status: 'active' } : status === 'history' ? { status: { in: ['retired', 'superseded'] } } : {}) };
    const offset = Math.max(0, options.cursor ?? 0);
    const limit = Math.min(100, Math.max(1, options.limit ?? 40));
    const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('en-US');
    const terms = normalize(options.q ?? '').split(/\s+/).filter(Boolean);
    const ordered = await prisma.memory.findMany({ where, orderBy: [{ importance: 'desc' }, { updatedAt: 'desc' }, { id: 'asc' }] });
    const matched = terms.length ? ordered.filter((row) => terms.every((term) => normalize(`${row.title}\n${row.content}\n${readLabels(row.labels).join(' ')}`).includes(term))) : ordered;
    const records = matched.slice(offset, offset + limit);
    const items = [];
    for (const row of records) { const evidence = readEvidence(row.evidence); items.push({ ...row, labels: readLabels(row.labels), evidence, health: await evidenceHealth(prisma, actor, evidence, row.topicId) }); }
    return { items, total: matched.length, nextCursor: offset + records.length < matched.length ? offset + records.length : null, hasMore: offset + records.length < matched.length };
  }
  async memory(actor: Actor, id: string) {
    const row = await prisma.memory.findUnique({ where: { id } });
    if (!row) throw knowledgeFailure('NOT_FOUND', '记忆不存在', 404);
    await checkKnowledgeScope(prisma, actor, row.topicId);
    const evidence = readEvidence(row.evidence);
    const versions = await prisma.memoryVersion.findMany({ where: { memoryId: id }, orderBy: { revision: 'desc' } });
    return { ...row, labels: readLabels(row.labels), evidence, health: await evidenceHealth(prisma, actor, evidence, row.topicId), versions: versions.map((item) => ({ ...item, labels: readLabels(item.labels), evidence: readEvidence(item.evidence) })) };
  }
  async briefNotes(actor: Actor, topicId: string | null) {
    await checkKnowledgeScope(prisma, actor, topicId);
    const id = topicId ? `topic:${topicId}` : 'inbox';
    const row = await prisma.workingBrief.findUnique({ where: { id }, select: { manualNotes: true } });
    return { manualNotes: row?.manualNotes ?? '' };
  }
  async brief(actor: Actor, topicId: string | null) {
    const snapshot = await takeKnowledgeSnapshot(actor, { topicId });
    const id = topicId ? `topic:${topicId}` : 'inbox';
    const previous = await prisma.workingBrief.findUnique({ where: { id } });
    const manifest = snapshot.sources.map(({ type, id: sourceId, revision, hash }) => ({ type, id: sourceId, revision, hash }));
    const memories = await this.memories(actor, topicId);
    const stale = memories.items.filter((item) => item.health !== 'current');
    const lines = ['# 当前简报', '', '## 任务', ...snapshot.sources.filter((source) => source.type === 'task').map((source) => { const task = parseJson(source.content, { status: '', title: source.title }); return `- [${task.status}] ${task.title}`; }), '', '## 有效记忆', ...snapshot.sources.filter((source) => source.type === 'memory').map((source) => `- ${source.title}：${source.content.slice(0, 1000)}`), '', '## 需要复核', ...stale.map((row) => `- ${row.title}（${row.health}）`)];
    if (snapshot.truncated) lines.push('', '部分资料未展开，请按需查找详情。');
    const timestamp = knowledgeNow();
    // Regeneration only updates derived fields; manualNotes and its revision are never overwritten.
    const content = lines.join('\n');
    const row = await prisma.workingBrief.upsert({ where: { id }, create: { id, topicId, content, manifest: JSON.stringify(manifest), generatedAt: timestamp, updatedAt: timestamp }, update: { content, manifest: JSON.stringify(manifest), generatedAt: timestamp } });
    return { ...row, manifest, previouslyStale: Boolean(previous && previous.manifest !== JSON.stringify(manifest)), truncated: snapshot.truncated };
  }
  async saveBrief(actor: Actor, input: { topicId: string | null; expectedVersion: number; manualNotes: string }) {
    assertOwner(actor);
    await checkKnowledgeScope(prisma, actor, input.topicId, true);
    const id = input.topicId ? `topic:${input.topicId}` : 'inbox';
    const data = z.object({ topicId: z.string().nullable(), expectedVersion: z.number().int().positive(), manualNotes: z.string().max(10_000) }).parse(input);
    const updated = await prisma.workingBrief.updateMany({ where: { id, revision: data.expectedVersion }, data: { manualNotes: data.manualNotes, revision: { increment: 1 }, updatedAt: knowledgeNow() } });
    if (!updated.count) throw knowledgeFailure('VERSION_CONFLICT', '简报备注已变化，请重新加载');
    return this.brief(actor, input.topicId);
  }
  async search(actor: Actor, input: { topicId: string | null; q: string; includeHistory?: boolean; cursor?: number; limit?: number }) {
    await checkKnowledgeScope(prisma, actor, input.topicId);
    const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();
    const query = normalize(input.q);
    if (!query || query.length > 500) throw knowledgeFailure('INVALID_QUERY', '请输入 1 至 500 个字符的检索内容', 400);
    const terms = query.split(' ');
    const rows: Array<{ type: string; id: string; revision: number; title: string; content: string; status: string; updatedAt: string }> = [];
    const tasks = await prisma.task.findMany({ where: { topicId: input.topicId, ...(input.includeHistory ? {} : { deletedAt: null }) } });
    for (const task of tasks) rows.push({ type: 'task', id: task.id, revision: task.revision, title: task.title, content: `${task.description}\n${task.resultSummary}`, status: task.deletedAt ? 'deleted' : task.status, updatedAt: task.updatedAt });
    const materials = await prisma.material.findMany({ where: { topicId: input.topicId, sourceTaskId: null, ...(input.includeHistory ? {} : { archivedAt: null }) }, include: { versions: true } });
    for (const material of materials) for (const version of material.versions) {
      if (!input.includeHistory && version.revision !== material.revision) continue;
      rows.push({ type: 'material', id: material.id, revision: version.revision, title: material.title, content: versionProjection(material.kind, version), status: material.archivedAt ? 'archived' : version.revision === material.revision ? 'current' : 'historical', updatedAt: version.createdAt });
    }
    const memories = await prisma.memory.findMany({ where: { topicId: input.topicId, ...(input.includeHistory ? {} : { status: 'active' }) }, include: { versions: true } });
    for (const memory of memories) {
      const health = await evidenceHealth(prisma, actor, readEvidence(memory.evidence), memory.topicId);
      if (!input.includeHistory && health !== 'current') continue;
      for (const version of memory.versions) {
        if (!input.includeHistory && version.revision !== memory.revision) continue;
        rows.push({ type: 'memory', id: memory.id, revision: version.revision, title: version.title, content: `${version.content}\n${readLabels(version.labels).join(' ')}`, status: version.revision === memory.revision ? health === 'current' ? memory.status : health : 'historical', updatedAt: version.createdAt });
      }
    }
    const hits = rows.filter((row) => terms.every((term) => normalize(`${row.title}\n${row.content}`).includes(term))).map((row) => {
      const normalizedTitle = normalize(row.title);
      const rank = normalizedTitle === query ? 0 : normalizedTitle.includes(query) ? 1 : 2;
      const offset = Math.max(0, normalize(row.content).indexOf(terms[0]) - 60);
      return { ...row, content: undefined, snippet: row.content.slice(offset, offset + 300), rank };
    }).sort((a, b) => a.rank - b.rank || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id) || b.revision - a.revision);
    const cursor = Math.max(0, input.cursor ?? 0), limit = Math.min(100, Math.max(1, input.limit ?? 30));
    return { items: hits.slice(cursor, cursor + limit), total: hits.length, nextCursor: cursor + limit < hits.length ? cursor + limit : null, hasMore: cursor + limit < hits.length, mode: 'literal' };
  }
}
