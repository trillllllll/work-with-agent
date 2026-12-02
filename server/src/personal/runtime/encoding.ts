import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ActionRef, EventKind, EventPayloads, InboxEvent, Scope } from './contracts.js';
import type { PersonalInbox } from '@prisma/client';

export const stableKey = (parts: readonly (string | number)[]) => JSON.stringify(parts);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, field]) => [key, canonical(field)]));
  }
  return value;
}

export const inputDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

export function dispatchKey(scope: Scope, taskId: string, action: Pick<ActionRef, 'approvalId' | 'grantRevision'>) {
  return stableKey(['personal-read', scope.workspaceId, taskId, action.approvalId, action.grantRevision]);
}

export const instant = z.string().datetime({ precision: 3 }).refine(
  value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
);
const id = z.string().min(1);
const positive = z.number().int().positive();
const epoch = z.number().int().nonnegative();
const taskRef = { taskId: id, originSeq: positive };
const candidate = z.object({ nodeId: id, locationId: id }).strict();
const scope = z.object({ ownerId: id, workspaceId: id, timelineId: id }).strict();
const waitBase = { waitId: id, deadlineAt: instant, checkpointRevision: positive };
const wait = z.discriminatedUnion('kind', [
  z.object({ ...waitBase, kind: z.literal('device_choice'), match: z.object({ candidates: z.array(candidate).min(1) }).strict() }).strict(),
  z.object({ ...waitBase, kind: z.literal('approval'), match: z.object({ approvalId: id, grantRevision: positive }).strict() }).strict(),
  z.object({ ...waitBase, kind: z.literal('device_online'), match: z.object({ nodeId: id, connectionEpoch: epoch }).strict() }).strict(),
  z.object({ ...waitBase, kind: z.literal('receipt'), match: z.object({ dispatchKey: id }).strict() }).strict(),
  z.object({ ...waitBase, kind: z.literal('reconciliation'), match: z.object({ dispatchKey: id }).strict() }).strict(),
]);
export const sourceRef = z.union([
  z.object({ kind: z.literal('memory'), id, revision: positive }).strict(),
  z.object({ kind: z.enum(['conversation', 'personal_read']), id }).strict(),
]);
export const checkpointSchema = z.object({
  version: z.literal(1), revision: positive, taskId: id, scope, rootEventId: id,
  originSeq: positive.nullable(), stage: z.enum(['respond', 'discover', 'choose', 'approve', 'dispatch', 'settle']),
  goalRef: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('turn'), seq: positive }).strict(),
    z.object({ kind: z.literal('schedule'), scheduleId: id, scheduleRevision: positive, dueAt: instant }).strict(),
  ]),
  wait: wait.nullable(),
  action: z.object({ approvalId: id, grantRevision: positive, dispatchKey: id, jobId: id.optional() }).strict().nullable(),
  sourceRefs: z.array(sourceRef),
}).strict();

const payloads = {
  'chat.accepted': z.object({ originSeq: positive, requestKey: id, quoteSeq: positive.optional() }).strict(),
  'schedule.due': z.object({ scheduleId: id, scheduleRevision: positive, dueAt: instant }).strict(),
  'device.choice': z.object({ ...taskRef, waitId: id, choice: z.union([candidate, z.object({ cancel: z.literal(true) }).strict()]) }).strict(),
  'approval.changed': z.object({ ...taskRef, approvalId: id, grantRevision: positive, decision: z.enum(['approve', 'deny', 'revoke', 'expire']) }).strict(),
  'device.reconnected': z.object({ taskId: id, nodeId: id, connectionEpoch: positive }).strict(),
  'device.receipt': z.object({ ...taskRef, jobId: id, dispatchKey: id, receiptId: id }).strict(),
  'wait.timeout': z.object({ taskId: id, waitId: id, checkpointRevision: positive }).strict(),
};

export function eventKey(event: { [K in EventKind]: { kind: K; payload: EventPayloads[K] } }[EventKind]) {
  switch (event.kind) {
    case 'chat.accepted': return stableKey(['chat', event.payload.requestKey]);
    case 'schedule.due': return stableKey(['due', event.payload.scheduleId, event.payload.scheduleRevision, event.payload.dueAt]);
    case 'device.choice': return stableKey(['choice', event.payload.taskId, event.payload.waitId]);
    case 'approval.changed': {
      const { decision, approvalId, grantRevision } = event.payload;
      return stableKey([decision === 'approve' || decision === 'deny' ? 'decision' : decision, approvalId, grantRevision]);
    }
    case 'device.reconnected': return stableKey(['reconnect', event.payload.taskId, event.payload.nodeId, event.payload.connectionEpoch]);
    case 'device.receipt': return stableKey(['receipt', event.payload.dispatchKey]);
    case 'wait.timeout': return stableKey(['timeout', event.payload.taskId, event.payload.waitId, event.payload.checkpointRevision]);
  }
}

export function decodeEvent(row: PersonalInbox): InboxEvent | undefined {
  const { id, version, kind, ownerId, workspaceId, timelineId, key, inputHash, producer, producerId, acceptedAt, availableAt } = row;
  if (version !== 1 || !Object.hasOwn(payloads, kind)) return;
  if (producer !== 'owner' && producer !== 'scheduler' && producer !== 'node' && producer !== 'runtime') return;
  if ((kind === 'chat.accepted' || kind === 'device.choice') && (producer !== 'owner' || producerId !== ownerId)) return;
  if (kind === 'schedule.due' && producer !== 'scheduler') return;
  if ((kind === 'device.receipt' || kind === 'device.reconnected') && producer !== 'node') return;
  if (kind === 'wait.timeout' && producer !== 'runtime') return;
  if (kind === 'approval.changed' && (producer === 'owner' ? producerId !== ownerId : producer !== 'runtime')) return;
  try {
    const payload = payloads[kind as EventKind].parse(JSON.parse(row.payloadJson));
    const event = { version, id, kind, scope: { ownerId, workspaceId, timelineId }, key, inputHash, producer, producerId, acceptedAt, availableAt, payload } as InboxEvent;
    if (event.kind === 'approval.changed' && producer !== 'owner' &&
      (producerId !== event.payload.taskId || !['expire', 'revoke'].includes(event.payload.decision))) return;
    if (event.kind === 'schedule.due' && event.payload.scheduleId !== producerId) return;
    if (event.kind === 'wait.timeout' && event.payload.taskId !== producerId) return;
    if (event.kind === 'device.reconnected' && event.payload.nodeId !== producerId) return;
    if (eventKey(event) === key) return event;
  } catch { /* Invalid persistent format is handled by the inbox. */ }
}

export function sameScope(a: Scope, b: Scope) {
  return a.ownerId === b.ownerId && a.workspaceId === b.workspaceId && a.timelineId === b.timelineId;
}
