import type { Prisma, PrismaClient } from '@prisma/client';
import { DomainError } from '../../domain/task.js';
import type { Scope } from './contracts.js';

export const activeTaskStates = ['ready', 'running', 'waiting', 'reconciling'];
export const runtimeMissing = () => new DomainError('NOT_FOUND', '记录不存在', 404);
export const runtimeConflict = (code = 'PERSONAL_STATE_CHANGED') =>
  new DomainError(code, '个人助手状态已变化，请刷新后重试', 409);

export type AuthorityRole = 'coordinator' | 'replica' | 'disabled';
export type ExecutionRole = () => AuthorityRole;
export const executionRole = (state: { bound: boolean; disabled: boolean; paused?: boolean }): AuthorityRole => {
  if (state.disabled || state.paused) return 'disabled';
  return state.bound ? 'replica' : 'coordinator';
};
export function assertCoordinator(role: ExecutionRole) {
  if (role() !== 'coordinator') throw runtimeConflict('PERSONAL_COORDINATOR_UNAVAILABLE');
}

type Storage = Prisma.TransactionClient | PrismaClient;

export async function assertScope(db: Storage, scope: Scope) {
  const workspace = await db.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  if (workspace?.workspaceId !== scope.workspaceId) throw runtimeMissing();
  if (!await db.personalTimeline.findFirst({ where: { id: scope.timelineId, ownerId: scope.ownerId, workspaceId: scope.workspaceId } })) {
    throw runtimeMissing();
  }
}

export async function contractVersion(db: Storage, workspaceId: string): Promise<1 | 2> {
  const authority = await db.personalRuntimeAuthority.findUnique({ where: { workspaceId } });
  if (!authority || authority.contractVersion === 1) return 1;
  if (authority.contractVersion === 2) return 2;
  throw runtimeConflict('PERSONAL_CONTRACT_MISMATCH');
}

export async function assertRebindable(db: Storage, workspaceId: string) {
  if (await db.personalRuntimeTask.count({ where: { workspaceId, state: { in: activeTaskStates } } })
    || await db.personalSchedule.count({ where: { workspaceId, status: 'active' } })
    || await db.personalInbox.count({ where: { workspaceId, status: { in: ['pending', 'leased'] } } })) {
    throw runtimeConflict('PERSONAL_EXECUTION_ACTIVE');
  }
}

export async function assertRuntimeWrite(tx: Prisma.TransactionClient, scope: Scope, role: ExecutionRole) {
  assertCoordinator(role);
  // Take the SQLite writer lock before reading state. Workers on different
  // connections then see the previous commit before selecting work.
  const authority = await tx.personalRuntimeAuthority.updateMany({
    where: { workspaceId: scope.workspaceId, contractVersion: 2 }, data: { contractVersion: 2 },
  });
  await assertScope(tx, scope);
  if (authority.count !== 1) throw runtimeConflict('PERSONAL_CONTRACT_MISMATCH');
}

export async function enableV2(db: PrismaClient, scope: Scope, role: ExecutionRole, now: string) {
  assertCoordinator(role);
  return db.$transaction(async tx => {
    // Integration must pause V1 ingress before the cutover; legacy callbacks
    // also need a version fence so a late provider response cannot overwrite it.
    await tx.personalRuntimeAuthority.upsert({
      where: { workspaceId: scope.workspaceId },
      create: { workspaceId: scope.workspaceId },
      update: { workspaceId: scope.workspaceId },
    });
    await assertScope(tx, scope);
    if (await contractVersion(tx, scope.workspaceId) === 2) return;
    const interrupted = await tx.personalDeviceRead.findMany({
      where: { timelineId: scope.timelineId, runtimeTaskId: null, status: { in: ['pending', 'awaiting_approval', 'dispatched'] } },
      select: { id: true, seq: true, status: true },
    });
    for (const read of interrupted) {
      const dispatched = read.status === 'dispatched';
      await tx.personalDeviceRead.update({ where: { id: read.id }, data: { status: dispatched ? 'unknown' : 'revoked' } });
      await tx.personalTurn.updateMany({
        where: { timelineId: scope.timelineId, seq: read.seq },
        data: { status: dispatched ? 'pending' : 'revoked', error: dispatched ? '执行结果未知' : '旧版读取已结束', updatedAt: now },
      });
    }
    await tx.personalTurn.updateMany({
      where: { timelineId: scope.timelineId, kind: 'device', status: 'choosing' },
      data: { status: 'revoked', deviceOptions: '', error: '旧版读取已结束', updatedAt: now },
    });
    await tx.personalTurn.updateMany({
      where: { timelineId: scope.timelineId, kind: 'chat', status: 'running' },
      data: { status: 'failed', answer: '', error: '旧版回复已中断', updatedAt: now },
    });
    assertCoordinator(role);
    await tx.personalRuntimeAuthority.update({
      where: { workspaceId: scope.workspaceId }, data: { contractVersion: 2 },
    });
  });
}
