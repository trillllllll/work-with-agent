import { randomUUID } from 'node:crypto';
import type { PersonalInbox, PersonalRuntimeTask, Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../../domain/task.js';
import { selectionSchema } from '../../node-agent/personal-read.js';
import { applyFact, factInput } from '../facts.js';
import type { BranchTarget } from '../chat-intent.js';
import { indexText } from '../store.js';
import { sourcesStillCurrent } from '../sources.js';
import {
  activeTaskStates, assertCoordinator, assertRuntimeWrite, assertScope, runtimeConflict, runtimeMissing,
  type ExecutionRole,
} from './authority.js';
import type {
  ActionRef, AdvanceOutcome, CheckpointV1, ClaimedWork, InboxEvent, PersonalInput, PersonalReadJobPayload, PersonalSourceRef,
  ScheduleInput, Scope, TaskState,
} from './contracts.js';
import { checkpointSchema, decodeEvent, dispatchKey, eventKey, inputDigest, instant, sameScope, stableKey } from './encoding.js';
import {
  altersGrant, createTask, existingEvent, initialCheckpoint, insertEvent, matchesWait,
  persistedCheckpoint, type EventInput,
} from './inbox.js';
import { activity, clearReadProjection, ensureOrigin, projectTurn } from './projection.js';
import { cancelSchedule, createSchedule, currentScheduleIntent, scheduleView, tickSchedules } from './schedules.js';

type Tx = Prisma.TransactionClient;
type Followup = Exclude<EventInput, { kind: 'chat.accepted' | 'schedule.due' | 'wait.timeout' }>;
type DeviceEvent = Extract<InboxEvent, { kind: 'approval.changed' | 'device.receipt' | 'device.reconnected' }>;
export type RuntimePorts = {
  role: ExecutionRole;
  clock?: { now(): string };
  leaseMs?: number;
  onTick?(tx: Tx, scope: Scope, now: string): Promise<void>;
  maxAttempts?: number;
  validateDeviceEvent?(tx: Tx, event: DeviceEvent, checkpoint: CheckpointV1, now: string): Promise<boolean>;
  applyOutcome?(tx: Tx, work: ClaimedWork, next: CheckpointV1, outcome: AdvanceOutcome, now: string): Promise<void>;
  connectionEpoch?(tx: Tx, scope: Scope, nodeId: string, now: string): Promise<number | undefined>;
  validateSources?(tx: Tx, work: ClaimedWork, checkpoint: CheckpointV1, refs: PersonalSourceRef[], now: string): Promise<boolean>;
};

const positive = z.number().int().positive();
const operationId = z.string().min(1).max(128);
const inputBase = { requestKey: operationId, question: z.string().trim().min(1).max(8000) };
const inputSchema = z.discriminatedUnion('kind', [
  z.object({ ...inputBase, kind: z.literal('chat'), quoteSeq: positive.optional() }).strict(),
  z.object({ ...inputBase, kind: z.literal('device_intent'), project: z.string().min(1).max(96), device: z.string().min(1).max(96).nullish(), selection: selectionSchema }).strict(),
  z.object({ ...inputBase, kind: z.literal('fact'), fact: factInput }).strict(),
  z.object({
    ...inputBase, kind: z.literal('read'), nodeId: operationId, locationId: operationId,
    projectPath: z.string().min(1).max(4096), selection: selectionSchema,
  }).strict(),
]);
const after = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
const code = z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/);
const releaseLease = { leaseUntil: null, leaseEventId: null };
const deferMs = 250;
const terminal = (state: string) => !activeTaskStates.includes(state);

function requeueState(cp: CheckpointV1): 'ready' | 'waiting' | 'reconciling' {
  if (!cp.wait) return 'ready';
  return cp.wait.kind === 'reconciliation' ? 'reconciling' : 'waiting';
}

export class PersonalRuntime {
  private readonly now: () => string;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;

  constructor(private readonly db: PrismaClient, private readonly ports: RuntimePorts) {
    const clock = ports.clock;
    this.now = clock ? () => instant.parse(clock.now()) : () => new Date().toISOString();
    this.leaseMs = positive.parse(ports.leaseMs ?? 30_000);
    this.maxAttempts = positive.parse(ports.maxAttempts ?? 3);
  }

  write<T>(scope: Scope, operation: (tx: Tx) => Promise<T>) {
    return this.db.$transaction(async tx => {
      await assertRuntimeWrite(tx, scope, this.ports.role);
      const result = await operation(tx);
      assertCoordinator(this.ports.role);
      return result;
    });
  }

