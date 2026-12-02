import type { AgentNode, PersonalDeviceRead, Prisma } from '@prisma/client';
import { NODE_ONLINE_MS } from '../../node-agent/protocol.js';
import type { CheckpointV1, Scope } from '../runtime/contracts.js';
import { sameScope } from '../runtime/encoding.js';
import { persistedCheckpoint } from '../runtime/inbox.js';
import { currentScheduleIntent } from '../runtime/schedules.js';
import {
  checkPublishedReadGrant, personalReadJobPayload, parseReadJobPayload, PERSONAL_READ_V2,
  type ReadAuthorization, type ReadCatalog, type ReadGrantRecord, type ReadGrantV2, type ReadJobCurrent, type ReadLocation, type ReadNode,
} from './index.js';

import { parseReadOutcome, safeReadOutcome } from './rules.js';

export type Tx = Prisma.TransactionClient;

const json = (value: string | null) => value ? JSON.parse(value) : null;
export function deviceNode(scope: Scope, node: AgentNode): ReadNode {
  const caps = json(node.capabilitiesJson);
  return {
    ...scope, nodeId: node.id, pairingRevision: node.pairingRevision, name: node.name,
    paired: node.status === 'active' && !node.deletedAt && node.platform === 'darwin',
    personalRead: caps?.personalRead, accepts: caps?.personalRead === PERSONAL_READ_V2 ? [PERSONAL_READ_V2] : [],
    sharedRoots: Array.isArray(caps?.allowedRoots) ? caps.allowedRoots : [],
    onlineUntil: node.lastSeenAt ? new Date(Date.parse(node.lastSeenAt) + NODE_ONLINE_MS).toISOString() : null,
  };
}

export async function readCatalog(tx: Tx, scope: Scope, nodeId?: string): Promise<ReadCatalog> {
  const [nodes, projects, harness, personal] = await Promise.all([
    tx.agentNode.findMany({ where: { id: nodeId, status: 'active', deletedAt: null } }),
    tx.projectLocation.findMany({ where: { nodeId, status: 'verified', project: { archivedAt: null } }, include: { project: { select: { name: true } } } }),
    tx.harnessDirectory.findMany({ where: { nodeId } }),
    tx.personalProjectDirectory.findMany({ where: { nodeId, timelineId: scope.timelineId } }),
  ]);
  const locations: ReadLocation[] = [
    ...personal.map(row => ({ scope, nodeId: row.nodeId, locationKind: 'personal_directory' as const,
      locationId: row.id, canonicalRoot: row.path, name: row.name, verified: true })),
    ...projects.flatMap(row => {
      const root = json(row.fingerprintJson)?.toplevel;
      return typeof root === 'string' && root ? [{ scope, nodeId: row.nodeId, locationKind: 'project_location' as const,
        locationId: row.id, canonicalRoot: root, name: row.project.name, verified: true }] : [];
    }),
    ...harness.map(row => ({ scope, nodeId: row.nodeId, locationKind: 'harness_directory' as const,
      locationId: row.id, canonicalRoot: row.path, name: row.name, verified: true })),
  ];
  return { nodes: nodes.map(node => deviceNode(scope, node)), locations };
}

export function grantFrom(row: PersonalDeviceRead): ReadGrantV2 | null {
  const grant = json(row.grantJson) as ReadGrantV2 | null;
  if (!grant || row.runtimeTaskId !== grant.taskId || row.timelineId !== grant.scope.timelineId ||
    row.id !== grant.approvalId || row.seq !== grant.originSeq || row.nodeId !== grant.nodeId ||
    row.projectRoot !== grant.canonicalRoot || row.locationId !== grant.locationId) return null;
  return grant;
}

export function grantRecord(row: PersonalDeviceRead, original: ReadGrantV2): ReadGrantRecord {
  return { grant: { ...original, grantRevision: row.grantRevision }, status: row.status as ReadGrantRecord['status'] };
}

