import { assertRuntimeWrite, contractVersion } from './runtime/authority.js';
import { clearReadProjection } from './runtime/projection.js';
import type { Scope } from './runtime/contracts.js';
import { workspaceExecutionRole } from './runtime/worker.js';
import type { AgentNode, Prisma } from '@prisma/client';
import { posix, win32 } from 'node:path';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { personalStore as db } from '../infrastructure/prisma.js';
import { canBrowse, selectDirectory } from '../application/harness-directories.js';
import { isOnline } from '../application/orchestration/nodes.js';
import { PERSONAL_READ, selectionSchema, type Selection } from '../node-agent/personal-read.js';
import { acceptTurn, currentOwnerTimeline, missing, now, publicTurn } from './store.js';
import type { PersonalTurn } from '@prisma/client';
import type { DeviceIntent } from './device-intent.js';

export const deviceInput = z
  .object({
    requestKey: z.string().uuid(),
    nodeId: z.string().min(1),
    locationId: z.string().min(1),
    projectPath: z.string().min(1).max(4096),
    selection: selectionSchema,
    question: z.string().trim().min(1).max(2000),
  })
  .strict();
export function selectPersonalDirectory(timelineId: string, raw: unknown, scope?: Scope) {
  return selectDirectory(raw, async (tx, nodeId, directory) => {
    if ((await currentOwnerTimeline(tx))?.id !== timelineId) throw missing();
    if (scope) await assertRuntimeWrite(tx, scope, workspaceExecutionRole);
    const key = { timelineId, nodeId, path: directory.path };
    return tx.personalProjectDirectory.upsert({
      where: { timelineId_nodeId_path: key },
      create: { ...key, name: directory.name },
      update: { name: directory.name },
    });
  });
}

async function project(tx: Prisma.TransactionClient, timelineId: string, nodeId: string, id: string) {
  const personal = await tx.personalProjectDirectory.findFirst({ where: { id, nodeId, timelineId } });
  if (personal) return { root: personal.path, name: personal.name };
  const verified = await tx.projectLocation.findFirst({
    where: { id, nodeId, status: 'verified', project: { archivedAt: null } },
    include: { project: { select: { name: true } } },
  });
  if (verified)
    return {
      root: z.string().min(1).parse(JSON.parse(verified.fingerprintJson).toplevel),
      name: verified.project.name,
    };
  const selected = await tx.harnessDirectory.findFirst({ where: { id, nodeId } });
  if (!selected) throw missing();
  return { root: selected.path, name: selected.name };
}
export async function projects(timelineId: string, tx: Prisma.TransactionClient = db) {
  const nodes = await tx.agentNode.findMany({
    where: { status: 'active', deletedAt: null },
    select: { id: true, name: true, status: true, lastSeenAt: true, capabilitiesJson: true },
  });
  const [locations, dirs, personal] = await Promise.all([
    tx.projectLocation.findMany({
      where: { status: 'verified', project: { archivedAt: null } },
      include: { project: true },
    }),
    tx.harnessDirectory.findMany(),
    tx.personalProjectDirectory.findMany({ where: { timelineId } }),
  ]);
  const items = nodes.flatMap((node) =>
    [
      ...locations
        .filter((p) => p.nodeId === node.id)
        .map((p) => ({
          id: p.id,
          name: p.project.name,
          path: JSON.parse(p.fingerprintJson).toplevel as string,
        })),
      ...dirs.filter((p) => p.nodeId === node.id).map((p) => ({ id: p.id, name: p.name, path: p.path })),
      ...personal.filter((p) => p.nodeId === node.id && !dirs.some((d) => d.nodeId === p.nodeId && d.path === p.path))
        .map((p) => ({ id: p.id, name: p.name, path: p.path })),
    ].map((p) => ({
      ...p,
      nodeId: node.id,
      computer: node.name,
      online: isOnline(node),
      supported: canReadProject(node, p.path),
    })),
  );
  return {
    items,
    computers: nodes.map((node) => ({
      id: node.id,
      name: node.name,
      online: isOnline(node),
      canBrowse: canBrowse(node) && JSON.parse(node.capabilitiesJson).personalRead === PERSONAL_READ,
    })),
  };
}
export async function requestRead(timelineId: string, input: z.infer<typeof deviceInput>) {
  return db.$transaction(async (tx) => {
    if ((await currentOwnerTimeline(tx))?.id !== timelineId) throw missing();
    const { row, fresh } = await acceptTurn(
      tx,
      timelineId,
      input.requestKey,
      'device',
      input.question,
      input,
    );
    if (!fresh) return publicTurn(row);
    const selected = await project(tx, timelineId, input.nodeId, input.locationId);
    if (selected.root !== input.projectPath)
      throw new DomainError('PROJECT_CHANGED', '项目已变更，请重新授权', 409);
    return publicTurn(await offer(tx, row, {
      id: input.locationId, nodeId: input.nodeId, path: selected.root, name: selected.name,
    }, input.selection));
  });
}
const decisionDeadline = () => new Date(Date.now() + 60_000).toISOString();
type ProjectChoice = { id: string; nodeId: string; path: string; name: string; computer: string };
export type DeviceOptions = { candidates: ProjectChoice[]; expiresAt: string; selection: Selection };

