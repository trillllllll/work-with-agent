import { randomUUID } from 'node:crypto';
import type { AgentNode } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../../domain/task.js';
import { personalStore as db } from '../../infrastructure/prisma.js';
import { canBrowse } from '../../application/harness-directories.js';
import { selectionSchema } from '../../node-agent/personal-read.js';
import type { LeasedJob } from '../../node-agent/protocol.js';
import { deviceIntent } from '../device-intent.js';
import { currentOwnerTimeline } from '../store.js';
import { assertRuntimeWrite, runtimeConflict, runtimeMissing } from '../runtime/authority.js';
import type { AdvanceOutcome, CheckpointV1, ClaimedWork, PersonalInput, ScheduleIntent, Scope, Selection } from '../runtime/contracts.js';
import { sameScope } from '../runtime/encoding.js';
import { persistedCheckpoint } from '../runtime/inbox.js';
import { currentScheduleIntent } from '../runtime/schedules.js';
import type { PersonalRuntime, RuntimePorts } from '../runtime/runtime.js';
import {
  authorizeReadBegin, canRequeueReadJob, checkReadGrant, checkReadPublication, chooseReadTarget, classifyReadReceipt,
  decideReadGrant, discoverReadTarget, getReadStatus, offerReadGrant, personalReadJobPayload,
  parseReadJobPayload, readNodeOnline, PERSONAL_READ_V2,
  type DiscoverReadInput, type ReadCandidate, type ReadDecision, type ReadGrantV2,
} from './index.js';
import { isSharedProject } from './rules.js';
import { deviceNode, grantFrom, grantRecord, jobSnapshot, readAuthorization, readCatalog, type Tx } from './production-store.js';

const after = (now: string, ms: number) => new Date(Date.parse(now) + ms).toISOString();
const failed = (reasonCode: string): AdvanceOutcome => ({ state: 'failed', nextStage: 'settle', reasonCode });
const cancelled = (reasonCode: string): AdvanceOutcome => ({ state: 'cancelled', nextStage: 'settle', reasonCode });
const request = z.object({ leaseToken: z.string().min(1).max(128), dispatchKey: z.string().min(1).max(1024) });
const beginRequest = request.extend({ grantRevision: z.number().int().positive() }).strict();
const reportRequest = z.object({ leaseToken: z.string().min(1).max(128), ok: z.boolean(), result: z.unknown() }).strict();
const unstarted = (snapshot: Awaited<ReturnType<typeof jobSnapshot>>) => snapshot && !snapshot.current.job.admission && !snapshot.current.job.receipt;
type ApprovalChange = Pick<ReadDecision, 'approvalId' | 'grantRevision' | 'decision'>;

function actorFor(node: AgentNode, scope: Scope) {
  return { nodeId: node.id, pairingRevision: node.pairingRevision, ownerId: scope.ownerId, workspaceId: scope.workspaceId };
}

function reconciliation(cp: CheckpointV1, now: string, reasonCode = 'RESULT_UNKNOWN'): AdvanceOutcome {
  return { state: 'reconciling', nextStage: 'settle', reasonCode, wait: {
    kind: 'reconciliation', match: { dispatchKey: cp.action!.dispatchKey }, waitId: randomUUID(), deadlineAt: after(now, 86_400_000),
  } };
}

