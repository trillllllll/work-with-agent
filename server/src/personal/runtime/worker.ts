import { coordinatorWork, coordinatorWorkPaused } from '../../application/coordinator-work.js';
import { activeSyncBinding } from '../../application/sync-replica.js';
import { runtimeEnv } from '../../shared/runtime-env.js';
import { DomainError } from '../../domain/task.js';
import { executionRole } from './authority.js';
import type { AdvanceOutcome, ClaimedWork, Scope } from './contracts.js';
import type { PersonalRuntime } from './runtime.js';

export const workspaceExecutionRole = () => executionRole({
  bound: Boolean(activeSyncBinding()), disabled: runtimeEnv('COORDINATOR_DISABLED') === '1', paused: coordinatorWorkPaused(),
});

export type ProcessWork = (work: ClaimedWork, signal: AbortSignal) => Promise<AdvanceOutcome>;

export async function runPersonalWork(runtime: PersonalRuntime, scope: Scope, process: ProcessWork, budgetMs: number) {
  const work = await runtime.claimNext(scope);
  if (!work) return false;
  const { taskId, revision } = work.checkpoint;
  const { leaseEpoch } = work.run;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new DomainError('MODEL_TIMEOUT', '模型运行超时', 504)), budgetMs);
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  try {
    const outcome = await Promise.race([process(work, controller.signal), deadline]);
    controller.signal.throwIfAborted();
    await runtime.advance(scope, taskId, revision, leaseEpoch, outcome);
  } catch (error) {
    const reason = error instanceof DomainError ? error.code : 'PERSONAL_RUN_FAILED';
    if (reason === 'PERSONAL_LEASE_LOST' || reason === 'PERSONAL_COORDINATOR_UNAVAILABLE') throw error;
    if (reason === 'PERSONAL_SCHEDULE_CANCELLED' && !work.checkpoint.action?.jobId) {
      await runtime.advance(scope, taskId, revision, leaseEpoch, {
        state: 'cancelled', nextStage: 'settle', reasonCode: 'SCHEDULE_CANCELLED',
      });
    } else await runtime.retry(scope, taskId, revision, leaseEpoch, reason);
  } finally {
    clearTimeout(timeout);
  }
  return true;
}

// Start only once model, context, and node adapters have been wired. The
// resolver must return authenticated local authority scopes using contract V2.
export function startPersonalWorker(options: {
  runtime: PersonalRuntime;
  scopes: () => Promise<Scope[]>;
  process: ProcessWork;
  onError: (code: string) => void;
  intervalMs?: number;
  budgetMs?: number;
}) {
  let running = false;
  const timer = setInterval(() => {
    if (running || workspaceExecutionRole() !== 'coordinator') return;
    running = true;
    void coordinatorWork(async () => {
      for (const scope of await options.scopes()) {
        if (workspaceExecutionRole() !== 'coordinator') break;
        await options.runtime.tick(scope);
        await runPersonalWork(options.runtime, scope, options.process, options.budgetMs ?? 20_000);
      }
    }).catch(error => options.onError(error instanceof DomainError ? error.code : 'PERSONAL_WORKER_ERROR'))
      .finally(() => { running = false; });
  }, options.intervalMs ?? 500);
  timer.unref();
  return () => clearInterval(timer);
}
