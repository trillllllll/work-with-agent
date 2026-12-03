import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertRebindable, executionRole } from './authority.js';
import { dispatchKey } from './encoding.js';
import type { AdvanceOutcome, ClaimedWork, ReadGrantV2, Scope } from './contracts.js';
import { PersonalRuntime, type RuntimePorts } from './runtime.js';
import { runPersonalWork } from './worker.js';

const migrations = fileURLToPath(new URL('../../../prisma/migrations/', import.meta.url));
const runtimeMigration = '20261202030000_personal_runtime';
const cutover = '20261202040000_personal_v2_only';
const sql = (name: string) => readFileSync(join(migrations, name, 'migration.sql'), 'utf8');
const scope: Scope = { workspaceId: 'synthetic-workspace', ownerId: 'local-owner', timelineId: 'synthetic-timeline' };
const start = '2026-12-02T08:00:00.000Z';
const reply: AdvanceOutcome = {
  state: 'completed', nextStage: 'settle', output: { kind: 'reply', text: '合成回复', sourceRefs: [] },
};
let directory: string;
let database: string;
let db: PrismaClient;
let now: string;
let runtime: PersonalRuntime;
let clients: PrismaClient[];

function connect(database: string) {
  const client = new PrismaClient({ datasourceUrl: `file:${database}?connection_limit=1` });
  clients.push(client);
  return client;
}
function coordinator() {
  return executionRole({ bound: false, disabled: false });
}
function instance(client: PrismaClient, ports: Partial<RuntimePorts> = {}) {
  return new PersonalRuntime(client, { role: coordinator, clock: { now: () => now }, leaseMs: 1_000, ...ports });
}
async function seed(client: PrismaClient) {
  await client.syncWorkspace.create({ data: { id: 'workspace', workspaceId: scope.workspaceId, createdAt: start } });
  await client.personalTimeline.create({
    data: { id: scope.timelineId, ownerId: scope.ownerId, workspaceId: scope.workspaceId },
  });
}
async function advance(work: ClaimedWork, outcome: AdvanceOutcome, target = runtime) {
  return target.advance(scope, work.run.taskId, work.checkpoint.revision, work.run.leaseEpoch, outcome);
}
function millis(delta: number) {
  now = new Date(Date.parse(now) + delta).toISOString();
}
async function chat(requestKey: string, question = '样例甲编号为甲七', target = runtime) {
  return target.acceptInput(scope, { kind: 'chat', requestKey, question });
}
function must(work: ClaimedWork | null) {
  expect(work).not.toBeNull();
  return work!;
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'dovun-personal-runtime-'));
  const source = new DatabaseSync(join(directory, 'base.db'));
  try {
    for (const entry of readdirSync(migrations, { withFileTypes: true }).filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      source.exec(sql(entry.name));
      if (entry.name === '20261202020000_personal_turn_evidence_and_selection') {
        source.exec(`VACUUM INTO '${join(directory, 'legacy-copy.db').replaceAll("'", "''")}'`);
      }
    }
  } finally {
    source.close();
  }
}, 10_000);

let sequence = 0;
beforeEach(async () => {
  now = start;
  clients = [];
  database = join(directory, `case-${++sequence}.db`);
  copyFileSync(join(directory, 'base.db'), database);
  db = connect(database);
  await seed(db);
  runtime = instance(db);
});
afterEach(async () => { await Promise.all(clients.map(client => client.$disconnect())); });
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