export function devicePorts(runtime: () => PersonalRuntime): Pick<RuntimePorts,
  'onTick' | 'applyOutcome' | 'validateDeviceEvent' | 'connectionEpoch'> {
  return {
    async onTick(tx, scope, now) {
      const rows = await tx.$queryRaw<import('@prisma/client').PersonalDeviceRead[]>`
        SELECT grant.* FROM PersonalDeviceRead grant
        JOIN PersonalRuntimeTask task ON task.id=grant.runtimeTaskId
        LEFT JOIN PersonalSchedule schedule ON schedule.id=task.scheduleId
        WHERE grant.timelineId=${scope.timelineId} AND task.workspaceId=${scope.workspaceId} AND task.ownerId=${scope.ownerId}
          AND task.state IN ('waiting','running','reconciling') AND grant.status IN ('offered','approved')
          AND (grant.expiresAt<=${now} OR schedule.status='cancelled')
        ORDER BY grant.expiresAt LIMIT 40
      `;
      for (const row of rows) {
        const grant = grantFrom(row);
        if (!grant || !sameScope(grant.scope, scope)) continue;
        const task = await tx.personalRuntimeTask.findFirst({ where: { ...scope, id: grant.taskId } });
        const cp = task && persistedCheckpoint(task);
        if (!cp) continue;
        const scheduleCancelled = cp.goalRef.kind === 'schedule' && !await currentScheduleIntent(tx, cp);
        await changeGrant(tx, runtime(), grant, {
          approvalId: row.id, grantRevision: row.grantRevision, decision: scheduleCancelled ? 'revoke' : 'expire',
        }, 'runtime');
      }
    },
    async applyOutcome(tx, work, next, outcome, now) {
      const grant = outcome.output?.kind === 'ask_approval' ? outcome.output.grant : undefined;
      if (grant) {
        const node = await tx.agentNode.findUniqueOrThrow({ where: { id: grant.nodeId } });
        const catalog = await readCatalog(tx, next.scope, grant.nodeId);
        const location = catalog.locations.find(item => item.locationKind === grant.locationKind && item.locationId === grant.locationId);
        if (!location) throw runtimeConflict('LOCATION_CHANGED');
        const offer = offerReadGrant({ ...grant, candidate: {
          ...location, computer: node.name, pairingRevision: grant.pairingRevision, canonicalRoot: grant.canonicalRoot,
        } }, catalog, now);
        if (offer.kind === 'denied') throw runtimeConflict(offer.reasonCode);
        await tx.personalDeviceRead.create({ data: {
          id: grant.approvalId, grantRevision: grant.grantRevision, runtimeTaskId: grant.taskId,
          timelineId: grant.scope.timelineId, seq: grant.originSeq, nodeId: node.id, locationId: grant.locationId,
          tokenHash: node.tokenHash, projectRoot: grant.canonicalRoot, grantJson: JSON.stringify(grant),
          selection: JSON.stringify({ operation: grant.selection, nodeName: node.name, projectName: location.name }),
          status: 'offered', expiresAt: grant.expiresAt,
        } });
      }
      if (next.originSeq !== null && outcome.deviceOptions) {
        const candidates = outcome.deviceOptions.candidates.map(candidate => ({
          ...candidate, id: candidate.locationId, path: candidate.canonicalRoot,
        }));
        await tx.personalTurn.update({ where: { seq: next.originSeq, timelineId: next.scope.timelineId },
          data: { deviceOptions: JSON.stringify({ ...outcome.deviceOptions, candidates, expiresAt: next.wait?.deadlineAt }) } });
      }
      const action = outcome.action;
      if (action?.jobId && !work.checkpoint.action?.jobId) {
        const row = await tx.personalDeviceRead.findUniqueOrThrow({ where: { id: action.approvalId } });
        const original = grantFrom(row);
        if (!original || !sameScope(original.scope, next.scope)) throw runtimeConflict();
        const allowed = checkReadGrant(original, await readAuthorization(tx, next, row, original), now);
        if (allowed.kind === 'denied') throw runtimeConflict(allowed.reasonCode);
        const payload = personalReadJobPayload(original);
        if (payload.dispatchKey !== action.dispatchKey) throw runtimeConflict();
        await tx.nodeJob.create({ data: {
          id: action.jobId, nodeId: original.nodeId, dispatchKey: payload.dispatchKey,
          kind: 'personal_read', status: 'queued', payloadJson: JSON.stringify(payload), createdAt: now, updatedAt: now,
        } });
      }
      if (next.action?.jobId && ['failed', 'cancelled'].includes(outcome.state)) {
        await tx.nodeJob.updateMany({
          where: { id: next.action.jobId, kind: 'personal_read', personalAdmissionId: null, personalReceiptHash: null },
          data: { status: 'cancelled', updatedAt: now, endedAt: now },
        });
      }
      if (work.event.kind === 'approval.changed' && work.event.payload.decision === 'revoke' && next.action?.jobId) {
        await tx.nodeJob.updateMany({ where: { id: next.action.jobId, kind: 'personal_read' }, data: { resultJson: null } });
      }
    },
    async validateDeviceEvent(tx, event, cp, now) {
      if (event.kind === 'device.receipt') {
        const snapshot = await jobSnapshot(tx, event.payload.jobId);
        return snapshot?.cp.taskId === cp.taskId && snapshot.job.nodeId === event.producerId && !!snapshot.current.job.receipt;
      }
      if (event.kind === 'device.reconnected') {
        const node = await tx.agentNode.findUnique({ where: { id: event.payload.nodeId } });
        return !!node && node.connectionEpoch === event.payload.connectionEpoch && readNodeOnline(deviceNode(cp.scope, node), now);
      }
      const row = await tx.personalDeviceRead.findFirst({ where: { id: event.payload.approvalId, timelineId: cp.scope.timelineId, runtimeTaskId: cp.taskId } });
      if (!row) return false;
      const { decision, grantRevision } = event.payload;
      if (decision === 'approve') return row.status === 'approved' && row.grantRevision === grantRevision;
      if (decision === 'deny') return row.status === 'denied' && row.grantRevision === grantRevision;
      return row.status === (decision === 'expire' ? 'expired' : 'revoked') && row.grantRevision === grantRevision + 1;
    },
    async connectionEpoch(tx, scope, nodeId, now) {
      const node = await tx.agentNode.findUnique({ where: { id: nodeId } });
      if (node && readNodeOnline(deviceNode(scope, node), now)) return node.connectionEpoch;
    },
  };
}