function canReadProject(node: Pick<AgentNode, 'capabilitiesJson'>, path: string) {
  const { personalRead, allowedRoots } = JSON.parse(node.capabilitiesJson);
  if (personalRead !== PERSONAL_READ || !Array.isArray(allowedRoots) || /^[\\/]{2}/.test(path)) return false;
  const style = /^[a-z]:[\\/]/i.test(path) ? win32 : posix;
  return style.isAbsolute(path) && allowedRoots.some((root) => {
    if (typeof root !== 'string' || !style.isAbsolute(root) || /^[\\/]{2}/.test(root)) return false;
    const relative = style.relative(root, path);
    return relative !== '..' && !relative.startsWith('..' + style.sep) && !style.isAbsolute(relative);
  });
}

async function eligibleNode(tx: Prisma.TransactionClient, id: string, tokenHash?: string) {
  const node = await tx.agentNode.findFirst({
    where: { id, status: 'active', deletedAt: null, tokenHash },
  });
  return node && isOnline(node) && JSON.parse(node.capabilitiesJson).personalRead === PERSONAL_READ
    ? node
    : null;
}
async function settle(tx: Prisma.TransactionClient, seq: number, result: { status: string; error?: string }) {
  return tx.personalTurn.update({
    where: { seq },
    data: { status: result.status, error: result.error ?? '', deviceOptions: '', updatedAt: now() },
  });
}
async function offer(tx: Prisma.TransactionClient, row: PersonalTurn, choice: Omit<ProjectChoice, 'computer'>, selection: Selection) {
  const { timelineId, seq } = row;
  const node = await eligibleNode(tx, choice.nodeId);
  if (!node || !canReadProject(node, choice.path))
    return settle(tx, seq, { status: 'failed', error: '电脑离线或暂不支持该读取。' });
  const current = await project(tx, timelineId, node.id, choice.id).catch(() => null);
  if (current?.root !== choice.path || current.name !== choice.name)
    return settle(tx, seq, { status: 'failed', error: '项目已变更，请重新申请读取。' });
  await tx.personalDeviceRead.create({
    data: {
      timelineId, seq, nodeId: node.id, tokenHash: node.tokenHash, locationId: choice.id, projectRoot: choice.path,
      selection: JSON.stringify({ operation: selection, nodeName: node.name, projectName: choice.name }),
      status: 'awaiting_approval',
      expiresAt: decisionDeadline(),
    },
  });
  return settle(tx, seq, { status: 'awaiting_approval' });
}