  acceptInput(scope: Scope, raw: PersonalInput) {
    const { requestKey, question, ...accepted } = inputSchema.parse(raw);
    // Older senders classified a device qualifier as part of the project name.
    // Preserve their accepted digest while interpreting a new qualified request in chat.
    const qualified = accepted.kind === 'device_intent' && accepted.selection.kind === 'branch'
      && /(?:\s上\s*|上的|(?:Mac|电脑)\s*上|\s+on\s+)/iu.test(accepted.project);
    const details = qualified ? { kind: 'chat' as const, quoteSeq: undefined } : accepted;
    const quoteSeq = details.kind === 'chat' ? details.quoteSeq : undefined;
    if (requestKey.startsWith('[')) throw new DomainError('INVALID_INPUT', '请求标识无效', 400);
    const hash = inputDigest({ question, ...accepted });
    return this.write(scope, async tx => {
      const prior = await existingEvent(tx, scope, stableKey(['chat', requestKey]), hash);
      if (prior) {
        const turn = await tx.personalTurn.findUniqueOrThrow({ where: { timelineId_requestKey: { timelineId: scope.timelineId, requestKey } } });
        return { turn, eventId: prior.id, taskId: prior.taskId!, replay: true };
      }
      if (quoteSeq !== undefined && !await tx.personalTurn.findFirst({ where: { timelineId: scope.timelineId, seq: quoteSeq } })) {
        throw runtimeMissing();
      }
      if (await tx.personalTurn.findUnique({ where: { timelineId_requestKey: { timelineId: scope.timelineId, requestKey } } })) {
        throw runtimeConflict('IDEMPOTENCY_CONFLICT');
      }
      const now = this.now();
      const taskId = randomUUID();
      const turn = await tx.personalTurn.create({
        data: {
          timelineId: scope.timelineId, runtimeTaskId: taskId, requestKey, inputHash: hash, question, topic: '',
          kind: details.kind === 'fact' ? 'memory' : details.kind === 'chat' ? 'chat' : 'device', status: 'queued', createdAt: now, updatedAt: now,
        },
      });
      if (details.kind !== 'fact') await indexText(tx, turn, question);
      const event = await insertEvent(tx, scope, {
        kind: 'chat.accepted', payload: { originSeq: turn.seq, requestKey, quoteSeq }, producer: 'owner', producerId: scope.ownerId,
      }, taskId, now, hash);
      const stage = turn.kind === 'device' ? 'discover' : 'respond';
      await createTask(tx, event, initialCheckpoint(scope, taskId, event.id, { kind: 'turn', seq: turn.seq }, stage),
        details.kind, JSON.stringify(details.kind === 'chat' && quoteSeq === undefined ? { ...details, interpretChat: true } : details));
      return { turn, eventId: event.id, taskId, replay: false };
    });
  }

  // Adapters authenticate producer identity before entry. The callback commits
  // a choice, versioned grant change, or receipt alongside its inbox row.
  acceptEvent(
    scope: Scope, event: Followup,
    commit: (tx: Tx, checkpoint: CheckpointV1, now: string) => Promise<void>,
    businessInputHash?: string,
  ) {
    return this.write(scope, tx => this.acceptEventInTransaction(tx, scope, event, commit, businessInputHash));
  }

  async acceptEventInTransaction(
    tx: Tx, scope: Scope, event: Followup,
    commit: (tx: Tx, checkpoint: CheckpointV1, now: string) => Promise<void>,
    businessInputHash?: string,
  ) {
    const now = this.now();
    const task = await tx.personalRuntimeTask.findFirst({ where: { ...scope, id: event.payload.taskId } });
    const cp = task && persistedCheckpoint(task);
    if (!cp || ('originSeq' in event.payload && event.payload.originSeq !== cp.originSeq)) throw runtimeMissing();
    if (event.kind === 'device.receipt' && !businessInputHash) throw runtimeConflict('PERSONAL_RECEIPT_HASH_REQUIRED');
    const hash = inputDigest([event.payload, event.producer, event.producerId, businessInputHash ?? null]);
    const prior = await existingEvent(tx, scope, eventKey(event), hash);
    if (prior) {
      if (prior.taskId !== task.id) throw runtimeConflict('IDEMPOTENCY_CONFLICT');
      return { eventId: prior.id, replay: true };
    }
    const stored = await insertEvent(tx, scope, event, task.id, now, hash);
    const decoded = decodeEvent(stored)!;
    const lateReceipt = event.kind === 'device.receipt' && task.reasonCode === 'RECONCILIATION_CLOSED' &&
      cp.action?.jobId === event.payload.jobId && cp.action.dispatchKey === event.payload.dispatchKey;
    if (!matchesWait(decoded, cp) && !altersGrant(decoded, cp) && !lateReceipt) throw runtimeConflict();
    if (event.kind === 'device.choice' && cp.wait && now >= cp.wait.deadlineAt) throw runtimeConflict();
    await commit(tx, cp, now);
    if (event.kind === 'approval.changed' && event.payload.decision === 'revoke') await clearReadProjection(tx, cp, now);
    return { eventId: stored.id, replay: false };
  }