async function changeGrant(tx: Tx, runtime: PersonalRuntime, grant: ReadGrantV2, change: ApprovalChange, producer: 'owner' | 'runtime') {
  const { scope, taskId, originSeq } = grant;
  const event = { kind: 'approval.changed', producer, producerId: producer === 'owner' ? scope.ownerId : taskId,
    payload: { taskId, originSeq, ...change } } as const;
  return runtime.acceptEventInTransaction(tx, scope, event, async (_tx, cp, now) => {
    const row = await tx.personalDeviceRead.findUniqueOrThrow({ where: { id: change.approvalId } });
    const decision = decideReadGrant({ scope, taskId, originSeq, ...change }, grantRecord(row, grant), now);
    if (decision.kind === 'denied') throw runtimeConflict(decision.reasonCode);
    await tx.personalDeviceRead.update({ where: { id: row.id }, data: {
      status: decision.record.status, grantRevision: decision.record.grant.grantRevision,
    } });
    await tx.personalRuntimeTask.update({ where: { id: taskId }, data: { activityRevision: { increment: 1 } } });
    if (cp.action?.jobId && ['revoke', 'expire'].includes(change.decision)) {
      await tx.nodeJob.updateMany({ where: { id: cp.action.jobId, kind: 'personal_read', personalAdmissionId: null, personalReceiptHash: null },
        data: { status: 'cancelled', updatedAt: now, endedAt: now } });
      await tx.nodeJob.updateMany({ where: { id: cp.action.jobId, kind: 'personal_read' }, data: { resultJson: null } });
    }
  });
}

export async function decidePersonalRead(runtime: PersonalRuntime, scope: Scope, seq: number, change: ApprovalChange, now: string) {
  const expired = await runtime.write(scope, async tx => {
    const row = await tx.personalDeviceRead.findFirst({ where: { timelineId: scope.timelineId, seq, id: change.approvalId } });
    const grant = row && grantFrom(row);
    if (!row || !grant || !sameScope(grant.scope, scope)) throw runtimeMissing();
    if (change.decision === 'approve' && row.expiresAt <= now && ['offered', 'expired'].includes(row.status)) {
      if (row.status === 'offered' && change.grantRevision === row.grantRevision) {
        await changeGrant(tx, runtime, grant, { ...change, decision: 'expire' }, 'runtime');
      } else if (row.status !== 'expired' || change.grantRevision !== row.grantRevision - 1) throw runtimeConflict();
      return true;
    }
    await changeGrant(tx, runtime, grant, change, 'owner');
    return false;
  });
  if (expired) throw runtimeConflict('PERSONAL_APPROVAL_EXPIRED');
}

