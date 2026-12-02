import { z } from 'zod';
import { selectDirectory } from '../application/harness-directories.js';
import { personalStore as db } from '../infrastructure/prisma.js';
import { selectionSchema } from '../node-agent/personal-read.js';
import { missing, now } from './store.js';
import { assertRuntimeWrite } from './runtime/authority.js';
import type { Scope } from './runtime/contracts.js';
import { clearReadProjection } from './runtime/projection.js';
import { workspaceExecutionRole } from './runtime/worker.js';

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
export function selectPersonalDirectory(scope: Scope, raw: unknown) {
  return selectDirectory(raw, async (tx, nodeId, directory) => {
    await assertRuntimeWrite(tx, scope, workspaceExecutionRole);
    const { timelineId } = scope;
    const key = { timelineId, nodeId, path: directory.path };
    return tx.personalProjectDirectory.upsert({
      where: { timelineId_nodeId_path: key },
      create: { ...key, name: directory.name },
      update: { name: directory.name },
    });
  });
}

export const chooseInput = z.union([
  z.object({ nodeId: z.string().min(1), locationId: z.string().min(1) }).strict(),
  z.object({ cancel: z.literal(true) }).strict(),
]);

export async function revokeHistoricalRead(scope: Scope, seq: number) {
  const { timelineId } = scope;
  await db.$transaction(async (tx) => {
    await assertRuntimeWrite(tx, scope, workspaceExecutionRole);
    const updated = await tx.personalDeviceRead.updateMany({
      where: { timelineId, seq, runtimeTaskId: null },
      data: { status: 'revoked' },
    });
    if (!updated.count) throw missing();
    await clearReadProjection(tx, { scope, originSeq: seq }, now());
    await tx.personalTurn.update({
      where: { seq },
      data: { status: 'revoked', answer: '', error: '已撤销', updatedAt: now() },
    });
  });
  return {};
}