  closeReconciliation(scope: Scope, seq: number, expectedRevision: number) {
    return this.write(scope, async tx => {
      const task = await tx.personalRuntimeTask.findFirst({ where: { ...scope, originSeq: seq } });
      const cp = task && persistedCheckpoint(task);
      if (!task || !cp) throw runtimeMissing();
      if (task.state === 'cancelled' && task.reasonCode === 'RECONCILIATION_CLOSED' && task.activityRevision === expectedRevision + 1) return;
      if (task.state !== 'reconciling' || cp.wait?.kind !== 'reconciliation' || task.activityRevision !== expectedRevision || task.leaseEventId) {
        throw runtimeConflict();
      }
      const now = this.now();
      const revision = cp.revision + 1;
      const updated = await tx.personalRuntimeTask.update({ where: { id: task.id }, data: {
        state: 'cancelled', reasonCode: 'RECONCILIATION_CLOSED', revision, activityRevision: { increment: 1 },
        waitId: null, waitDeadlineAt: null, timeoutEventRevision: null,
        checkpointJson: JSON.stringify({ ...cp, revision, wait: null }),
      } });
      if (cp.action?.jobId) await tx.nodeJob.updateMany({ where: { id: cp.action.jobId, kind: 'personal_read' }, data: { resultJson: null } });
      await projectTurn(tx, updated, now);
    });
  }

  createSchedule(scope: Scope, input: ScheduleInput) {
    return this.write(scope, tx => createSchedule(tx, scope, input, this.now()));
  }

  cancelSchedule(scope: Scope, id: string, revision: number) {
    return this.write(scope, async tx => {
      const schedule = await cancelSchedule(tx, scope, id, revision);
      const now = this.now();
      const tasks = await tx.personalRuntimeTask.findMany({
        where: { ...scope, scheduleId: id, state: { in: activeTaskStates }, leaseEventId: null },
      });
      for (const task of tasks) {
        const cp = persistedCheckpoint(task);
        // A queued/admitted action may require cancellation or reconciliation
        // through the node adapter. Its original dispatch binding is retained.
        if (cp && !cp.action?.jobId) await this.finishCancelledSchedule(tx, task, cp, now);
      }
      return schedule;
    });
  }