export async function readAuthorization(tx: Tx, cp: CheckpointV1, row: PersonalDeviceRead, grant: ReadGrantV2): Promise<ReadAuthorization> {
  const task = await tx.personalRuntimeTask.findFirst({ where: { ...cp.scope, id: cp.taskId } });
  const { nodes, locations } = await readCatalog(tx, cp.scope, grant.nodeId);
  const canAct = !!task && ['running', 'waiting', 'reconciling'].includes(task.state)
    && cp.action?.approvalId === grant.approvalId && cp.action.grantRevision === grant.grantRevision
    && (cp.goalRef.kind === 'turn' || !!await currentScheduleIntent(tx, cp));
  return {
    task: task && cp.originSeq !== null ? { scope: cp.scope, taskId: cp.taskId, originSeq: cp.originSeq, canAct } : null,
    grant: grantRecord(row, grant),
    node: nodes[0] ?? null,
    location: locations.find(location => location.locationId === grant.locationId && location.locationKind === grant.locationKind) ?? null,
  };
}

export async function jobSnapshot(tx: Tx, jobId: string) {
  const job = await tx.nodeJob.findFirst({ where: { id: jobId, kind: 'personal_read' } });
  if (!job) return null;
  const payload = parseReadJobPayload(json(job.payloadJson));
  const row = payload && await tx.personalDeviceRead.findUnique({ where: { id: payload.approvalId } });
  const grant = row && grantFrom(row);
  if (!row || !grant || !payload || job.nodeId !== grant.nodeId || job.dispatchKey !== payload.dispatchKey ||
    payload.grantRevision !== grant.grantRevision || payload.dispatchKey !== personalReadJobPayload(grant).dispatchKey) return null;
  const task = await tx.personalRuntimeTask.findFirst({ where: { ...grant.scope, id: grant.taskId } });
  const cp = task && persistedCheckpoint(task);
  if (!cp || cp.originSeq !== grant.originSeq || cp.action?.jobId !== job.id ||
    cp.action.approvalId !== grant.approvalId || cp.action.grantRevision !== grant.grantRevision ||
    cp.action.dispatchKey !== job.dispatchKey) return null;
  const leaseToken = job.leaseToken;
  const current: ReadJobCurrent = {
    authorization: await readAuthorization(tx, cp, row, grant),
    job: {
      binding: { jobId, dispatchKey: job.dispatchKey, grant },
      lease: leaseToken && job.leaseExpiresAt ? { token: leaseToken, expiresAt: job.leaseExpiresAt, active: job.status === 'leased' } : null,
      admission: leaseToken && job.personalAdmissionId && job.startedAt
        ? { id: job.personalAdmissionId, admittedAt: job.startedAt, leaseToken } : null,
      receipt: job.personalReceiptHash ? { receiptId: job.id, digest: job.personalReceiptHash,
        state: job.status === 'done' ? 'succeeded' : 'failed', outcome: parseReadOutcome(json(job.resultJson)) } : null,
      running: false,
    },
  };
  return { job, cp, current, row, payload, task };
}

export async function publishedRead(tx: Tx, row: PersonalDeviceRead, scope: Scope) {
  const grant = grantFrom(row);
  if (!grant || !sameScope(scope, grant.scope)) return null;
  const task = await tx.personalRuntimeTask.findFirst({ where: { ...scope, id: grant.taskId, state: 'completed' } });
  const cp = task && persistedCheckpoint(task);
  const snapshot = cp?.action?.jobId ? await jobSnapshot(tx, cp.action.jobId) : null;
  if (!snapshot || snapshot.row.id !== row.id || checkPublishedReadGrant(grant, snapshot.current.authorization).kind !== 'allowed') return null;
  const outcome = snapshot.current.job.receipt?.outcome;
  return outcome?.kind === 'ok' && safeReadOutcome(outcome, grant.selection) ? outcome.value : null;
}
