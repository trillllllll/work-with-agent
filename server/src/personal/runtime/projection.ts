import type { PersonalRuntimeTask, Prisma } from '@prisma/client';
import type { CheckpointV1, PersonalActivity, PersonalSourceRef } from './contracts.js';
import { runtimeConflict } from './authority.js';
import { inputDigest, stableKey } from './encoding.js';
import { persistedCheckpoint } from './inbox.js';

const waiting = {
  device_choice: 'choosing', approval: 'awaiting_approval', device_online: 'waiting_device',
  receipt: 'waiting_receipt', reconciliation: 'reconciling',
} as const;

export function activity(task: PersonalRuntimeTask): PersonalActivity {
  const wait = persistedCheckpoint(task)?.wait;
  let state: PersonalActivity['state'];
  if (task.state === 'ready') state = 'queued';
  else if (task.state === 'waiting') state = wait ? waiting[wait.kind] : 'failed';
  else if (task.state === 'running' || task.state === 'reconciling' || task.state === 'completed' || task.state === 'cancelled') state = task.state;
  else state = 'failed';
  return {
    state, revision: task.activityRevision, reasonCode: task.reasonCode ?? undefined,
    waitId: wait?.waitId, expiresAt: wait?.deadlineAt,
  };
}

function legacyStatus(state: PersonalActivity['state']) {
  if (state === 'queued') return 'running';
  if (state === 'waiting_device' || state === 'waiting_receipt' || state === 'reconciling') return 'pending';
  return state === 'cancelled' ? 'revoked' : state;
}

export async function ensureOrigin(tx: Prisma.TransactionClient, cp: CheckpointV1, question: string, now: string, kind: 'device' | 'schedule' = 'schedule') {
  if (cp.originSeq !== null) return cp.originSeq;
  if (cp.goalRef.kind !== 'schedule') throw runtimeConflict();
  const row = await tx.personalTurn.create({
    data: {
      timelineId: cp.scope.timelineId, requestKey: stableKey(['schedule', cp.taskId]), inputHash: inputDigest(cp.goalRef),
      runtimeTaskId: cp.taskId, kind, question, topic: '', status: 'running', createdAt: now, updatedAt: now,
    },
  });
  return row.seq;
}

export async function projectTurn(
  tx: Prisma.TransactionClient, task: PersonalRuntimeTask, now: string,
  reply?: { text: string; sourceRefs: PersonalSourceRef[] },
) {
  if (task.originSeq === null) return;
  const status = legacyStatus(activity(task).state);
  const updated = await tx.personalTurn.updateMany({
    where: { timelineId: task.timelineId, seq: task.originSeq, runtimeTaskId: task.id },
    data: {
      status, updatedAt: now,
      ...(reply ? { answer: reply.text, sourcesJson: JSON.stringify(reply.sourceRefs), error: '' } : {}),
    },
  });
  if (updated.count !== 1) throw runtimeConflict();
}

export async function clearReadProjection(tx: Prisma.TransactionClient, cp: Pick<CheckpointV1, 'scope' | 'originSeq'>, now: string) {
  if (cp.originSeq === null) return;
  const { timelineId } = cp.scope;
  const dependent = await tx.$queryRaw<{ seq: number }[]>`
    SELECT seq FROM PersonalTurn
    WHERE timelineId = ${timelineId} AND (seq = ${cp.originSeq} OR EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(PersonalTurn.sourcesJson) THEN PersonalTurn.sourcesJson ELSE '[]' END) AS source
      WHERE CASE WHEN source.type = 'object' THEN json_extract(source.value, '$.kind') END = 'personal_read'
        AND CASE WHEN source.type = 'object' THEN json_extract(source.value, '$.id') END = ${String(cp.originSeq)}
    ))
  `;
  // Bind batches to SQLite's query parameter budget. All rows are committed
  // alongside the grant change before any reader can see the new version.
  for (let offset = 0; offset < dependent.length; offset += 200) {
    const seqs = dependent.slice(offset, offset + 200).map(row => row.seq);
    await tx.personalTurn.updateMany({
      where: { timelineId, seq: { in: seqs } }, data: { answer: '', sourcesJson: '[]', updatedAt: now },
    });
    await tx.personalRuntimeTask.updateMany({
      where: { ...cp.scope, originSeq: { in: seqs } }, data: { activityRevision: { increment: 1 } },
    });
  }
}