  async listSchedules(scope: Scope) {
    await assertScope(this.db, scope);
    const rows = await this.db.personalSchedule.findMany({ where: scope, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    return rows.map(scheduleView);
  }

  async activitiesFor(scope: Scope, seqs: number[], read: Tx = this.db) {
    await assertScope(read, scope);
    const tasks = await read.personalRuntimeTask.findMany({ where: { ...scope, originSeq: { in: seqs } } });
    return new Map(tasks.map(task => [task.originSeq!, { taskId: task.id, activity: activity(task) }]));
  }

  async activityFor(scope: Scope, originSeq: number, read: Tx = this.db) {
    return (await this.activitiesFor(scope, [originSeq], read)).get(originSeq);
  }

  async activeTurns(scope: Scope, before?: number, read: Tx = this.db) {
    await assertScope(read, scope);
    const rows = await read.personalRuntimeTask.findMany({
      where: { ...scope, state: { in: activeTaskStates }, originSeq: { not: null, lt: before } },
      orderBy: { originSeq: 'desc' }, take: 41, select: { originSeq: true },
    });
    const activeSeqs = rows.slice(0, 40).map(row => row.originSeq!);
    return { activeSeqs, activeBefore: rows.length > 40 ? activeSeqs.at(-1) : undefined };
  }

  tick(scope: Scope) {
    return this.write(scope, async tx => {
      const now = this.now();
      await this.ports.onTick?.(tx, scope, now);
      const due = await tickSchedules(tx, scope, now);
      const waits = await tx.personalRuntimeTask.findMany({
        where: { ...scope, state: { in: activeTaskStates }, waitDeadlineAt: { lte: now }, timeoutEventRevision: null },
        orderBy: [{ waitDeadlineAt: 'asc' }, { id: 'asc' }], take: 32,
      });
      let timeouts = 0;
      for (const task of waits) {
        const wait = persistedCheckpoint(task)?.wait;
        if (!wait) {
          await tx.personalRuntimeTask.update({ where: { id: task.id }, data: { waitDeadlineAt: null } });
          continue;
        }
        const payload = { taskId: task.id, waitId: wait.waitId, checkpointRevision: wait.checkpointRevision };
        const event = { kind: 'wait.timeout', payload, producer: 'runtime', producerId: task.id } as const;
        if (!await existingEvent(tx, scope, eventKey(event), inputDigest(payload))) {
          await insertEvent(tx, scope, event, task.id, now);
          timeouts++;
        }
        await tx.personalRuntimeTask.update({ where: { id: task.id }, data: { timeoutEventRevision: wait.checkpointRevision } });
      }
      return { due, timeouts };
    });
  }

  claimNext(scope: Scope, requestedAt?: string): Promise<ClaimedWork | null> {
    return this.write(scope, async tx => {
      const now = requestedAt ? instant.parse(requestedAt) : this.now();
      const entries = await tx.$queryRaw<PersonalInbox[]>`
        SELECT inbox.* FROM PersonalInbox AS inbox
        WHERE inbox.ownerId = ${scope.ownerId} AND inbox.workspaceId = ${scope.workspaceId}
          AND inbox.timelineId = ${scope.timelineId} AND inbox.availableAt <= ${now}
          AND (inbox.status = 'pending' OR (inbox.status = 'leased' AND inbox.leaseUntil <= ${now}))
          AND NOT EXISTS (
            SELECT 1 FROM PersonalRuntimeTask AS current JOIN PersonalRuntimeTask AS earlier
              ON earlier.ownerId = current.ownerId AND earlier.workspaceId = current.workspaceId
              AND earlier.timelineId = current.timelineId AND earlier.originSeq < current.originSeq
            WHERE current.rootEventId = inbox.id AND current.inputKind = 'chat'
              AND earlier.inputKind = 'chat' AND earlier.state IN ('ready','running')
          )
        ORDER BY inbox.availableAt, inbox.acceptedAt, inbox.id
        LIMIT 32
      `;
      for (const row of entries) {
        const work = await this.tryClaim(tx, scope, row, now);
        if (work) return work;
      }
      return null;
    });
  }

  private async tryClaim(tx: Tx, scope: Scope, row: PersonalInbox, now: string): Promise<ClaimedWork | null> {
    const task = row.taskId ? await tx.personalRuntimeTask.findFirst({ where: { ...scope, id: row.taskId } }) : null;
    const event = decodeEvent(row);
    const cp = task && persistedCheckpoint(task);
    const sameLease = task?.leaseEventId === row.id;
    if (task?.leaseEventId && (!sameLease || (task.leaseUntil && task.leaseUntil > now))) {
      await tx.personalInbox.update({ where: { id: row.id }, data: { availableAt: after(now, deferMs) } });
      return null;
    }
    if (sameLease) {
      await tx.personalRuntimeRun.updateMany({
        where: { taskId: task.id, leaseEpoch: task.leaseEpoch, status: 'leased' },
        data: { status: 'abandoned', finishedAt: now, errorCode: 'LEASE_EXPIRED' },
      });
    }
    if (!event || !cp || !task) {
      await this.closeEvent(tx, row.id, 'dead', !event ? 'EVENT_FORMAT_INVALID' : 'CHECKPOINT_INVALID');
      if (task && (sameLease || task.rootEventId === row.id)) await this.failTask(tx, task, cp, now, 'CHECKPOINT_INVALID');
      return null;
    }
    const isRoot = event.id === cp.rootEventId;
    const isGrantChange = altersGrant(event, cp);
    const terminalTask = terminal(task.state);
    const revokeTerminal = terminalTask && event.kind === 'approval.changed' && event.payload.decision === 'revoke' && isGrantChange;
    const canContinueRoot = isRoot && (task.state === 'ready' || sameLease);
    if (!canContinueRoot && !revokeTerminal && (terminalTask || (!matchesWait(event, cp) && !isGrantChange))) {
      await this.closeEvent(tx, row.id, 'consumed');
      if (sameLease) await this.restoreTask(tx, task, cp);
      return null;
    }
    if (cp.goalRef.kind === 'schedule' && !await currentScheduleIntent(tx, cp) && !cp.action?.jobId) {
      await this.finishCancelledSchedule(tx, task, cp, now);
      return null;
    }
    if (event.kind === 'approval.changed' || event.kind === 'device.reconnected' || event.kind === 'device.receipt') {
      if (!this.ports.validateDeviceEvent) {
        throw runtimeConflict('PERSONAL_DEVICE_PORT_UNAVAILABLE');
      }
      if (!await this.ports.validateDeviceEvent(tx, event, cp, now)) {
        await this.closeEvent(tx, row.id, 'consumed');
        if (sameLease) await this.restoreTask(tx, task, cp);
        return null;
      }
    }
    if (row.attempts >= this.maxAttempts) {
      await this.closeEvent(tx, row.id, 'dead', 'RETRIES_EXHAUSTED');
      if (!terminalTask) await this.failTask(tx, task, cp, now, 'RETRIES_EXHAUSTED');
      else if (sameLease) await this.restoreTask(tx, task, cp);
      return null;
    }

    const run = {
      runId: randomUUID(), taskId: task.id, eventId: event.id, attempt: row.attempts + 1,
      leaseEpoch: task.leaseEpoch + 1, leaseUntil: after(now, this.leaseMs), startedAt: now,
    };
    const { runId, ...record } = run;
    await tx.personalRuntimeRun.create({ data: { ...record, id: runId, status: 'leased' } });
    await tx.personalInbox.update({ where: { id: row.id }, data: { status: 'leased', attempts: run.attempt, leaseUntil: run.leaseUntil } });
    await tx.personalRuntimeTask.update({
      where: { id: task.id }, data: {
        state: terminalTask ? task.state : 'running', activityRevision: { increment: 1 },
        leaseEpoch: run.leaseEpoch, leaseUntil: run.leaseUntil, leaseEventId: row.id,
      },
    });
    return { event, checkpoint: cp, run };
  }

  private closeEvent(tx: Tx, id: string, status: 'consumed' | 'dead', errorCode?: string) {
    return tx.personalInbox.update({ where: { id }, data: { status, errorCode: errorCode ?? null, leaseUntil: null } });
  }

  private restoreTask(tx: Tx, task: PersonalRuntimeTask, cp: CheckpointV1) {
    return tx.personalRuntimeTask.update({
      where: { id: task.id }, data: {
        ...releaseLease, state: terminal(task.state) ? task.state : requeueState(cp), activityRevision: { increment: 1 },
      },
    });
  }

  private async failTask(tx: Tx, task: PersonalRuntimeTask, cp: CheckpointV1 | null | undefined, now: string, reasonCode: string) {
    const revision = task.revision + 1;
    const wait = cp?.action?.jobId ? {
      kind: 'reconciliation' as const, match: { dispatchKey: cp.action.dispatchKey }, waitId: randomUUID(),
      deadlineAt: after(now, 86_400_000), checkpointRevision: revision,
    } : null;
    const updated = await tx.personalRuntimeTask.update({
      where: { id: task.id }, data: {
        ...releaseLease, state: wait ? 'reconciling' : 'failed', reasonCode, revision,
        activityRevision: { increment: 1 }, waitId: wait?.waitId ?? null, waitDeadlineAt: wait?.deadlineAt ?? null, timeoutEventRevision: null,
        checkpointJson: cp ? JSON.stringify({ ...cp, revision, wait }) : task.checkpointJson,
      },
    });
    await projectTurn(tx, updated, now);
  }

  private async finishCancelledSchedule(tx: Tx, task: PersonalRuntimeTask, cp: CheckpointV1, now: string) {
    const revision = cp.revision + 1;
    const updated = await tx.personalRuntimeTask.update({
      where: { id: task.id }, data: {
        ...releaseLease, state: 'cancelled', reasonCode: 'SCHEDULE_CANCELLED', revision,
        activityRevision: { increment: 1 }, waitId: null, waitDeadlineAt: null, timeoutEventRevision: null,
        checkpointJson: JSON.stringify({ ...cp, stage: 'settle', revision, wait: null }),
      },
    });
    await projectTurn(tx, updated, now);
    await tx.personalInbox.updateMany({
      where: { taskId: task.id, status: { in: ['pending', 'leased'] } },
      data: { status: 'consumed', leaseUntil: null, errorCode: null },
    });
  }

  private async currentWork(tx: Tx, scope: Scope, taskId: string, expectedRevision: number, leaseEpoch: number, now: string) {
    const task = await tx.personalRuntimeTask.findFirst({
      where: { ...scope, id: taskId, revision: expectedRevision, leaseEpoch, leaseUntil: { gt: now } },
    });
    if (!task?.leaseEventId) throw runtimeConflict('PERSONAL_LEASE_LOST');
    const run = await tx.personalRuntimeRun.findFirst({
      where: { taskId, leaseEpoch, status: 'leased', leaseUntil: { gt: now }, eventId: task.leaseEventId },
    });
    const row = await tx.personalInbox.findFirst({ where: { id: task.leaseEventId, taskId, status: 'leased', leaseUntil: { gt: now } } });
    const event = row && decodeEvent(row);
    const cp = persistedCheckpoint(task);
    if (!run || !event || !cp || !sameScope(event.scope, scope)) throw runtimeConflict('PERSONAL_LEASE_LOST');
    const work = {
      event, checkpoint: cp, run: {
        runId: run.id, taskId, eventId: run.eventId, attempt: run.attempt,
        leaseEpoch: run.leaseEpoch, leaseUntil: run.leaseUntil, startedAt: run.startedAt,
      },
    };
    return { task, work };
  }

  // Check again immediately before model I/O. Admission adapters must instead
  // call assertRuntimeWrite and currentScheduleIntent inside their write tx.
  inspectWork(scope: Scope, taskId: string, expectedRevision: number, leaseEpoch: number) {
    return this.write(scope, async tx => {
      const { task, work } = await this.currentWork(tx, scope, taskId, expectedRevision, leaseEpoch, this.now());
      const goal = work.checkpoint.goalRef;
      if (goal.kind === 'schedule') {
        const intent = await currentScheduleIntent(tx, work.checkpoint);
        if (!intent && !work.checkpoint.action?.jobId) throw runtimeConflict('PERSONAL_SCHEDULE_CANCELLED');
        return { work, intent } as const;
      }
      const turn = await tx.personalTurn.findFirstOrThrow({ where: { timelineId: scope.timelineId, seq: goal.seq } });
      const { interpretChat, ...details } = JSON.parse(task.inputJson);
      const input = inputSchema.parse({ ...details, requestKey: turn.requestKey, question: turn.question });
      return { work, turn, input, interpretChat: interpretChat === true && input.kind === 'chat' && !input.quoteSeq &&
        work.event.id === work.checkpoint.rootEventId && work.run.attempt === 1 } as const;
    });
  }

  // Pin the decision before discovery. A recovered lease reads this same device input.
  // The accepted inbox hash stays bound to the original HTTP request.
  promoteBranch(claim: ClaimedWork, target: BranchTarget, sourceRefs: PersonalSourceRef[]) {
    const { scope, taskId, revision, originSeq } = claim.checkpoint;
    return this.write(scope, async tx => {
      const { task, work } = await this.currentWork(tx, scope, taskId, revision, claim.run.leaseEpoch, this.now());
      const cp = work.checkpoint;
      if (task.inputKind !== 'chat' || JSON.parse(task.inputJson).interpretChat !== true || work.run.attempt !== 1 ||
        work.event.kind !== 'chat.accepted' || work.event.id !== claim.event.id || work.event.id !== cp.rootEventId ||
        work.event.payload.quoteSeq || cp.stage !== 'respond' || cp.action || cp.wait || originSeq !== cp.originSeq ||
        originSeq !== work.event.payload.originSeq || cp.goalRef.kind !== 'turn' || cp.goalRef.seq !== originSeq) throw runtimeConflict();
      if (this.ports.validateSources && !await this.ports.validateSources(tx, work, cp, sourceRefs, this.now())) {
        throw runtimeConflict('PERSONAL_SOURCE_CHANGED');
      }
      const details = { kind: 'device_intent' as const, project: target.project,
        device: target.device, selection: { kind: 'branch' as const } };
      const checkpoint = { ...cp, stage: 'discover' as const };
      const changed = await tx.personalTurn.updateMany({ where: { timelineId: scope.timelineId, seq: originSeq,
        requestKey: work.event.payload.requestKey, runtimeTaskId: taskId, kind: 'chat' }, data: { kind: 'device' } });
      if (changed.count !== 1) throw runtimeConflict();
      await tx.personalRuntimeTask.update({ where: { id: taskId }, data: { inputKind: details.kind,
        inputJson: JSON.stringify(details), checkpointJson: JSON.stringify(checkpoint), activityRevision: { increment: 1 } } });
      this.assertLeaseClock(work);
      return { ...work, checkpoint };
    });
  }

  // Node adapters authenticate the paired node and verify its lease, grant,
  // and current directory in admit(). Only admit() can persist first admission.
  admitAction<T>(
    scope: Scope, taskId: string, jobId: string, binding: PersonalReadJobPayload,
    admit: (tx: Tx, checkpoint: CheckpointV1, now: string) => Promise<T>,
  ) {
    return this.write(scope, async tx => {
      const now = this.now();
      const task = await tx.personalRuntimeTask.findFirst({ where: { ...scope, id: taskId } });
      const cp = task && persistedCheckpoint(task);
      if (!task || !cp) throw runtimeMissing();
      if (terminal(task.state) || binding.version !== 2 || cp.action?.jobId !== jobId ||
        cp.action.approvalId !== binding.approvalId || cp.action.grantRevision !== binding.grantRevision ||
        cp.action.dispatchKey !== binding.dispatchKey) throw runtimeConflict();
      if (cp.goalRef.kind === 'schedule' && !await currentScheduleIntent(tx, cp)) {
        throw runtimeConflict('PERSONAL_SCHEDULE_CANCELLED');
      }
      return admit(tx, cp, now);
    });
  }

  // Scheduled approvals need an origin before constructing the grant. The
  // allocation itself is fenced and idempotent across restarts of this task.
  materializeOrigin(scope: Scope, taskId: string, expectedRevision: number, leaseEpoch: number) {
    return this.write(scope, async tx => {
      const now = this.now();
      const { work } = await this.currentWork(tx, scope, taskId, expectedRevision, leaseEpoch, now);
      if (work.checkpoint.originSeq !== null) return work.checkpoint;
      const intent = await currentScheduleIntent(tx, work.checkpoint);
      if (!intent) throw runtimeConflict('PERSONAL_SCHEDULE_CANCELLED');
      const originSeq = await ensureOrigin(tx, work.checkpoint, intent.kind === 'check' ? intent.question : intent.text, now, 'device');
      const checkpoint = { ...work.checkpoint, originSeq };
      await tx.personalRuntimeTask.update({
        where: { id: taskId }, data: { originSeq, checkpointJson: JSON.stringify(checkpoint) },
      });
      this.assertLeaseClock(work);
      return checkpoint;
    });
  }

  advance(scope: Scope, taskId: string, expectedRevision: number, leaseEpoch: number, proposal: AdvanceOutcome) {
    return this.write(scope, async tx => {
      const now = this.now();
      const { task, work } = await this.currentWork(tx, scope, taskId, expectedRevision, leaseEpoch, now);
      const cp = work.checkpoint;
      const intent = await currentScheduleIntent(tx, cp);
      const scheduleCancelled = cp.goalRef.kind === 'schedule' && !intent;
      const outcome: AdvanceOutcome = scheduleCancelled && !cp.action?.jobId
        ? { state: 'cancelled', nextStage: 'settle', reasonCode: 'SCHEDULE_CANCELLED' }
        : proposal;
      const terminalTask = terminal(task.state);
      const revoking = work.event.kind === 'approval.changed' && work.event.payload.decision === 'revoke' && altersGrant(work.event, cp);
      if (terminalTask && (!revoking || outcome.state !== task.state || outcome.output || outcome.wait || outcome.action)) throw runtimeConflict();
      if (scheduleCancelled && cp.action?.jobId && (outcome.output || outcome.action)) throw runtimeConflict('PERSONAL_SCHEDULE_CANCELLED');

      const output = outcome.output;
      if (revoking && output) throw runtimeConflict('PERSONAL_OUTPUT_INVALID');
      if (output?.kind === 'reply' && task.inputKind === 'device_intent') throw runtimeConflict();
      let reply = output?.kind === 'reply' || output?.kind === 'notify' ? output : undefined;
      if (task.inputKind === 'fact' && outcome.state === 'completed' && cp.originSeq !== null) {
        const row = await tx.personalTurn.findFirstOrThrow({ where: { timelineId: scope.timelineId, seq: cp.originSeq, runtimeTaskId: taskId } });
        const input = factInput.parse(JSON.parse(task.inputJson).fact);
        reply = { kind: 'reply', text: await applyFact(tx, row, input, now), sourceRefs: [] };
      }
      if (reply && (!reply.text.trim() || reply.text.length > 48_000 || outcome.state !== 'completed')) throw runtimeConflict('PERSONAL_OUTPUT_INVALID');
      if (output?.kind === 'silent' && outcome.state !== 'completed') throw runtimeConflict('PERSONAL_OUTPUT_INVALID');
      if (['waiting', 'reconciling'].includes(outcome.state) !== Boolean(outcome.wait) ||
        (outcome.state === 'reconciling' && outcome.wait?.kind !== 'reconciliation') ||
        (outcome.state === 'waiting' && outcome.wait?.kind === 'reconciliation')) throw runtimeConflict();
      const offeredAction: ActionRef | undefined = output?.kind === 'ask_approval' ? {
        approvalId: output.grant.approvalId, grantRevision: output.grant.grantRevision,
        dispatchKey: dispatchKey(scope, taskId, output.grant),
      } : undefined;
      const action: ActionRef | null = outcome.action ?? offeredAction ?? cp.action;
      if (offeredAction && (action?.dispatchKey !== offeredAction.dispatchKey || action.jobId)) throw runtimeConflict();
      if (action && action.dispatchKey !== dispatchKey(scope, taskId, action)) throw runtimeConflict();
      if (action?.jobId && !cp.action) throw runtimeConflict('PERSONAL_GRANT_REQUIRED');
      if (cp.action && (action?.dispatchKey !== cp.action.dispatchKey || (cp.action.jobId && cp.action.jobId !== action?.jobId))) throw runtimeConflict();
      if (outcome.wait && (outcome.wait.kind === 'receipt' || outcome.wait.kind === 'reconciliation') &&
        (!action?.jobId || outcome.wait.match.dispatchKey !== action.dispatchKey)) throw runtimeConflict();
      if (output?.kind === 'ask_approval') {
        const grant = output.grant;
        const wait = outcome.wait;
        if (!sameScope(grant.scope, scope) || grant.taskId !== taskId || grant.originSeq !== cp.originSeq ||
          grant.expiresAt <= now || wait?.kind !== 'approval' || wait.deadlineAt !== grant.expiresAt ||
          wait.match.approvalId !== grant.approvalId || wait.match.grantRevision !== grant.grantRevision) throw runtimeConflict();
      }
      if ((outcome.action || output?.kind === 'ask_approval') && !this.ports.applyOutcome) {
        throw runtimeConflict('PERSONAL_DEVICE_PORT_UNAVAILABLE');
      }

      const sourceRefs = new Map<string, PersonalSourceRef>();
      for (const ref of [...(reply?.sourceRefs ?? []), ...cp.sourceRefs, ...(outcome.sourceRefs ?? [])]) {
        sourceRefs.set(JSON.stringify([ref.kind, ref.id, 'revision' in ref ? ref.revision : null]), ref);
      }
      const refs = revoking ? [] : [...sourceRefs.values()];
      const revision = cp.revision + 1;
      const originSeq = cp.originSeq ?? (reply && intent
        ? await ensureOrigin(tx, cp, intent.kind === 'check' ? intent.question : intent.text, now)
        : null);
      const next: CheckpointV1 = checkpointSchema.parse({
        ...cp, originSeq, revision, action, stage: outcome.nextStage, sourceRefs: refs,
        wait: outcome.wait ? { ...outcome.wait, checkpointRevision: revision } : null,
      });
      if (reply && task.inputKind !== 'fact' && intent?.kind !== 'remind') {
        if (work.event.kind === 'device.receipt' && (!this.ports.validateSources ||
          !await this.ports.validateDeviceEvent?.(tx, work.event, cp, now))) {
          throw runtimeConflict('PERSONAL_SOURCE_CHANGED');
        }
        const valid = this.ports.validateSources
          ? await this.ports.validateSources(tx, work, next, refs, now)
          : await sourcesStillCurrent(tx, scope.timelineId, refs);
        if (!valid) throw runtimeConflict('PERSONAL_SOURCE_CHANGED');
      }
      if (!scheduleCancelled || cp.action?.jobId) await this.ports.applyOutcome?.(tx, work, next, outcome, now);
      const reasonCode = outcome.reasonCode ?? (output?.kind === 'silent' ? output.reasonCode : undefined);
      const updated = await tx.personalRuntimeTask.update({
        where: { id: taskId },
        data: {
          ...releaseLease, originSeq, state: outcome.state, reasonCode: reasonCode ? code.parse(reasonCode) : null,
          revision, activityRevision: { increment: 1 }, checkpointJson: JSON.stringify(next),
          waitId: next.wait?.waitId ?? null, waitDeadlineAt: next.wait?.deadlineAt ?? null, timeoutEventRevision: null,
        },
      });
      const resolution = cp.wait ? waitResolution(work.event, outcome.state) : undefined;
      await tx.personalRuntimeRun.update({
        where: { id: work.run.runId },
        data: { status: 'committed', finishedAt: now, waitId: cp.wait?.waitId, waitResolution: resolution },
      });
      await projectTurn(tx, updated, now, reply ? { text: reply.text, sourceRefs: refs } : undefined);
      if (reply && task.inputKind === 'chat' && originSeq !== null && refs.every(ref => ref.kind === 'conversation')) {
        const row = await tx.personalTurn.findUniqueOrThrow({ where: { seq: originSeq } });
        await indexText(tx, row, reply.text);
      }
      if (next.wait?.kind === 'device_online' && this.ports.connectionEpoch) {
        const { nodeId, connectionEpoch } = next.wait.match;
        const currentEpoch = await this.ports.connectionEpoch(tx, scope, nodeId, now);
        if (currentEpoch !== undefined && currentEpoch > connectionEpoch) {
          const event = {
            kind: 'device.reconnected', producer: 'node', producerId: nodeId,
            payload: { taskId, nodeId, connectionEpoch: currentEpoch },
          } as const;
          const hash = inputDigest([event.payload, event.producer, event.producerId, null]);
          if (!await existingEvent(tx, scope, eventKey(event), hash)) await insertEvent(tx, scope, event, taskId, now, hash);
        }
      }
      await this.closeEvent(tx, work.event.id, 'consumed');
      this.assertLeaseClock(work);
      return { checkpoint: next, activity: activity(updated) };
    });
  }

  retry(scope: Scope, taskId: string, expectedRevision: number, leaseEpoch: number, errorCode: string, retryable = true) {
    return this.write(scope, async tx => {
      const now = this.now();
      const { task, work } = await this.currentWork(tx, scope, taskId, expectedRevision, leaseEpoch, now);
      const canRetry = retryable && work.run.attempt < this.maxAttempts;
      code.parse(errorCode);
      await tx.personalRuntimeRun.update({
        where: { id: work.run.runId }, data: { status: canRetry ? 'retryable' : 'failed', errorCode, finishedAt: now },
      });
      if (canRetry) {
        await tx.personalInbox.update({
          where: { id: work.event.id },
          data: { status: 'pending', leaseUntil: null, availableAt: after(now, 500 * 2 ** Math.min(work.run.attempt - 1, 6)), errorCode },
        });
        await this.restoreTask(tx, task, work.checkpoint);
      } else {
        await this.closeEvent(tx, work.event.id, 'dead', errorCode);
        if (terminal(task.state)) await this.restoreTask(tx, task, work.checkpoint);
        else await this.failTask(tx, task, work.checkpoint, now, errorCode);
      }
      this.assertLeaseClock(work);
    });
  }

  private assertLeaseClock(work: ClaimedWork) {
    if (work.run.leaseUntil <= this.now()) throw runtimeConflict('PERSONAL_LEASE_LOST');
  }
}

function waitResolution(event: InboxEvent, state: TaskState) {
  if (event.kind === 'wait.timeout') return 'timed_out';
  if (state === 'cancelled') return 'cancelled';
  return 'satisfied';
}