export async function choosePersonalRead(runtime: PersonalRuntime, scope: Scope, seq: number, waitId: string,
  choice: { nodeId: string; locationId: string } | { cancel: true }) {
  const task = await db.personalRuntimeTask.findFirst({ where: { ...scope, originSeq: seq } });
  if (!task) throw runtimeMissing();
  await runtime.acceptEvent(scope, { kind: 'device.choice', producer: 'owner', producerId: scope.ownerId,
    payload: { taskId: task.id, originSeq: seq, waitId, choice },
  }, async (tx, cp, now) => {
    const selected = await storedChoice(tx, cp, waitId, choice, now);
    if (selected.kind === 'denied') throw runtimeConflict(selected.reasonCode);
  });
}

async function storedCandidates(tx: Tx, cp: CheckpointV1) {
  if (cp.originSeq === null) throw runtimeMissing();
  const row = await tx.personalTurn.findFirstOrThrow({ where: { timelineId: cp.scope.timelineId, seq: cp.originSeq } });
  const stored = JSON.parse(row.deviceOptions) as { candidates: ReadCandidate[]; selection: Selection; expiresAt: string };
  return { ...stored, selection: selectionSchema.parse(stored.selection) };
}

async function storedChoice(tx: Tx, cp: CheckpointV1, waitId: string,
  choice: { nodeId: string; locationId: string } | { cancel: true }, now: string) {
  const identity = { scope: cp.scope, taskId: cp.taskId, originSeq: cp.originSeq! };
  const options = await storedCandidates(tx, cp);
  return chooseReadTarget({ ...identity, waitId, choice }, { ...identity, ...options, kind: 'choose', waitId: cp.wait!.waitId }, now);
}

export function readTarget(input?: PersonalInput, intent?: ScheduleIntent): DiscoverReadInput['target'] | undefined {
  if (input?.kind === 'read') return { kind: 'location', nodeId: input.nodeId, locationId: input.locationId, projectPath: input.projectPath };
  const project = input?.kind === 'device_intent' ? input.project
    : intent?.kind === 'check' ? deviceIntent(intent.question)?.project : undefined;
  if (project) return { kind: 'project', name: project,
    ...(input?.kind === 'device_intent' && input.device !== undefined && { device: input.device, question: input.question }) };
}

