import { randomUUID } from 'node:crypto';
import type { PersonalSchedule, Prisma } from '@prisma/client';
import { z } from 'zod';
import { parseRecurrenceRule, recurrenceRuleText } from '../../domain/recurrence.js';
import { runtimeConflict, runtimeMissing } from './authority.js';
import { dueOccurrences, scheduleWallTime } from './calendar.js';
import type { CheckpointV1, ScheduleInput, ScheduleIntent, ScheduleView, Scope } from './contracts.js';
import { instant, inputDigest } from './encoding.js';
import { createTask, initialCheckpoint, insertEvent } from './inbox.js';

const content = z.string().trim().min(1).max(2000);
const intentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('remind'), text: content }).strict(),
  z.object({ kind: z.literal('check'), question: content }).strict(),
]);
const scheduleSchema = z.object({
  requestKey: z.string().min(1).max(128),
  firstAt: z.string().datetime().transform(value => new Date(value).toISOString()).pipe(instant),
  timeZone: z.string().min(1).max(128).refine(value => {
    if (/^[+-]/.test(value)) return false;
    try { scheduleWallTime(value, '2000-01-01T00:00:00.000Z'); return true; }
    catch { return false; }
  }),
  repeat: z.object({ unit: z.enum(['day', 'week', 'month']), step: z.number().int().min(1).max(365) }).strict().nullable(),
  intent: intentSchema,
}).strict();

export function scheduleView(row: PersonalSchedule): ScheduleView {
  return {
    id: row.id, revision: row.revision, firstAt: row.firstAt, timeZone: row.timeZone,
    repeat: parseRecurrenceRule(row.repeatJson), intent: intentSchema.parse(JSON.parse(row.intentJson)),
    status: z.enum(['active', 'completed', 'cancelled']).parse(row.status),
    nextDueAt: row.nextDueAt, lastDueAt: row.lastDueAt,
  };
}

export async function createSchedule(tx: Prisma.TransactionClient, scope: Scope, input: ScheduleInput, now: string) {
  const normalized = scheduleSchema.parse(input);
  const { requestKey, firstAt, timeZone, repeat, intent } = normalized;
  const [nextDate, wallTime] = scheduleWallTime(timeZone, firstAt);
  const inputHash = inputDigest(normalized);
  const previous = await tx.personalSchedule.findUnique({
    where: { ownerId_workspaceId_timelineId_requestKey: { ...scope, requestKey } },
  });
  if (previous) {
    if (previous.inputHash !== inputHash) throw runtimeConflict('IDEMPOTENCY_CONFLICT');
    return scheduleView(previous);
  }
  return scheduleView(await tx.personalSchedule.create({
    data: {
      ...scope, id: randomUUID(), requestKey, inputHash, firstAt, timeZone, wallTime, nextDate,
      repeatJson: recurrenceRuleText(repeat), intentJson: JSON.stringify(intent),
      status: 'active', nextDueAt: firstAt, createdAt: now,
    },
  }));
}

export async function cancelSchedule(tx: Prisma.TransactionClient, scope: Scope, id: string, expectedRevision: number) {
  const row = await tx.personalSchedule.findFirst({ where: { ...scope, id } });
  if (!row) throw runtimeMissing();
  if (row.revision !== expectedRevision || row.status === 'cancelled') throw runtimeConflict();
  return scheduleView(await tx.personalSchedule.update({
    where: { id }, data: { revision: { increment: 1 }, status: 'cancelled', nextDate: null, nextDueAt: null },
  }));
}

export async function tickSchedules(tx: Prisma.TransactionClient, scope: Scope, now: string) {
  const due = await tx.personalSchedule.findMany({
    where: { ...scope, status: 'active', nextDueAt: { lte: now } },
    orderBy: [{ nextDueAt: 'asc' }, { id: 'asc' }], take: 32,
  });
  for (const row of due) {
    const repeat = parseRecurrenceRule(row.repeatJson);
    const next = repeat
      ? dueOccurrences({ ...row, nextDate: row.nextDate!, nextDueAt: row.nextDueAt!, repeat }, now)
      : { dueAt: row.nextDueAt!, nextDate: null, nextDueAt: null };
    const taskId = randomUUID();
    const payload = { scheduleId: row.id, scheduleRevision: row.revision, dueAt: next.dueAt };
    const event = await insertEvent(tx, scope, {
      kind: 'schedule.due', producer: 'scheduler', producerId: row.id, payload,
    }, taskId, now);
    await createTask(tx, event, initialCheckpoint(scope, taskId, event.id, { kind: 'schedule', ...payload }, 'respond'), 'schedule', '{}');
    await tx.personalSchedule.update({
      where: { id: row.id },
      data: { status: repeat ? 'active' : 'completed', lastDueAt: next.dueAt, nextDate: next.nextDate, nextDueAt: next.nextDueAt },
    });
  }
  return due.length;
}

export async function currentScheduleIntent(tx: Prisma.TransactionClient, cp: CheckpointV1): Promise<ScheduleIntent | undefined> {
  const goal = cp.goalRef;
  if (goal.kind === 'turn') return;
  const row = await tx.personalSchedule.findFirst({
    where: { ...cp.scope, id: goal.scheduleId, revision: goal.scheduleRevision, status: { in: ['active', 'completed'] } },
  });
  return row ? intentSchema.parse(JSON.parse(row.intentJson)) : undefined;
}