describe('inbox, checkpoints and atomic projection', () => {
  it('deduplicates concurrent acceptance, rejects altered input and checks scope before replay', async () => {
    const other = instance(connect(database));
    const values = await Promise.all([chat('fixture', undefined, runtime), chat('fixture', undefined, other)]);
    expect(values.map(value => value.replay).sort()).toEqual([false, true]);
    expect(new Set(values.map(value => value.taskId)).size).toBe(1);
    expect(new Set(values.map(value => value.turn.seq)).size).toBe(1);
    expect(await db.personalInbox.count()).toBe(1);
    expect(await db.personalRuntimeTask.count()).toBe(1);
    await expect(chat('fixture', 'different')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(runtime.acceptInput({ ...scope, workspaceId: 'wrong' }, { kind: 'chat', requestKey: 'fixture', question: 'different' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(runtime.acceptInput(scope, { kind: 'chat', requestKey: 'quote', question: 'quote', quoteSeq: 9999 }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    const event = await db.personalInbox.findFirstOrThrow();
    expect(event.payloadJson).not.toContain('甲七');
    expect(await db.personalTerm.count()).toBeGreaterThan(0);
  });

  it('fences an expired worker across a reopened SQLite client and projects one original row', async () => {
    const first = await chat('one');
    await chat('two', '换个话题');
    const workers = [instance(connect(database)), instance(connect(database))];
    const contenders = await Promise.all(workers.map(worker => worker.claimNext(scope)));
    expect(contenders.filter(Boolean)).toHaveLength(1);
    const original = must(contenders.find(Boolean) ?? null);
    expect(original.checkpoint.originSeq).toBe(first.turn.seq);
    expect(await runtime.claimNext(scope)).toBeNull();
    millis(1000);
    const restarted = instance(connect(database));
    const recovered = must(await restarted.claimNext(scope));
    expect(recovered.checkpoint).toEqual(original.checkpoint);
    expect(recovered.run.leaseEpoch).toBe(original.run.leaseEpoch + 1);
    await expect(advance(original, reply)).rejects.toMatchObject({ code: 'PERSONAL_LEASE_LOST' });
    expect((await db.personalTurn.findUniqueOrThrow({ where: { seq: first.turn.seq } })).answer).toBe('');
    await advance(recovered, reply, restarted);
    await expect(advance(recovered, reply)).rejects.toMatchObject({ code: 'PERSONAL_LEASE_LOST' });
    expect(await runtime.activityFor(scope, first.turn.seq)).toMatchObject({ taskId: first.taskId, activity: { state: 'completed' } });
    expect((await db.personalTurn.findUniqueOrThrow({ where: { seq: first.turn.seq } })).answer).toBe('合成回复');
    expect((await db.personalRuntimeRun.findMany({ orderBy: { leaseEpoch: 'asc' } })).map(run => run.status)).toEqual(['abandoned', 'committed']);
    expect(must(await restarted.claimNext(scope)).checkpoint.originSeq).toBe(first.turn.seq + 1);
  });

  it('rolls back durable effects and projection if the lease ends during the commit', async () => {
    const target = instance(db, {
      applyOutcome: async tx => {
        await tx.personalTurn.updateMany({ where: { timelineId: scope.timelineId }, data: { error: 'must roll back' } });
        millis(1_000);
      },
    });
    const { turn } = await chat('rollback');
    const work = must(await target.claimNext(scope));
    await expect(advance(work, reply, target)).rejects.toMatchObject({ code: 'PERSONAL_LEASE_LOST' });
    expect(await db.personalTurn.findUnique({ where: { seq: turn.seq } })).toMatchObject({ status: 'queued', error: '', answer: '' });
    expect(await db.personalInbox.findUnique({ where: { id: work.event.id } })).toMatchObject({ status: 'leased' });
  });

  it('backs off retryable work, dead-letters exhausted attempts and invalid formats', async () => {
    const invalid = await chat('future-format');
    await db.personalInbox.update({ where: { id: invalid.eventId }, data: { version: 88 } });
    expect(await runtime.claimNext(scope)).toBeNull();
    expect(await db.personalInbox.findUnique({ where: { id: invalid.eventId } })).toMatchObject({ status: 'dead', errorCode: 'EVENT_FORMAT_INVALID' });
    const target = instance(db, { maxAttempts: 2 });
    const accepted = await chat('retry');
    const first = must(await target.claimNext(scope));
    await target.retry(scope, first.run.taskId, first.checkpoint.revision, first.run.leaseEpoch, 'MODEL_TIMEOUT');
    expect(await target.claimNext(scope)).toBeNull();
    millis(500);
    const second = must(await target.claimNext(scope));
    expect(second.run.attempt).toBe(2);
    await target.retry(scope, second.run.taskId, second.checkpoint.revision, second.run.leaseEpoch, 'MODEL_TIMEOUT');
    expect(await db.personalInbox.findUnique({ where: { id: accepted.eventId } })).toMatchObject({ status: 'dead' });
    expect(await target.activityFor(scope, accepted.turn.seq)).toMatchObject({ activity: { state: 'failed', reasonCode: 'MODEL_TIMEOUT' } });
  });
});

it('enforces the model budget even when the injected model ignores its abort signal', async () => {
  const accepted = await chat('slow-model');
  let resolve: (value: AdvanceOutcome) => void = () => {};
  const stalled = new Promise<AdvanceOutcome>(done => { resolve = done; });
  await expect(runPersonalWork(runtime, scope, () => stalled, 5)).resolves.toBe(true);
  resolve(reply);
  const row = await db.personalTurn.findUniqueOrThrow({ where: { seq: accepted.turn.seq } });
  expect(row.answer).toBe('');
  expect(await db.personalInbox.findUnique({ where: { id: accepted.eventId } })).toMatchObject({ status: 'pending', errorCode: 'MODEL_TIMEOUT' });
});

describe('device waits and identity', () => {
  it('resumes the matched task, rejects different receipts and suppresses withdrawn evidence', async () => {
    const target = instance(db, {
      validateDeviceEvent: async () => true,
      validateSources: async () => true,
      applyOutcome: async () => {},
    });
    const read = await target.acceptInput(scope, {
      kind: 'read', requestKey: 'read-branch', question: '合成电脑分支', nodeId: 'node-a', locationId: 'loc-a',
      projectPath: '/synthetic', selection: { kind: 'branch' },
    });
    const original = must(await target.claimNext(scope));
    const ref = { taskId: read.taskId, originSeq: read.turn.seq };
    const grant: ReadGrantV2 = {
      ...ref, scope, approvalId: 'approval-a', grantRevision: 1, nodeId: 'node-a', pairingRevision: 1,
      locationKind: 'project_location', locationId: 'loc-a', canonicalRoot: '/synthetic',
      selection: { kind: 'branch' }, expiresAt: '2026-12-02T08:01:00.000Z',
    };
    await advance(original, {
      state: 'waiting', nextStage: 'approve',
      wait: { kind: 'approval', waitId: 'approval-wait', deadlineAt: grant.expiresAt, match: { approvalId: grant.approvalId, grantRevision: 1 } },
      output: { kind: 'ask_approval', grant },
    }, target);
    const nextChat = await chat('next-topic', '独立的下一话题', target);
    const next = must(await target.claimNext(scope));
    expect(next.checkpoint.originSeq).toBe(nextChat.turn.seq);
    await advance(next, reply, target);

    const approved = {
      kind: 'approval.changed', producer: 'owner', producerId: scope.ownerId,
      payload: { ...ref, approvalId: grant.approvalId, grantRevision: 1, decision: 'approve' },
    } as const;
    const commit = async () => {};
    const replay = await Promise.all([
      target.acceptEvent(scope, approved, commit),
      instance(connect(database)).acceptEvent(scope, approved, commit),
    ]);
    expect(replay.map(item => item.replay).sort()).toEqual([false, true]);
    await expect(target.acceptEvent(scope, { ...approved, payload: { ...approved.payload, decision: 'deny' } }, commit))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const resumed = must(await target.claimNext(scope));
    expect(resumed.checkpoint).toMatchObject({ rootEventId: original.event.id, ...ref });
    const action = { approvalId: grant.approvalId, grantRevision: 1, dispatchKey: dispatchKey(scope, read.taskId, grant), jobId: 'node-job' };
    await advance(resumed, {
      state: 'waiting', nextStage: 'settle', action,
      wait: { kind: 'receipt', waitId: 'result-wait', deadlineAt: grant.expiresAt, match: { dispatchKey: action.dispatchKey } },
    }, target);
    const receipt = {
      kind: 'device.receipt', producer: 'node', producerId: 'node-a',
      payload: { ...ref, jobId: action.jobId, receiptId: action.jobId, dispatchKey: action.dispatchKey },
    } as const;
    await expect(target.acceptEvent(scope, { ...receipt, payload: { ...receipt.payload, jobId: 'wrong' } }, commit, 'identical-result'))
      .rejects.toMatchObject({ code: 'PERSONAL_STATE_CHANGED' });
    await target.acceptEvent(scope, receipt, commit, 'identical-result');
    await expect(target.acceptEvent(scope, receipt, commit, 'different-result')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const result = must(await target.claimNext(scope));
    await advance(result, { ...reply, output: { kind: 'notify', text: 'synthetic branch', sourceRefs: [] } }, target);
    expect((await target.acceptEvent(scope, receipt, commit, 'identical-result')).replay).toBe(true);
    await db.personalTurn.update({ where: { seq: nextChat.turn.seq }, data: {
      sourcesJson: JSON.stringify([{ kind: 'personal_read', id: String(read.turn.seq) }]), answer: 'Derived synthetic branch',
    } });
    await target.acceptEvent(scope, { ...approved, payload: { ...approved.payload, decision: 'revoke' } }, commit);
    expect((await db.personalTurn.findMany({ orderBy: { seq: 'asc' } })).map(turn => turn.answer)).toEqual(['', '']);
    await advance(must(await target.claimNext(scope)), { state: 'completed', nextStage: 'settle' }, target);
    expect((await db.personalTurn.findMany({ orderBy: { seq: 'asc' } })).map(turn => turn.answer)).toEqual(['', '']);
    expect(await target.activeTurns(scope)).toEqual({ activeSeqs: [], activeBefore: undefined });
  });

  it('creates a wake event when the persisted reconnect arrived just before the wait', async () => {
    const target = instance(db, { connectionEpoch: async () => 8, validateDeviceEvent: async () => true });
    const accepted = await chat('reconnect-race', undefined, target);
    await advance(must(await target.claimNext(scope)), {
      state: 'waiting', nextStage: 'dispatch',
      wait: { kind: 'device_online', waitId: 'wait-race', deadlineAt: '2026-12-02T08:01:00.000Z', match: { nodeId: 'node-a', connectionEpoch: 7 } },
    }, target);
    const wake = must(await target.claimNext(scope));
    expect(wake.event).toMatchObject({
      kind: 'device.reconnected', payload: { taskId: accepted.taskId, nodeId: 'node-a', connectionEpoch: 8 },
    });
    expect(wake.checkpoint.originSeq).toBe(accepted.turn.seq);
  });

  it('deduplicates timeouts and consumes a stale timeout after reconnect', async () => {
    const target = instance(db, { validateDeviceEvent: async () => true });
    const accepted = await chat('wait');
    const first = must(await target.claimNext(scope));
    const deadlineAt = '2026-12-02T08:00:01.000Z';
    await advance(first, {
      state: 'waiting', nextStage: 'dispatch',
      wait: { kind: 'device_online', waitId: 'node-wait', deadlineAt, match: { nodeId: 'node-a', connectionEpoch: 4 } },
    }, target);
    const reconnect = {
      kind: 'device.reconnected', producer: 'node', producerId: 'node-a',
      payload: { taskId: accepted.taskId, nodeId: 'node-a', connectionEpoch: 5 },
    } as const;
    await expect(target.acceptEvent(scope, { ...reconnect, payload: { ...reconnect.payload, connectionEpoch: 4 } }, async () => {}))
      .rejects.toMatchObject({ code: 'PERSONAL_STATE_CHANGED' });
    millis(500);
    await target.acceptEvent(scope, reconnect, async () => {});
    expect((await target.acceptEvent(scope, reconnect, async () => {})).replay).toBe(true);
    millis(500);
    expect(await target.tick(scope)).toEqual({ due: 0, timeouts: 1 });
    expect(await target.tick(scope)).toEqual({ due: 0, timeouts: 0 });
    const resumed = must(await target.claimNext(scope));
    expect(resumed.event.kind).toBe('device.reconnected');
    await advance(resumed, reply, target);
    expect(await target.claimNext(scope)).toBeNull();
    expect(await db.personalInbox.findFirst({ where: { kind: 'wait.timeout' } })).toMatchObject({ status: 'consumed', attempts: 0 });
  });
});

describe('authority and schedule', () => {
  it('allows exactly the configured authority and fences a role change before commit', async () => {
    const secondFile = join(directory, `replica-${sequence}.db`);
    copyFileSync(join(directory, 'base.db'), secondFile);
    const replicaDb = connect(secondFile);
    await seed(replicaDb);
    const replica = instance(replicaDb, { role: () => executionRole({ bound: true, disabled: false }) });
    await expect(chat('duplicate', undefined, replica)).rejects.toMatchObject({ code: 'PERSONAL_COORDINATOR_UNAVAILABLE' });
    await expect(replica.claimNext(scope)).rejects.toMatchObject({ code: 'PERSONAL_COORDINATOR_UNAVAILABLE' });
    await expect(replica.tick(scope)).rejects.toMatchObject({ code: 'PERSONAL_COORDINATOR_UNAVAILABLE' });
    let disabled = false;
    const local = instance(db, { role: () => executionRole({ bound: false, disabled }) });
    await chat('server');
    const work = must(await local.claimNext(scope));
    disabled = true;
    await expect(advance(work, reply, local)).rejects.toMatchObject({ code: 'PERSONAL_COORDINATOR_UNAVAILABLE' });
    await expect(assertRebindable(db, scope.workspaceId)).rejects.toMatchObject({ code: 'PERSONAL_EXECUTION_ACTIVE' });
    disabled = false;
    await advance(work, reply, local);
    await expect(assertRebindable(db, scope.workspaceId)).resolves.toBeUndefined();
    expect(await replicaDb.personalInbox.count()).toBe(0);
  });

  it('fires once after downtime, catches up only the latest recurrence, and allocates only a visible origin', async () => {
    const once = await runtime.createSchedule(scope, {
      requestKey: 'once', firstAt: '2026-12-02T09:00:00Z', timeZone: 'Asia/Shanghai', repeat: null,
      intent: { kind: 'remind', text: '一次合成通知' },
    });
    const recurring = await runtime.createSchedule(scope, {
      requestKey: 'every-day', firstAt: '2026-12-02T10:00:00Z', timeZone: 'UTC', repeat: { unit: 'day', step: 1 },
      intent: { kind: 'check', question: '合成检查' },
    });
    now = '2026-12-05T11:00:00.000Z';
    const restarted = instance(connect(database));
    const counts = await Promise.all([runtime.tick(scope), restarted.tick(scope)]);
    expect(counts.map(count => count.due).sort()).toEqual([0, 2]);
    expect((await runtime.listSchedules(scope)).find(item => item.id === recurring.id)).toMatchObject({
      lastDueAt: '2026-12-05T10:00:00.000Z', nextDueAt: '2026-12-06T10:00:00.000Z', status: 'active',
    });
    for (let index = 0; index < 2; index++) {
      const work = must(await restarted.claimNext(scope));
      expect(work.checkpoint.originSeq).toBeNull();
      expect(work.event.kind).toBe('schedule.due');
      if (work.checkpoint.goalRef.kind !== 'schedule') throw new Error('wrong goal');
      const output = work.checkpoint.goalRef.scheduleId === once.id
        ? { kind: 'notify' as const, text: '提醒', sourceRefs: [] }
        : { kind: 'silent' as const, reasonCode: 'NO_CHANGE' };
      await advance(work, { state: 'completed', nextStage: 'settle', output }, restarted);
    }
    const turns = await db.personalTurn.findMany();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ kind: 'schedule', answer: '提醒' });
    expect(await db.personalRuntimeRun.count({ where: { status: 'committed' } })).toBe(2);
    expect(await runtime.tick(scope)).toEqual({ due: 0, timeouts: 0 });
  });

  it('fences scheduled node admission after a cancellation while preserving the job binding', async () => {
    const target = instance(db, { applyOutcome: async () => {}, validateDeviceEvent: async () => true });
    const schedule = await target.createSchedule(scope, {
      requestKey: 'schedule-read', firstAt: now, timeZone: 'UTC', repeat: null,
      intent: { kind: 'check', question: '合成定时检查' },
    });
    await target.tick(scope);
    const start = must(await target.claimNext(scope));
    const { taskId, revision } = start.checkpoint;
    const checkpoint = await target.materializeOrigin(scope, taskId, revision, start.run.leaseEpoch);
    const binding = { approvalId: 'grant-a', grantRevision: 1 };
    const expiresAt = '2026-12-02T08:01:00.000Z';
    const ref = { taskId, originSeq: checkpoint.originSeq! };
    const grant: ReadGrantV2 = {
      ...binding, ...ref, scope, nodeId: 'node-a', pairingRevision: 1, locationKind: 'project_location',
      locationId: 'loc-a', canonicalRoot: '/synthetic', selection: { kind: 'branch' }, expiresAt,
    };
    await advance(start, {
      state: 'waiting', nextStage: 'approve',
      wait: { kind: 'approval', waitId: 'approve', deadlineAt: expiresAt, match: binding },
      output: { kind: 'ask_approval', grant },
    }, target);
    await target.acceptEvent(scope, {
      kind: 'approval.changed', producer: 'owner', producerId: scope.ownerId,
      payload: { ...binding, ...ref, decision: 'approve' },
    }, async () => {});
    const work = must(await target.claimNext(scope));
    const action = { ...binding, jobId: 'job-a', dispatchKey: dispatchKey(scope, taskId, binding) };
    await advance(work, {
      state: 'waiting', nextStage: 'settle', action,
      wait: { kind: 'receipt', waitId: 'receipt', deadlineAt: expiresAt, match: { dispatchKey: action.dispatchKey } },
    }, target);
    const payload = { ...binding, version: 2 as const, dispatchKey: action.dispatchKey };
    let admissions = 0;
    const admit = async () => ++admissions;
    await expect(target.admitAction(scope, work.run.taskId, 'wrong-job', payload, admit)).rejects.toMatchObject({ code: 'PERSONAL_STATE_CHANGED' });
    await expect(target.admitAction(scope, work.run.taskId, action.jobId, payload, admit)).resolves.toBe(1);
    await target.cancelSchedule(scope, schedule.id, schedule.revision);
    await expect(target.admitAction(scope, work.run.taskId, action.jobId, payload, admit)).rejects.toMatchObject({ code: 'PERSONAL_SCHEDULE_CANCELLED' });
    expect(admissions).toBe(1);
    const stored = await db.personalRuntimeTask.findUniqueOrThrow({ where: { id: work.run.taskId } });
    expect(JSON.parse(stored.checkpointJson).action).toEqual(action);
    expect(stored.state).toBe('waiting');
  });

  it('cancels an already claimed occurrence before model input or visible output', async () => {
    const rule = await runtime.createSchedule(scope, {
      requestKey: 'cancel', firstAt: now, timeZone: 'UTC', repeat: null, intent: { kind: 'remind', text: '过时' },
    });
    await runtime.tick(scope);
    const work = must(await runtime.claimNext(scope));
    await runtime.cancelSchedule(scope, rule.id, rule.revision);
    await expect(runtime.inspectWork(scope, work.run.taskId, work.checkpoint.revision, work.run.leaseEpoch))
      .rejects.toMatchObject({ code: 'PERSONAL_SCHEDULE_CANCELLED' });
    expect(await advance(work, reply)).toMatchObject({ activity: { state: 'cancelled', reasonCode: 'SCHEDULE_CANCELLED' } });
    expect(await db.personalTurn.count()).toBe(0);
    expect(await runtime.tick(scope)).toEqual({ due: 0, timeouts: 0 });
  });
});

it('migrates old rows additively and interrupts only unfinished V1 work when the database is migrated', async () => {
  const file = join(directory, 'migration-case.db');
  copyFileSync(join(directory, 'legacy-copy.db'), file);
  const old = new DatabaseSync(file);
  try {
    old.exec(`
      INSERT INTO sync_workspace(id,workspace_id,created_at) VALUES ('workspace','synthetic-workspace','${start}');
      INSERT INTO PersonalTimeline(id,ownerId,workspaceId) VALUES ('synthetic-timeline','local-owner','synthetic-workspace');
      INSERT INTO PersonalTurn(seq,timelineId,requestKey,inputHash,kind,topic,question,answer,status,updatedAt,createdAt,sourcesJson)
        VALUES (9,'synthetic-timeline','old','hash','chat','before','question','old answer','completed','${start}','${start}','[{"kind":"conversation","id":"8"}]'),
               (10,'synthetic-timeline','old-running','hash','chat','','unfinished','partial','running','${start}','${start}','[]'),
               (11,'synthetic-timeline','old-device','hash','device','','read','','pending','${start}','${start}','[]'),
               (12,'synthetic-timeline','old-choice','hash','device','','choose','','choosing','${start}','${start}','[]'),
               (13,'synthetic-timeline','old-offer','hash','device','','offer','','awaiting_approval','${start}','${start}','[]'),
               (14,'synthetic-timeline','old-approved','hash','device','','approved','','pending','${start}','${start}','[]');
      INSERT INTO PersonalTerm(timelineId,token,seq) VALUES ('synthetic-timeline','question',9);
      INSERT INTO PersonalDeviceRead(id,timelineId,seq,nodeId,locationId,projectRoot,tokenHash,selection,status,expiresAt)
         VALUES ('old-grant','synthetic-timeline',11,'node','loc','/synthetic','synthetic','{}','dispatched','${start}'),
                ('old-offer','synthetic-timeline',13,'node','loc','/synthetic','synthetic','{}','awaiting_approval','${start}'),
                ('old-approved','synthetic-timeline',14,'node','loc','/synthetic','synthetic','{}','pending','${start}');
      INSERT INTO Memory(id,identity_id,kind,title,content,revision,createdAt,updatedAt)
         VALUES ('fact-1','personal','fact','合成事实','最新版',2,'${start}','${start}');
      INSERT INTO MemoryVersion(id,memoryId,revision,title,content,kind,status,health,evidence,importance,reason,createdAt)
         VALUES ('fact-v1','fact-1',1,'合成事实','旧版本','fact','active','current','[]',3,'synthetic','${start}');
      INSERT INTO PersonalFactAccess(memoryId,timelineId,sourceSeq) VALUES ('fact-1','synthetic-timeline',9);
    `);
    old.exec(sql(runtimeMigration));
    old.exec(sql(cutover));
    const snapshot = old.prepare('SELECT * FROM PersonalTurn ORDER BY seq').all();
    old.exec(sql(cutover));
    expect(old.prepare('SELECT * FROM PersonalTurn ORDER BY seq').all()).toEqual(snapshot);
    expect(old.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    old.close();
  }
  const client = connect(file);
  expect(await client.personalRuntimeAuthority.findUnique({ where: { workspaceId: scope.workspaceId } })).toMatchObject({ contractVersion: 2 });
  expect(await client.personalTurn.findUnique({ where: { seq: 9 } })).toMatchObject({
    status: 'completed', answer: 'old answer', createdAt: start, updatedAt: start, sourcesJson: '[{"kind":"conversation","id":"8"}]',
  });
  expect(await client.personalTerm.findMany()).toEqual([{ timelineId: scope.timelineId, token: 'question', seq: 9 }]);
  expect(await client.personalTurn.findUnique({ where: { seq: 10 } })).toMatchObject({ status: 'failed', answer: 'partial' });
  expect(await client.personalDeviceRead.findUnique({ where: { id: 'old-grant' } })).toMatchObject({ status: 'unknown', grantRevision: 1 });
  expect(await client.personalDeviceRead.findMany({ where: { seq: { in: [13, 14] } }, orderBy: { seq: 'asc' }, select: { status: true } }))
    .toEqual([{ status: 'revoked' }, { status: 'revoked' }]);
  expect(await client.personalTurn.findMany({ where: { seq: { in: [12, 13, 14] } }, orderBy: { seq: 'asc' }, select: { status: true } }))
    .toEqual([{ status: 'revoked' }, { status: 'revoked' }, { status: 'revoked' }]);
  expect(await client.personalFactAccess.findUnique({ where: { memoryId: 'fact-1' } })).toMatchObject({ sourceSeq: 9 });
  expect(await client.memoryVersion.findUnique({ where: { id: 'fact-v1' } })).toMatchObject({ revision: 1, content: '旧版本' });
  const accepted = await chat('new-record', undefined, instance(client));
  expect(accepted.turn.seq).toBeGreaterThan(14);
});

it('fences branch promotion to the first live chat claim and resumes it on the same turn', async () => {
  const body = { kind: 'chat' as const, requestKey: 'promotion', question: '帮我看看青瓷上的蓝本分支' };
  const { turn, taskId } = await runtime.acceptInput(scope, body);
  const claim = (await runtime.claimNext(scope))!;
  const branch = { project: '蓝本', device: '青瓷' };
  await expect(runtime.promoteBranch({ ...claim, checkpoint: { ...claim.checkpoint, revision: 9 } }, branch, []))
    .rejects.toMatchObject({ code: 'PERSONAL_LEASE_LOST' });
  await expect(runtime.promoteBranch({ ...claim, run: { ...claim.run, leaseEpoch: 9 } }, branch, []))
    .rejects.toMatchObject({ code: 'PERSONAL_LEASE_LOST' });
  await expect(runtime.promoteBranch({ ...claim, checkpoint: { ...claim.checkpoint, originSeq: turn.seq + 1 } }, branch, []))
    .rejects.toThrow();
  expect((await db.personalTurn.findUniqueOrThrow({ where: { seq: turn.seq } })).kind).toBe('chat');
  await runtime.promoteBranch(claim, branch, []);
  await expect(advance(claim, reply)).rejects.toMatchObject({ code: 'PERSONAL_STATE_CHANGED' });
  await expect(runtime.promoteBranch(claim, branch, [])).rejects.toThrow();
  expect(await db.personalTurn.count()).toBe(1);
  expect((await runtime.acceptInput(scope, body)).turn.seq).toBe(turn.seq);
  now = new Date(Date.parse(claim.run.leaseUntil) + 1).toISOString();
  const restarted = instance(connect(database));
  const next = (await restarted.claimNext(scope))!;
  const saved = await restarted.inspectWork(scope, taskId, next.checkpoint.revision, next.run.leaseEpoch);
  expect(saved).toMatchObject({ turn: { seq: turn.seq, kind: 'device' },
    work: { checkpoint: { stage: 'discover' } }, input: { kind: 'device_intent', ...branch, selection: { kind: 'branch' } } });
  expect(await db.personalDeviceRead.count()).toBe(0);
});

it('keeps accepted request hashes and legacy pending inputs when routing device-qualified speech', async () => {
  // This is the shape produced by the old deterministic parser for this user sentence.
  const raw = { kind: 'device_intent' as const, question: '查一下 Mac 上 蓝本 当前 Git 分支', project: 'Mac 上 蓝本',
    selection: { kind: 'branch' as const }, requestKey: 'qualified' };
  const first = await runtime.acceptInput(scope, raw);
  expect(first.turn.kind).toBe('chat');
  expect((await runtime.acceptInput(scope, raw)).eventId).toBe(first.eventId);
  const legacy = await chat('before-upgrade', '你能帮我查一下 Mac 上蓝本的当前分支吗？');
  await db.personalRuntimeTask.update({ where: { id: legacy.taskId }, data: { inputJson: '{"kind":"chat"}' } });
  const firstClaim = must(await runtime.claimNext(scope));
  await advance(firstClaim, reply);
  const claim = must(await runtime.claimNext(scope));
  expect(await runtime.inspectWork(scope, legacy.taskId, claim.checkpoint.revision, claim.run.leaseEpoch))
    .toMatchObject({ interpretChat: false, input: { kind: 'chat' } });
  await expect(runtime.promoteBranch(claim, { project: '蓝本', device: 'Mac' }, [])).rejects.toThrow();
  await advance(claim, reply);
  const simple = await runtime.acceptInput(scope, { ...raw, requestKey: 'simple', question: '查 蓝本 当前 Git 分支', project: '蓝本' });
  expect(simple.turn.kind).toBe('device');
});