export async function advanceDevice(tx: Tx, work: ClaimedWork, now: string, target?: DiscoverReadInput['target'],
  selection?: Selection): Promise<AdvanceOutcome | undefined> {
  const { checkpoint: cp, event } = work;
  if (event.kind === 'device.receipt') {
    const snapshot = await jobSnapshot(tx, event.payload.jobId);
    if (!snapshot || snapshot.cp.taskId !== cp.taskId) throw runtimeMissing();
    const result = checkReadPublication(snapshot.current, now);
    if (result.kind === 'denied') return failed(snapshot.job.error === 'UNSAFE_RESULT' ? 'UNSAFE_RESULT' : result.reasonCode);
    if (result.outcome.kind === 'failed') return failed(result.outcome.code);
    if (target?.kind === 'project' && cp.goalRef.kind === 'turn' && snapshot.current.job.binding.grant.selection.kind === 'branch') {
      return { state: 'completed', nextStage: 'settle', output: {
        kind: 'notify', text: result.outcome.value, sourceRefs: [{ kind: 'personal_read', id: String(cp.originSeq) }],
      } };
    }
    return; // Other reads and scheduled checks retain their scoped background reply.
  }
  if (event.kind === 'approval.changed' && event.payload.decision !== 'approve') {
    const { decision } = event.payload;
    const task = await tx.personalRuntimeTask.findUniqueOrThrow({ where: { id: cp.taskId } });
    if (task.state === 'completed') return { state: 'completed', nextStage: 'settle', reasonCode: 'GRANT_REVOKED' };
    if (task.state === 'failed' || task.state === 'cancelled') return { state: task.state, nextStage: 'settle', reasonCode: 'GRANT_REVOKED' };
    const snapshot = cp.action?.jobId ? await jobSnapshot(tx, cp.action.jobId) : null;
    if (snapshot?.current.job.admission && !snapshot.current.job.receipt) return reconciliation(cp, now, decision === 'revoke' ? 'GRANT_REVOKED' : 'GRANT_EXPIRED');
    return cancelled(decision === 'revoke' ? 'GRANT_REVOKED' : decision === 'deny' ? 'GRANT_DENIED' : 'GRANT_EXPIRED');
  }
  if (event.kind === 'wait.timeout') {
    const snapshot = cp.action?.jobId ? await jobSnapshot(tx, cp.action.jobId) : null;
    if (snapshot?.current.job.admission) return reconciliation(cp, now);
    if (unstarted(snapshot) && snapshot!.row.expiresAt > now) return { state: 'waiting', nextStage: 'dispatch', wait: {
      kind: 'receipt', match: { dispatchKey: cp.action!.dispatchKey }, waitId: randomUUID(), deadlineAt: snapshot!.row.expiresAt,
    } };
    return cancelled(cp.wait?.kind === 'device_choice' ? 'CHOICE_EXPIRED' : cp.action ? 'GRANT_EXPIRED' : 'DEVICE_OFFLINE');
  }
  if (cp.action && (event.kind === 'approval.changed' || event.kind === 'device.reconnected')) {
    const row = await tx.personalDeviceRead.findUniqueOrThrow({ where: { id: cp.action.approvalId } });
    const original = grantFrom(row);
    if (!original || !sameScope(original.scope, cp.scope)) throw runtimeMissing();
    const authorization = await readAuthorization(tx, cp, row, original);
    const allowed = checkReadGrant(original, authorization, now);
    if (allowed.kind === 'denied') return failed(allowed.reasonCode);
    if (!readNodeOnline(authorization.node!, now)) {
      const node = await tx.agentNode.findUniqueOrThrow({ where: { id: row.nodeId } });
      return { state: 'waiting', nextStage: 'dispatch', wait: {
        kind: 'device_online', match: { nodeId: node.id, connectionEpoch: node.connectionEpoch },
        deadlineAt: row.expiresAt, waitId: randomUUID(),
      } };
    }
    const jobId = randomUUID();
    return { state: 'waiting', nextStage: 'dispatch', action: { ...cp.action, jobId }, wait: {
      kind: 'receipt', match: { dispatchKey: cp.action.dispatchKey }, waitId: randomUUID(), deadlineAt: after(now, 12_000),
    } };
  }
  if (!target || !selection) return;
  if (cp.originSeq === null) throw runtimeConflict();
  const catalog = await readCatalog(tx, cp.scope);
  const identity = { scope: cp.scope, taskId: cp.taskId, originSeq: cp.originSeq };
  const discovery = event.kind === 'device.choice' ? await storedChoice(tx, cp, event.payload.waitId, event.payload.choice, event.acceptedAt)
    : event.kind === 'device.reconnected' ? await storedCandidates(tx, cp).then(
      stored => ({ kind: 'offered' as const, candidate: stored.candidates[0], selection: stored.selection }))
    : discoverReadTarget({ scope: cp.scope, target, selection }, catalog, now);
  if (discovery.kind === 'cancelled') return cancelled('CHOICE_CANCELLED');
  if (discovery.kind === 'denied' || discovery.kind === 'none') return failed(discovery.reasonCode);
  if (discovery.kind === 'choose' || (discovery.kind === 'offline' && discovery.candidates.length > 1)) return {
    state: 'waiting', nextStage: 'choose',
    deviceOptions: { candidates: discovery.candidates, selection: discovery.selection },
    wait: { kind: 'device_choice', waitId: randomUUID(), deadlineAt: discovery.kind === 'choose' ? discovery.expiresAt : after(now, 60_000),
      match: { candidates: discovery.candidates.map(({ nodeId, locationId }) => ({ nodeId, locationId })) } },
  };
  const candidate = discovery.kind === 'offline' ? discovery.candidates[0] : discovery.candidate;
  const offer = offerReadGrant({ ...identity, candidate, selection: discovery.selection, approvalId: randomUUID(), grantRevision: 1 }, catalog, now);
  if (offer.kind === 'denied') {
    if (offer.reasonCode !== 'DEVICE_OFFLINE') return failed(offer.reasonCode);
    const node = await tx.agentNode.findUniqueOrThrow({ where: { id: candidate.nodeId } });
    return { state: 'waiting', nextStage: 'discover', deviceOptions: { candidates: [candidate], selection: discovery.selection },
      wait: { kind: 'device_online', waitId: randomUUID(), deadlineAt: after(now, 60_000),
        match: { nodeId: node.id, connectionEpoch: node.connectionEpoch } } };
  }
  const grant = offer.record.grant;
  return { state: 'waiting', nextStage: 'approve', output: { kind: 'ask_approval', grant }, wait: {
    kind: 'approval', waitId: randomUUID(), deadlineAt: grant.expiresAt,
    match: { approvalId: grant.approvalId, grantRevision: grant.grantRevision },
  } };
}

