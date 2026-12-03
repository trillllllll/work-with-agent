import { z } from 'zod';
import { ModelAdapter } from '../../agent.js';
import { DomainError } from '../../domain/task.js';
import { personalStore as db } from '../../infrastructure/prisma.js';
import { assertPersonalContextCurrent, buildPersonalContext, PersonalContextError } from '../context/index.js';
import { advanceDevice, createReadNodeAdapter, devicePorts, publication, readTarget } from '../authorization/production.js';
import { proposeBranch } from '../chat-intent.js';
import { deviceIntent } from '../device-intent.js';
import { contextInput, personalContextReads } from '../context/production.js';
import { currentOwnerTimeline } from '../store.js';
import type { AdvanceOutcome, Scope } from './contracts.js';
import { PersonalRuntime, type RuntimePorts } from './runtime.js';
import { workspaceExecutionRole, type ProcessWork } from './worker.js';

const checkResult = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('silent') }).strict(),
  z.object({ kind: z.literal('notify'), text: z.string().trim().min(1).max(8000) }).strict(),
]);

export function createPersonalIntegration(
  model = new ModelAdapter(),
  ports: Partial<RuntimePorts> = {},
) {
  const role = ports.role ?? workspaceExecutionRole;
  const clock = () => ports.clock?.now() ?? new Date().toISOString();
  const runtime: PersonalRuntime = new PersonalRuntime(db, {
    role,
    ...devicePorts(() => runtime),
    validateSources: (tx, work, _next, refs, now) => {
      const input = contextInput(work);
      const reads = personalContextReads(tx, undefined, {
        currentTaskSources: async () => (await publication(tx, work.checkpoint, now))?.kind === 'allowed',
      });
      return reads.sourcesStillCurrent(input, refs);
    },
    ...ports,
  });

  const process: ProcessWork = async (claimed, signal) => {
    const { scope, taskId, revision } = claimed.checkpoint;
    const inspected = await runtime.inspectWork(scope, taskId, revision, claimed.run.leaseEpoch);
    let { work } = inspected;
    const intent = 'intent' in inspected ? inspected.intent : undefined;
    if ('input' in inspected && inspected.input?.kind === 'fact') return { state: 'completed', nextStage: 'settle' };
    if (intent?.kind === 'remind') return {
      state: 'completed', nextStage: 'settle', output: { kind: 'notify', text: intent.text, sourceRefs: [] },
    };
    const jobInput = 'input' in inspected ? inspected.input : undefined;
    const target = readTarget(jobInput, intent);
    const selection = jobInput && ('selection' in jobInput) ? jobInput.selection
      : intent?.kind === 'check' ? deviceIntent(intent.question)?.selection : undefined;
    if (target && work.checkpoint.originSeq === null) {
      work = { ...work, checkpoint: await runtime.materializeOrigin(scope, taskId, revision, claimed.run.leaseEpoch) };
    }
    const isReceipt = work.event.kind === 'device.receipt';
    if (target || work.event.kind.startsWith('device.') || work.event.kind === 'approval.changed' || work.event.kind === 'wait.timeout') {
      const deviceOutcome = await db.$transaction(tx => advanceDevice(tx, work, clock(), target, selection));
      if (deviceOutcome) return deviceOutcome;
    }
    const pinned = isReceipt ? { ...work.checkpoint,
      sourceRefs: [...work.checkpoint.sourceRefs, { kind: 'personal_read' as const, id: String(work.checkpoint.originSeq) }],
    } : work.checkpoint;
    const input = contextInput(work, pinned);
    try {
      const selected = await model.personalTurn();
      const modelWindowTokens = selected.contextWindow;
      const modelSignal = isReceipt ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : signal;
      const reads = (tx: Parameters<typeof personalContextReads>[0]) => personalContextReads(tx, modelWindowTokens, {
        scheduleCheck: intent?.kind === 'check' && !isReceipt,
        currentTaskSources: async () => (await publication(tx, work.checkpoint, clock()))?.kind === 'allowed',
        async readTaskSources() {
          const result = await publication(tx, work.checkpoint, clock());
          const action = work.checkpoint.action;
          const seq = work.checkpoint.originSeq;
          return result?.kind === 'allowed' && result.outcome.kind === 'ok' && action && seq !== null ? [
            { scope, taskId, seq, ref: { kind: 'personal_read', id: String(seq) },
              content: result.outcome.value, dependencies: [], action, visibleAt: work.event.acceptedAt },
          ] : [];
        },
      });
      const context = await db.$transaction(tx => buildPersonalContext(input, reads(tx)));
      if (isReceipt && !context.sourceRefs.some(ref => ref.kind === 'personal_read')) {
        throw new DomainError('PERSONAL_SOURCE_CHANGED', '回执来源已变化', 409);
      }
      await db.$transaction(tx => assertPersonalContextCurrent(input, context, reads(tx)));
      signal.throwIfAborted();
      if (input.mode === 'foreground' && 'interpretChat' in inspected && inspected.interpretChat) {
        const branch = await proposeBranch(context, selected.decide, signal);
        if (branch) {
          signal.throwIfAborted();
          work = await runtime.promoteBranch(work, branch, context.sourceRefs);
          const discovery = await db.$transaction(tx => advanceDevice(tx, work, clock(),
            { kind: 'project', name: branch.project, device: branch.device, question: inspected.turn.question }, { kind: 'branch' }));
          if (!discovery) throw new DomainError('PERSONAL_STATE_CHANGED', '设备读取状态已变化', 409);
          return discovery;
        }
        // Memory may have been corrected while the separate decision was in flight.
        await db.$transaction(tx => assertPersonalContextCurrent(input, context, reads(tx)));
        signal.throwIfAborted();
      }
      let raw = '';
      for await (const delta of selected.stream(context.messages, modelSignal, false, [], 'personal')) {
        if (delta.toolCalls?.length || delta.toolDelta) throw new DomainError('PERSONAL_UNSUPPORTED_TOOL', '模型返回了不支持的操作', 502);
        raw += delta.text ?? '';
        if (raw.length > 48_000) throw new DomainError('PERSONAL_REPLY_TOO_LONG', '模型回复超出长度限制', 502);
      }
      let outcome: AdvanceOutcome['output'];
      if (intent?.kind === 'check' && !isReceipt) {
        let value: unknown;
        try { value = JSON.parse(raw); } catch { /* Invalid model output. */ }
        const parsed = checkResult.safeParse(value);
        if (!parsed.success) throw new DomainError('PERSONAL_INVALID_CHECK_RESULT', '定时检查未返回有效结果', 502);
        outcome = parsed.data.kind === 'silent' ? { kind: 'silent', reasonCode: 'NO_CHANGE' }
          : { kind: 'notify', text: parsed.data.text, sourceRefs: context.sourceRefs };
      } else {
        if (!raw.trim()) throw new DomainError('PERSONAL_EMPTY_REPLY', '模型未返回正文', 502);
        outcome = { kind: isReceipt ? 'notify' : 'reply', text: raw, sourceRefs: context.sourceRefs };
      }
      return { state: 'completed', nextStage: 'settle', output: outcome };
    } catch (error) {
      if (isReceipt && !signal.aborted) {
        const current = await db.$transaction(tx => publication(tx, work.checkpoint, clock()));
        if (current?.kind === 'allowed' && current.outcome.kind === 'ok') {
          return { state: 'completed', nextStage: 'settle', output: {
            kind: 'notify', text: current.outcome.value.trim() ? current.outcome.value : '电脑已完成本次读取。',
            sourceRefs: [{ kind: 'personal_read', id: String(work.checkpoint.originSeq) }],
          } };
        }
      }
      if (error instanceof PersonalContextError) throw new DomainError(error.code, error.message, 409);
      throw error;
    }
  };
  return { runtime, process, clock, node: createReadNodeAdapter(runtime, role, clock) };
}

export const personalIntegration = createPersonalIntegration();

export async function personalWorkerScopes(): Promise<Scope[]> {
  return db.$transaction(async tx => {
    const line = await currentOwnerTimeline(tx);
    if (!line) return [];
    const { ownerId, workspaceId, id } = await tx.personalTimeline.findUniqueOrThrow({ where: { id: line.id } });
    return [{ ownerId, workspaceId, timelineId: id }];
  });
}
