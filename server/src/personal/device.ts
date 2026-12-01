import type { AgentNode, Prisma } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { personalStore as db } from '../infrastructure/prisma.js';
import { canBrowse, selectDirectory } from '../application/harness-directories.js';
import { isOnline } from '../application/orchestration/nodes.js';
import { PERSONAL_READ, selectionSchema } from '../node-agent/personal-read.js';
import { acceptTurn, currentOwnerTimeline, missing, now, publicTurn } from './store.js';

export const deviceInput = z
  .object({
    requestKey: z.string().uuid(),
    nodeId: z.string().min(1),
    locationId: z.string().min(1),
    projectPath: z.string().min(1).max(4096),
    selection: selectionSchema,
    confirmed: z.literal(true),
    question: z.string().trim().min(1).max(2000),
  })
  .strict();
export function selectPersonalDirectory(timelineId: string, raw: unknown) {
  return selectDirectory(raw, async (tx, nodeId, directory) => {
    if ((await currentOwnerTimeline(tx))?.id !== timelineId) throw missing();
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
export async function projects(timelineId: string) {
  const nodes = await db.agentNode.findMany({
    where: { status: 'active', deletedAt: null },
    select: { id: true, name: true, status: true, lastSeenAt: true, capabilitiesJson: true },
  });
  const [locations, dirs, personal] = await Promise.all([
    db.projectLocation.findMany({
      where: { status: 'verified', project: { archivedAt: null } },
      include: { project: true },
    }),
    db.harnessDirectory.findMany(),
    db.personalProjectDirectory.findMany({ where: { timelineId } }),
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
      supported: JSON.parse(node.capabilitiesJson).personalRead === PERSONAL_READ,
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
    const node = await tx.agentNode.findFirst({
      where: { id: input.nodeId, status: 'active', deletedAt: null },
    });
    if (!node || !isOnline(node) || JSON.parse(node.capabilitiesJson).personalRead !== PERSONAL_READ) {
      return publicTurn(
        await tx.personalTurn.update({
          where: { seq: row.seq },
          data: { status: 'failed', error: '电脑离线或暂不支持该读取。' },
        }),
      );
    }
    const selected = await project(tx, timelineId, node.id, input.locationId);
    if (selected.root !== input.projectPath)
      throw new DomainError('PROJECT_CHANGED', '项目已变更，请重新授权', 409);
    await tx.personalDeviceRead.create({
      data: {
        timelineId,
        seq: row.seq,
        nodeId: node.id,
        tokenHash: node.tokenHash,
        locationId: input.locationId,
        projectRoot: selected.root,
        selection: JSON.stringify({
          operation: input.selection,
          nodeName: node.name,
          projectName: selected.name,
        }),
        status: 'pending',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      },
    });
    return publicTurn(row);
  });
}
function activeNode(tx: Prisma.TransactionClient, node: AgentNode) {
  return tx.agentNode.findFirst({
    where: { id: node.id, status: 'active', deletedAt: null, tokenHash: node.tokenHash },
    select: { id: true },
  });
}
export async function nextRead(node: AgentNode) {
  return db.$transaction(async (tx) => {
    const line = await currentOwnerTimeline(tx);
    if (!line) return;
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
    if (!line || !(await activeNode(tx, node))) throw missing();
    const claimed = await tx.personalDeviceRead.updateMany({
      where: { id, timelineId: line.id, nodeId: node.id, tokenHash: node.tokenHash, status: 'pending', expiresAt: { gt: now() } },
      data: { status: 'dispatched' },
    });
    if (!claimed.count) throw missing();
    const row = await tx.personalDeviceRead.findUniqueOrThrow({ where: { id } });
    const current = await project(tx, line.id, node.id, row.locationId).catch(() => null);
    if (current?.root !== row.projectRoot) {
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
    if (!line) throw missing();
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
    if (
      !row ||
      !(await activeNode(tx, node)) ||
      (await project(tx, line.id, node.id, row.locationId).catch(() => null))?.root !== row.projectRoot
    )
      throw missing();
    const selection = selectionSchema.parse(JSON.parse(row.selection).operation);
    const ok = 'value' in result;
    if (ok && Buffer.byteLength(result.value) > (selection.kind === 'text' ? selection.length : 4096))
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
export async function revokeRead(timelineId: string, seq: number) {
  await db.$transaction(async (tx) => {
    const updated = await tx.personalDeviceRead.updateMany({
      where: { timelineId, seq },
      data: { status: 'revoked' },
    });
    if (!updated.count) throw missing();
    await tx.personalTurn.update({
      where: { seq },
      data: { status: 'revoked', answer: '', error: '已撤销', updatedAt: now() },
    });
  });
  return {};
}
export async function expireReads(timelineId: string) {
  await db.$transaction(async (tx) => {
    const expired = await tx.personalDeviceRead.findMany({
      where: { timelineId, status: { in: ['pending', 'dispatched'] }, expiresAt: { lte: now() } },
      take: 40,
    });
    for (const item of expired) {
      await tx.personalDeviceRead.update({ where: { id: item.id }, data: { status: 'expired' } });
      await tx.personalTurn.update({
        where: { seq: item.seq },
        data: {
          status: 'failed',
          error: item.status === 'pending' ? '授权已过期' : '回执未收到，执行结果未知',
          updatedAt: now(),
        },
      });
    }
  });
}
