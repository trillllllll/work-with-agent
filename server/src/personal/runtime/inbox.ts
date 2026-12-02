import { randomUUID } from 'node:crypto';
import type { PersonalInbox, PersonalRuntimeTask, Prisma } from '@prisma/client';
import type { CheckpointV1, EventKind, InboxEvent, Scope } from './contracts.js';
import { checkpointSchema, decodeEvent, eventKey, inputDigest, sameScope } from './encoding.js';
import { runtimeConflict } from './authority.js';

export type EventInput = {
  [K in EventKind]: Pick<InboxEvent<K>, 'kind' | 'payload' | 'producer' | 'producerId'>
}[EventKind];

export async function existingEvent(tx: Prisma.TransactionClient, scope: Scope, key: string, inputHash: string) {
  const row = await tx.personalInbox.findUnique({
    where: { ownerId_workspaceId_timelineId_key: { ...scope, key } },
  });
  if (row && row.inputHash !== inputHash) throw runtimeConflict('IDEMPOTENCY_CONFLICT');
  return row;
}

export async function insertEvent(
  tx: Prisma.TransactionClient, scope: Scope, event: EventInput, taskId: string, acceptedAt: string,
  inputHash = inputDigest(event.payload),
) {
  const data = {
    ...scope, id: randomUUID(), version: 1, kind: event.kind, key: eventKey(event), inputHash,
    producer: event.producer, producerId: event.producerId, payloadJson: JSON.stringify(event.payload),
    taskId, acceptedAt, availableAt: acceptedAt,
  };
  if (!decodeEvent({ ...data, status: 'pending', leaseUntil: null, attempts: 0, errorCode: null })) {
    throw runtimeConflict('PERSONAL_EVENT_INVALID');
  }
  return tx.personalInbox.create({ data });
}

export async function createTask(tx: Prisma.TransactionClient, event: PersonalInbox, checkpoint: CheckpointV1, inputKind: string, inputJson: string) {
  const { scope, taskId, originSeq } = checkpoint;
  return tx.personalRuntimeTask.create({
    data: {
      ...scope, id: taskId, rootEventId: event.id, originSeq, inputKind, inputJson,
      state: 'ready', scheduleId: checkpoint.goalRef.kind === 'schedule' ? checkpoint.goalRef.scheduleId : null,
      checkpointJson: JSON.stringify(checkpoint), revision: checkpoint.revision,
    },
  });
}

export function initialCheckpoint(scope: Scope, taskId: string, eventId: string, goalRef: CheckpointV1['goalRef'], stage: CheckpointV1['stage']): CheckpointV1 {
  return {
    version: 1, revision: 1, taskId, scope, rootEventId: eventId, originSeq: goalRef.kind === 'turn' ? goalRef.seq : null,
    stage, goalRef, action: null, wait: null, sourceRefs: [],
  };
}

export function persistedCheckpoint(task: PersonalRuntimeTask): CheckpointV1 | undefined {
  try {
    const cp = checkpointSchema.parse(JSON.parse(task.checkpointJson));
    if (cp.taskId === task.id && cp.rootEventId === task.rootEventId && cp.revision === task.revision &&
      cp.originSeq === task.originSeq && sameScope(cp.scope, task) &&
      (cp.goalRef.kind === 'turn' ? task.scheduleId === null && cp.goalRef.seq === cp.originSeq : cp.goalRef.scheduleId === task.scheduleId) &&
      (cp.wait?.waitId ?? null) === task.waitId && (cp.wait?.deadlineAt ?? null) === task.waitDeadlineAt &&
      (!cp.wait || cp.wait.checkpointRevision === cp.revision)) return cp;
  } catch { /* Invalid persistent format is handled by the worker. */ }
}

export function matchesWait(event: InboxEvent, cp: CheckpointV1) {
  const { wait, action } = cp;
  if (!wait) return false;
  if ('originSeq' in event.payload && event.payload.originSeq !== cp.originSeq) return false;
  switch (event.kind) {
    case 'device.choice': {
      const { choice, waitId } = event.payload;
      return wait.kind === 'device_choice' && waitId === wait.waitId &&
        ('cancel' in choice || wait.match.candidates.some(c => c.nodeId === choice.nodeId && c.locationId === choice.locationId));
    }
    case 'approval.changed':
      return wait.kind === 'approval' && wait.match.approvalId === event.payload.approvalId &&
        wait.match.grantRevision === event.payload.grantRevision;
    case 'device.reconnected':
      return wait.kind === 'device_online' && wait.match.nodeId === event.payload.nodeId &&
        event.payload.connectionEpoch > wait.match.connectionEpoch;
    case 'device.receipt':
      return (wait.kind === 'receipt' || wait.kind === 'reconciliation') && wait.match.dispatchKey === event.payload.dispatchKey &&
        action?.jobId === event.payload.jobId && action.dispatchKey === event.payload.dispatchKey &&
        event.payload.receiptId === event.payload.jobId;
    case 'wait.timeout':
      return event.payload.waitId === wait.waitId && event.payload.checkpointRevision === wait.checkpointRevision &&
        event.acceptedAt >= wait.deadlineAt;
    default:
      return false;
  }
}

export function altersGrant(event: InboxEvent, cp: CheckpointV1) {
  if (event.kind !== 'approval.changed' || event.payload.originSeq !== cp.originSeq) return false;
  const { decision, approvalId, grantRevision } = event.payload;
  return (decision === 'revoke' || decision === 'expire') &&
    cp.action?.approvalId === approvalId && cp.action.grantRevision === grantRevision;
}
