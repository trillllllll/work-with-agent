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

export const PERSONAL_CONTRACT = 2;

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
  const authority = await tx.personalRuntimeAuthority.upsert({
    where: { workspaceId: scope.workspaceId },
    create: { workspaceId: scope.workspaceId, contractVersion: PERSONAL_CONTRACT },
    update: { workspaceId: scope.workspaceId },
  });
  await assertScope(tx, scope);
  if (authority.contractVersion !== PERSONAL_CONTRACT) throw runtimeConflict('PERSONAL_CONTRACT_MISMATCH');
}
