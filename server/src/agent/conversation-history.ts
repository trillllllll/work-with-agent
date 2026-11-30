import type { Prisma } from '@prisma/client';
import { DomainError } from '../domain/task.js';
import { readStoredApproval } from '../domain/task-batch-types.js';

/**
 * Bounded history pages for the built-in assistant (work and study).
 *
 * Messages keep their existing order, (createdAt asc, id asc). A cursor names one
 * row by that pair, so new messages never shift an older page. Pages start on a
 * user turn so an assistant row and its tool rows arrive together.
 */
export const HISTORY_PAGE_DEFAULT = 40;
export const HISTORY_PAGE_MAX = 200;
/** Extra rows a page may take to reach the start of its user turn. */
export const HISTORY_TURN_SNAP_MAX = 200;
/** A reload that keeps the client's window start returns at most this many rows. */
export const HISTORY_WINDOW_MAX = 400;

type Tx = Prisma.TransactionClient;
export type HistoryCursor = { createdAt: string; id: string };
type Row = { id: string; role: string; createdAt: string; toolCalls: string | null; toolCallId: string | null };
type ApprovalRow = { id: string; status: string; result: string | null; updatedAt: string };

const invalidCursor = () => new DomainError('INVALID_CURSOR', '历史位置无效，请重新打开会话', 400);

export function encodeHistoryCursor(row: { createdAt: string; id: string }) {
  return Buffer.from(JSON.stringify([row.createdAt, row.id]), 'utf8').toString('base64url');
}

export function decodeHistoryCursor(value: unknown): HistoryCursor {
  if (typeof value !== 'string' || !value || value.length > 600 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalidCursor();
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { throw invalidCursor(); }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw invalidCursor();
  const [createdAt, id] = parsed;
  if (typeof createdAt !== 'string' || createdAt.length > 64 || typeof id !== 'string' || !id || id.length > 200) throw invalidCursor();
  return { createdAt, id };
}

export function parseHistoryLimit(value: unknown) {
  if (value === undefined || value === '') return HISTORY_PAGE_DEFAULT;
  const limit = typeof value === 'string' && /^\d{1,4}$/.test(value) ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_MAX) throw new DomainError('INVALID_LIMIT', '每页条数须在 1 到 200 之间', 400);
  return limit;
}

const olderThan = (cursor: HistoryCursor): Prisma.MessageWhereInput => ({ OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] });
const atOrAfter = (cursor: HistoryCursor): Prisma.MessageWhereInput => ({ OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gte: cursor.id } }] });
const newestFirst = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
const oldestFirst = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

async function hasRowsBefore(tx: Tx, conversationId: string, cursor: HistoryCursor) {
  return Boolean(await tx.message.findFirst({ where: { conversationId, ...olderThan(cursor) }, select: { id: true } }));
}

/** The newest `limit` rows before `before` (or the end), widened back to the start of a user turn. */
export async function readHistoryTail<T extends Row>(tx: Tx, conversationId: string, limit: number, before?: HistoryCursor) {
  const where = { conversationId, ...(before ? olderThan(before) : {}) };
  let rows = await tx.message.findMany({ where, orderBy: newestFirst, take: limit }) as unknown as T[];
  const oldest = rows.at(-1);
  if (oldest && oldest.role !== 'user') {
    const extra = await tx.message.findMany({ where: { conversationId, ...olderThan(oldest) }, orderBy: newestFirst, take: HISTORY_TURN_SNAP_MAX }) as unknown as T[];
    const user = extra.findIndex(row => row.role === 'user');
    rows = rows.concat(user >= 0 ? extra.slice(0, user + 1) : extra);
  }
  rows.reverse();
  const first = rows[0];
  return { rows, hasOlder: first ? await hasRowsBefore(tx, conversationId, first) : false };
}

/** Every row from the client's window start onward, or null once that range is no longer bounded. */
export async function readHistoryFrom<T extends Row>(tx: Tx, conversationId: string, from: HistoryCursor) {
  const rows = await tx.message.findMany({ where: { conversationId, ...atOrAfter(from) }, orderBy: oldestFirst, take: HISTORY_WINDOW_MAX + 1 }) as unknown as T[];
  if (rows.length > HISTORY_WINDOW_MAX) return null;
  return { rows, hasOlder: await hasRowsBefore(tx, conversationId, from) };
}