export async function discoverRead(timelineId: string, requestKey: string, question: string, intent: DeviceIntent) {
  return db.$transaction(async (tx) => {
    if ((await currentOwnerTimeline(tx))?.id !== timelineId) throw missing();
    const { row, fresh } = await acceptTurn(tx, timelineId, requestKey, 'device', question, intent);
    if (!fresh) return publicTurn(row);
    const catalog = await projects(timelineId, tx);
    const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
    const target = normalize(intent.project);
    const matching = catalog.items.filter((item) =>
      [item.name, item.path.split(/[\\/]/).filter(Boolean).at(-1)].some((name) => name && normalize(name) === target),
    );
    const seen = new Set<string>();
    const candidates = matching.filter((item) => {
      const key = JSON.stringify([item.nodeId, item.path]);
      if (!item.online || !item.supported || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!candidates.length) {
      const offline = !catalog.computers.some((computer) => computer.online)
        || (matching.length > 0 && !matching.some((item) => item.online));
      return publicTurn(await settle(tx, row.seq, {
        status: 'failed',
        error: !catalog.computers.length ? '没有已配对的电脑。'
          : offline ? '可查询该项目的电脑目前离线。'
            : '在线电脑上没有可供本次读取的已授权项目，或执行器暂不支持该读取。',
      }));
    }
    if (candidates.length === 1) return publicTurn(await offer(tx, row, candidates[0], intent.selection));
    const options: DeviceOptions = { candidates, selection: intent.selection, expiresAt: decisionDeadline() };
    return publicTurn(await tx.personalTurn.update({
      where: { seq: row.seq }, data: { status: 'choosing', deviceOptions: JSON.stringify(options) },
    }));
  });
}

export const chooseInput = z.union([
  z.object({ nodeId: z.string().min(1), locationId: z.string().min(1) }).strict(),
  z.object({ cancel: z.literal(true) }).strict(),
]);
export async function chooseRead(timelineId: string, seq: number, choice: z.infer<typeof chooseInput>) {
  return db.$transaction(async (tx) => {
    if ((await currentOwnerTimeline(tx))?.id !== timelineId) throw missing();
    const row = await tx.personalTurn.findFirst({ where: { timelineId, seq, kind: 'device', status: 'choosing' } });
    if (!row) throw missing();
    const options: DeviceOptions = JSON.parse(row.deviceOptions);
    if (options.expiresAt <= now()) return publicTurn(await settle(tx, seq, { status: 'failed', error: '选择已过期。' }));
    if ('cancel' in choice) return publicTurn(await settle(tx, seq, { status: 'revoked', error: '已取消选择。' }));
    const candidate = options.candidates.find((item) => item.id === choice.locationId && item.nodeId === choice.nodeId);
    if (!candidate) throw missing();
    return publicTurn(await offer(tx, row, candidate, options.selection));
  });
}

export const decisionInput = z.object({ approvalId: z.string().min(1), approve: z.boolean() }).strict();
export async function decideRead(timelineId: string, seq: number, input: z.infer<typeof decisionInput>) {
  return db.$transaction(async (tx) => {
    if ((await currentOwnerTimeline(tx))?.id !== timelineId) throw missing();
    const row = await tx.personalDeviceRead.findFirst({
      where: { id: input.approvalId, timelineId, seq, status: 'awaiting_approval' },
    });
    if (!row) throw missing();
    const node = input.approve && await eligibleNode(tx, row.nodeId, row.tokenHash);
    const validProject = node && await matchingProject(tx, row, node);
    const expired = row.expiresAt <= now();
    const status = expired ? 'expired' : !input.approve ? 'denied' : validProject ? 'pending' : 'revoked';
    await tx.personalDeviceRead.update({ where: { id: row.id }, data: { status } });
    return publicTurn(await settle(tx, seq, {
      status: status === 'pending' ? 'pending' : 'failed',
      error: expired ? '授权已过期' : !input.approve ? '已拒绝本次读取。'
        : !node ? '电脑离线、配对已变化或暂不支持该读取。'
          : !validProject ? '项目已变更，请重新申请读取。' : '',
    }));
  });
}

async function matchingProject(tx: Prisma.TransactionClient, row: {
  timelineId: string; nodeId: string; locationId: string; projectRoot: string; selection: string;
}, node: AgentNode) {
  if (!canReadProject(node, row.projectRoot)) return false;
  const selected = await project(tx, row.timelineId, row.nodeId, row.locationId).catch(() => null);
  return selected?.root === row.projectRoot && selected.name === JSON.parse(row.selection).projectName;
}
export async function nextRead(node: AgentNode) {
  return db.$transaction(async (tx) => {
    const line = await currentOwnerTimeline(tx);
    if (!line || await contractVersion(tx, line.workspaceId) !== 1 || !(await eligibleNode(tx, node.id, node.tokenHash))) return;
    const item = await tx.personalDeviceRead.findFirst({
      where: { timelineId: line.id, nodeId: node.id, tokenHash: node.tokenHash, status: 'pending', expiresAt: { gt: now() } },
      orderBy: { seq: 'asc' },
      select: { id: true },
    });
    return item?.id;
  });
}
export async function beginRead(node: AgentNode, id: string) {
  return db.$transaction(async (tx) => {
    const line = await currentOwnerTimeline(tx);
    const active = await eligibleNode(tx, node.id, node.tokenHash);
    if (!line || !active || await contractVersion(tx, line.workspaceId) !== 1) throw missing();
    const claimed = await tx.personalDeviceRead.updateMany({
      where: { id, timelineId: line.id, nodeId: node.id, tokenHash: node.tokenHash, status: 'pending', expiresAt: { gt: now() } },
      data: { status: 'dispatched' },
    });
    if (!claimed.count) throw missing();
    const row = await tx.personalDeviceRead.findUniqueOrThrow({ where: { id } });
    if (!(await matchingProject(tx, row, active))) {
      await tx.personalDeviceRead.update({ where: { id }, data: { status: 'revoked' } });
      await tx.personalTurn.update({
        where: { seq: row.seq },
        data: { status: 'revoked', error: '项目已变更，请重新授权', updatedAt: now() },
      });
      return null;
    }
    return {
      id,
      root: row.projectRoot,
      selection: selectionSchema.parse(JSON.parse(row.selection).operation),
    };
  });
}
export const reportSchema = z.union([
  z.object({ value: z.string().max(4096) }).strict(),
  z.object({ failed: z.literal(true) }).strict(),
]);
export async function finishRead(node: AgentNode, id: string, result: z.infer<typeof reportSchema>) {
  await db.$transaction(async (tx) => {
    const line = await currentOwnerTimeline(tx);
    if (!line || await contractVersion(tx, line.workspaceId) !== 1) throw missing();
    const row = await tx.personalDeviceRead.findFirst({
      where: {
        id,
        timelineId: line.id,
        nodeId: node.id,
        tokenHash: node.tokenHash,
        status: 'dispatched',
        expiresAt: { gt: now() },
      },
    });
    const active = await eligibleNode(tx, node.id, node.tokenHash);
    if (!row || !active || !(await matchingProject(tx, row, active)))
      throw missing();
    const selection = selectionSchema.parse(JSON.parse(row.selection).operation);
    const ok = 'value' in result;
    if (ok && (!result.value || Buffer.byteLength(result.value) > (selection.kind === 'text' ? selection.length : 4096)
      || (selection.kind === 'branch' && /[\r\n\x00-\x1f]/.test(result.value))))
      throw new DomainError('INVALID_RESULT', '结果超出授权范围', 400);
    const status = ok ? 'completed' : 'failed';
    await tx.personalDeviceRead.update({ where: { id }, data: { status } });
    await tx.personalTurn.update({
      where: { seq: row.seq },
      data: {
        status,
        answer: ok ? result.value : '',
        error: ok ? '' : '电脑未能完成授权读取',
        updatedAt: now(),
      },
    });
  });
  return {};
}
export async function revokeRead(timelineId: string, seq: number, scope?: Scope) {
  await db.$transaction(async (tx) => {
    if (scope) await assertRuntimeWrite(tx, scope, workspaceExecutionRole);
    const updated = await tx.personalDeviceRead.updateMany({
      where: { timelineId, seq, runtimeTaskId: null },
      data: { status: 'revoked' },
    });
    if (!updated.count) throw missing();
    if (scope) await clearReadProjection(tx, { scope, originSeq: seq }, now());
    await tx.personalTurn.update({
      where: { seq },
      data: { status: 'revoked', answer: '', error: '已撤销', updatedAt: now() },
    });
  });
  return {};
}
export async function expireReads(timelineId: string) {
  await db.$transaction(async (tx) => {
    const choosing = await tx.personalTurn.findMany({ where: { timelineId, runtimeTaskId: null, kind: 'device', status: 'choosing' } });
    for (const row of choosing) {
      if ((JSON.parse(row.deviceOptions) as DeviceOptions).expiresAt <= now())
        await settle(tx, row.seq, { status: 'failed', error: '选择已过期。' });
    }
    const expired = await tx.personalDeviceRead.findMany({
      where: { timelineId, runtimeTaskId: null, status: { in: ['awaiting_approval', 'pending', 'dispatched'] }, expiresAt: { lte: now() } },
      take: 40,
    });
    for (const item of expired) {
      await tx.personalDeviceRead.update({ where: { id: item.id }, data: { status: 'expired' } });
      await settle(tx, item.seq, {
        status: 'failed',
        error: item.status === 'dispatched' ? '回执未收到，执行结果未知' : '授权已过期',
      });
    }
    const queued = await tx.personalDeviceRead.findMany({ where: { timelineId, runtimeTaskId: null, status: 'pending' }, take: 40 });
    for (const item of queued) {
      const node = await eligibleNode(tx, item.nodeId, item.tokenHash);
      if (node && await matchingProject(tx, item, node)) continue;
      await tx.personalDeviceRead.update({ where: { id: item.id }, data: { status: 'revoked' } });
      await settle(tx, item.seq, {
        status: 'failed',
        error: node ? '项目已变更，请重新申请读取。' : '电脑离线、配对已变化或暂不支持该读取。',
      });
    }
  });
}