export function publication(tx: Tx, cp: CheckpointV1, now: string) {
  return cp.action?.jobId ? jobSnapshot(tx, cp.action.jobId).then(snapshot =>
    snapshot?.cp.taskId === cp.taskId ? checkReadPublication(snapshot.current, now) : null) : Promise.resolve(null);
}

export function createReadNodeAdapter(runtime: PersonalRuntime, role: RuntimePorts['role'], clock: () => string) {
  async function withJob<T>(node: AgentNode, id: string, act: (tx: Tx, snapshot: NonNullable<Awaited<ReturnType<typeof jobSnapshot>>>, now: string) => Promise<T>) {
    const job = await db.nodeJob.findFirst({ where: { id, nodeId: node.id, kind: 'personal_read' }, select: { payloadJson: true } });
    const payload = job && parseReadJobPayload(JSON.parse(job.payloadJson));
    const row = payload && await db.personalDeviceRead.findFirst({
      where: { id: payload.approvalId, nodeId: node.id, runtimeTaskId: { not: null } },
    });
    const grant = row && grantFrom(row);
    if (!grant) throw runtimeMissing();
    const { scope } = grant;
    return runtime.write(scope, async tx => {
      const currentNode = await tx.agentNode.findFirst({ where: { id: node.id, tokenHash: node.tokenHash, status: 'active', deletedAt: null, pairingRevision: node.pairingRevision } });
      const snapshot = currentNode && await jobSnapshot(tx, id);
      if (!snapshot || !sameScope(snapshot.cp.scope, scope)) throw runtimeMissing();
      return act(tx, snapshot, clock());
    });
  }
  return {
    clock,
    async lease(tx: Tx, node: AgentNode, input: { advertised: boolean; capable: boolean; slots: number; activeJobIds: string[] }, now: string) {
      const line = await currentOwnerTimeline(tx);
      if (!input.advertised || node.platform !== 'darwin' || role() !== 'coordinator') return;
      const jobs: LeasedJob[] = [];
      const cancel: string[] = [];
      if (!line || !input.capable) return { jobs, cancel };
      const scope = { ownerId: (await tx.personalTimeline.findUniqueOrThrow({ where: { id: line.id } })).ownerId,
        workspaceId: line.workspaceId, timelineId: line.id };
      await assertRuntimeWrite(tx, scope, role);
      const waiting = await tx.personalRuntimeTask.findMany({
        where: { ...scope, state: { in: ['waiting', 'running'] }, waitId: { not: null },
          checkpointJson: { contains: '"nodeId":' + JSON.stringify(node.id) } },
      });
      for (const task of waiting) {
        const cp = persistedCheckpoint(task);
        if (cp?.wait?.kind === 'device_online' && cp.wait.match.nodeId === node.id && cp.wait.match.connectionEpoch < node.connectionEpoch) {
          await runtime.acceptEventInTransaction(tx, scope, { kind: 'device.reconnected', producer: 'node', producerId: node.id,
            payload: { taskId: task.id, nodeId: node.id, connectionEpoch: node.connectionEpoch },
          }, async () => {});
        }
      }
      const candidates = await tx.nodeJob.findMany({
        where: { nodeId: node.id, kind: 'personal_read', personalReceiptHash: null, OR: [
          { status: 'queued' }, { status: 'leased', personalAdmissionId: null, leaseExpiresAt: { lte: now } },
          { id: { in: input.activeJobIds } },
        ] }, orderBy: { createdAt: 'asc' },
      });
      for (const job of candidates) {
        const snapshot = await jobSnapshot(tx, job.id);
        if (!snapshot || !sameScope(snapshot.cp.scope, scope)) continue;
        const { current, payload } = snapshot;
        const allowed = checkReadGrant(current.job.binding.grant, current.authorization, now);
        if (allowed.kind === 'denied') {
          if (input.activeJobIds.includes(job.id)) cancel.push(job.id);
          continue;
        }
        if (jobs.length >= input.slots || (job.status !== 'queued' && !canRequeueReadJob(current, now))) continue;
        const leaseToken = randomUUID();
        // The old token is fenced by replacing it within the same writer transaction.
        await tx.nodeJob.update({ where: { id: job.id }, data: { status: 'leased', leaseToken, leaseExpiresAt: after(now, 10_000), updatedAt: now } });
        jobs.push({ id: job.id, kind: 'personal_read', phase: job.phase, leaseToken, payload });
      }
      if (role() !== 'coordinator') throw runtimeConflict('PERSONAL_COORDINATOR_UNAVAILABLE');
      return { jobs, cancel };
    },
    begin(node: AgentNode, jobId: string, raw: unknown) {
      const input = beginRequest.parse(raw);
      return withJob(node, jobId, async (tx, snapshot, now) => {
        const result = authorizeReadBegin({ ...input, actor: actorFor(node, snapshot.cp.scope), jobId }, snapshot.current, now, randomUUID());
        if (result.kind === 'denied') throw runtimeConflict(result.reasonCode);
        if (result.kind === 'admit') {
          await tx.nodeJob.update({ where: { id: jobId }, data: { personalAdmissionId: result.admission.id, startedAt: now, updatedAt: now } });
        }
        return result.response;
      });
    },
    status(node: AgentNode, jobId: string, raw: unknown) {
      const input = request.strict().parse(raw);
      return withJob(node, jobId, async (_tx, snapshot) => {
        const result = getReadStatus({ ...input, actor: actorFor(node, snapshot.cp.scope), jobId }, snapshot.current);
        if ('kind' in result) throw runtimeConflict(result.reasonCode);
        return result;
      });
    },
    report(node: AgentNode, jobId: string, raw: unknown) {
      const { leaseToken, ...report } = reportRequest.parse(raw);
      return withJob(node, jobId, async (tx, snapshot, now) => {
        const { cp, current } = snapshot;
        const result = classifyReadReceipt({ actor: actorFor(node, cp.scope), jobId, leaseToken, report }, current, now);
        if (result.kind === 'conflict') throw runtimeConflict(result.reasonCode);
        if (result.kind === 'replay') return { state: result.state, receiptId: result.receiptId };
        const { receipt } = result;
        await runtime.acceptEventInTransaction(tx, cp.scope, { kind: 'device.receipt', producer: 'node', producerId: node.id,
          payload: { taskId: cp.taskId, originSeq: cp.originSeq!, jobId, dispatchKey: snapshot.job.dispatchKey, receiptId: jobId },
        }, async () => {
          await tx.nodeJob.update({ where: { id: jobId }, data: {
            status: receipt.state === 'succeeded' ? 'done' : 'failed', personalReceiptHash: receipt.digest,
            resultJson: receipt.outcome ? JSON.stringify(receipt.outcome) : null,
            error: result.kind === 'withheld' ? result.reasonCode : null, endedAt: now, updatedAt: now,
          } });
        }, receipt.digest);
        return { state: receipt.state, receiptId: receipt.receiptId };
      });
    },
  };
}

export async function projectsV2(scope: Scope, now: string) {
  return db.$transaction(async tx => {
    const catalog = await readCatalog(tx, scope);
    const nodes = await tx.agentNode.findMany({ where: { status: 'active', deletedAt: null, platform: 'darwin' } });
    const eligible = catalog.nodes.filter(node => node.paired && node.personalRead === PERSONAL_READ_V2);
    return {
      items: catalog.locations.flatMap(location => {
        const node = eligible.find(item => item.nodeId === location.nodeId);
        if (!node) return [];
        return [{ id: location.locationId, name: location.name, path: location.canonicalRoot, nodeId: node.nodeId,
          computer: node.name, online: readNodeOnline(node, now), supported: isSharedProject(location.canonicalRoot, node.sharedRoots) }];
      }),
      computers: eligible.map(node => ({ id: node.nodeId, name: node.name, online: readNodeOnline(node, now),
        canBrowse: nodes.some(row => row.id === node.nodeId && canBrowse(row)) })),
    };
  });
}