function callIds(rows: Row[]) {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.role !== 'assistant' || !row.toolCalls) continue;
    try {
      const parsed = JSON.parse(row.toolCalls) as unknown;
      if (Array.isArray(parsed)) for (const call of parsed) if (call && typeof call === 'object' && typeof (call as { id?: unknown }).id === 'string') ids.add((call as { id: string }).id);
    } catch { /* Unreadable calls place nothing, same as the client. */ }
  }
  return ids;
}

/** Same placement rule as the client's approvalsOnMessage. */
function approvalLink(approval: ApprovalRow) {
  const read = readStoredApproval(approval.result);
  return { assistantMessageId: read.assistantMessageId, toolCallId: read.toolCallId };
}

function placedOn(approval: ApprovalRow, ids: Set<string>, calls: Set<string>) {
  const link = approvalLink(approval);
  if (link.assistantMessageId) return ids.has(link.assistantMessageId);
  return Boolean(link.toolCallId && calls.has(link.toolCallId));
}

/** Approvals whose card renders on a message of this page. */
export function approvalsForPage<A extends ApprovalRow>(approvals: A[], rows: Row[]) {
  const ids = new Set(rows.map(row => row.id)), calls = callIds(rows);
  return approvals.filter(approval => placedOn(approval, ids, calls));
}

/**
 * Approvals for the latest window: placed in it, still pending, changed since the
 * window began, or pointing at no message at all (they render below the thread).
 * The rest arrive with the older page that holds their message.
 */
export async function approvalsForWindow<A extends ApprovalRow>(tx: Tx, conversationId: string, approvals: A[], rows: Row[]) {
  const ids = new Set(rows.map(row => row.id)), calls = callIds(rows);
  const since = rows[0]?.createdAt ?? '';
  const undecided: A[] = [];
  const kept = new Set<string>();
  for (const approval of approvals) {
    if (placedOn(approval, ids, calls) || approval.status === 'pending' || approval.updatedAt >= since) kept.add(approval.id);
    else undecided.push(approval);
  }
  const messageIds = [...new Set(undecided.flatMap(approval => approvalLink(approval).assistantMessageId ?? []))];
  const existing = new Set(messageIds.length ? (await tx.message.findMany({ where: { conversationId, id: { in: messageIds } }, select: { id: true } })).map(row => row.id) : []);
  for (const approval of undecided) {
    const link = approvalLink(approval);
    if (link.assistantMessageId) { if (!existing.has(link.assistantMessageId)) kept.add(approval.id); continue; }
    if (!link.toolCallId) { kept.add(approval.id); continue; }
    const claimed = await tx.message.findFirst({ where: { conversationId, role: 'assistant', toolCalls: { contains: JSON.stringify(link.toolCallId) } }, select: { id: true } });
    if (!claimed) kept.add(approval.id);
  }
  return approvals.filter(approval => kept.has(approval.id));
}

/**
 * Tool rows whose assistant call sits outside this page (an approval decided long
 * after its turn). The client keeps them hidden until that assistant row loads,
 * instead of showing them under the wrong reply.
 */
export async function toolRowsPairedOutside(tx: Tx, conversationId: string, rows: Row[]) {
  const ids = new Set(rows.map(row => row.id)), calls = callIds(rows);
  const outside = new Set<string>();
  for (const row of rows) {
    if (row.role !== 'tool' || !row.toolCallId || calls.has(row.toolCallId)) continue;
    const claimed = await tx.message.findFirst({ where: { conversationId, role: 'assistant', toolCalls: { contains: JSON.stringify(row.toolCallId) } }, select: { id: true } });
    if (claimed && !ids.has(claimed.id)) outside.add(row.id);
  }
  return outside;
}

/** Run ids recorded on assistant citation parts (the run that wrote the reply). */
export function citationRunIds(rows: Array<{ partsJson: string | null }>) {
  const ids = new Set<string>();
  for (const row of rows) {
    try {
      const parts = JSON.parse(row.partsJson || '[]') as Array<{ type?: string; runId?: unknown }>;
      for (const part of Array.isArray(parts) ? parts : []) if (part?.type === 'assistant_citations' && typeof part.runId === 'string') ids.add(part.runId);
    } catch { /* Unreadable parts carry no run. */ }
  }
  return ids;
}
