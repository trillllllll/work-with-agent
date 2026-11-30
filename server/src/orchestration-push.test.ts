import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { prisma } from './infrastructure/prisma.js';
import { OrchestrationService, tickOrchestration } from './application/orchestration/service.js';
import { setOrchestratorModel, type OrchestratorModel } from './application/orchestration/planner.js';

const endpoint = 'https://push.example.test/orchestration-acceptance';
const created = { tasks: [] as string[], orchestrations: [] as string[] };
let previousModel: OrchestratorModel;
const send = vi.spyOn(webpush, 'sendNotification');

type ReviewGate = { entered: Promise<void>; completed: Promise<void>; markEntered: () => void; release: () => void };
let reviewGate: ReviewGate | null = null;
function holdFinalReview(): ReviewGate {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((done) => { markEntered = done; });
  const completed = new Promise<void>((done) => { release = done; });
  return { entered, completed, markEntered, release };
}

const model: OrchestratorModel = {
  async complete(messages) {
    if (reviewGate && messages.some((message) => message.content.includes('[编排最终验收]'))) {
      const gate = reviewGate;
      gate.markEntered();
      await gate.completed;
    }
    return { text: JSON.stringify({ satisfied: true, comment: '满足' }) };
  },
};

const at = () => new Date().toISOString();
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(10);
  }
  throw new Error('timeout');
}

/** A round whose only remaining work is the final review, so the next tick enters awaiting_acceptance. */
async function createCandidate(label: string) {
  const stamp = at();
  const main = await prisma.task.create({ data: { title: `SECRET-${label}-TASK-TITLE`, description: `SECRET-${label}-DESCRIPTION`, createdAt: stamp, updatedAt: stamp } });
  created.tasks.push(main.id);
  const sub = await prisma.task.create({ data: { title: `SECRET-${label}-SUBTASK`, description: `SECRET-${label}-SUB-DESCRIPTION`, parentId: main.id, createdAt: stamp, updatedAt: stamp } });
  created.tasks.push(sub.id);
  const row = await prisma.orchestration.create({ data: {
    taskId: main.id, round: 1, status: 'running', projectId: `push-test-${label}`,
    nodeId: 'push-test-node', repoPath: `/SECRET/${label}/repo`, integrationBranch: `SECRET-${label}-branch-r1`,
    integrationPath: `/SECRET/${label}/worktree`, baseCommit: 'base', integrationHead: 'head',
    planJson: JSON.stringify({ goalCriteria: 'done', steps: [{ taskId: sub.id, dependsOn: [], acceptanceCriteria: '', rationale: '' }] }),
    taskSnapshotJson: JSON.stringify({
      main: { id: main.id, title: main.title, description: main.description },
      subtasks: [{ id: sub.id, title: sub.title, description: sub.description, sortOrder: 0, revision: 1 }],
    }),
    grantJson: JSON.stringify({ provider: 'codex', maxParallel: 1, allowShell: false }),
    createdAt: stamp, updatedAt: stamp,
  } });
  created.orchestrations.push(row.id);
  await prisma.orchestrationStep.createMany({ data: [
    { orchestrationId: row.id, kind: 'setup', position: 0, status: 'succeeded', createdAt: stamp, updatedAt: stamp },
    { orchestrationId: row.id, kind: 'develop', subtaskId: sub.id, position: 1, status: 'succeeded', createdAt: stamp, updatedAt: stamp },
    { orchestrationId: row.id, kind: 'merge', subtaskId: sub.id, position: 2, status: 'succeeded', createdAt: stamp, updatedAt: stamp },
    { orchestrationId: row.id, kind: 'final', position: 3, status: 'pending', createdAt: stamp, updatedAt: stamp },
  ] });
  return { main, sub, row };
}

beforeAll(async () => {
  previousModel = setOrchestratorModel(model);
  send.mockResolvedValue({ statusCode: 201, body: '', headers: {} } as never);
  const stamp = at();
  await prisma.pushSubscription.upsert({
    where: { endpoint },
    create: { endpoint, p256dh: 'test-p256dh', auth: 'test-auth', label: 'test', timeZone: 'Asia/Shanghai', createdAt: stamp, lastUsedAt: stamp },
    update: { p256dh: 'test-p256dh', auth: 'test-auth' },
  });
});

afterAll(async () => {
  setOrchestratorModel(previousModel);
  send.mockRestore();
  await wait(50);
  await prisma.pushSubscription.deleteMany({ where: { endpoint } });
  await prisma.orchestrationEvent.deleteMany({ where: { orchestrationId: { in: created.orchestrations } } });
  await prisma.orchestrationStep.deleteMany({ where: { orchestrationId: { in: created.orchestrations } } });
  await prisma.orchestration.deleteMany({ where: { id: { in: created.orchestrations } } });
  await prisma.task.deleteMany({ where: { parentId: { in: created.tasks } } });
  await prisma.task.deleteMany({ where: { id: { in: created.tasks } } });
});

describe('orchestration acceptance Web Push', () => {
  it('notifies once with generic copy, no task text or paths, and only when the round enters awaiting_acceptance', async () => {
    send.mockClear();
    const { main, row } = await createCandidate('success');
    await tickOrchestration(row.id);
    await waitFor(() => send.mock.calls.length === 1);
    expect((await prisma.orchestration.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('awaiting_acceptance');

    const [, body, options] = send.mock.calls[0] as unknown as [unknown, string, { TTL: number }];
    const payload = JSON.parse(body) as { title: string; body: string; url: string; tag: string };
    expect(payload.title).toBe('Dovun · 编排待验收');
    expect(payload.body).toBe('有一轮编排已完成，等待验收。');
    expect(payload.url).toBe(`/#/runs?orchestration=${row.id}`);
    expect(options.TTL).toBe(3600);
    const shown = JSON.stringify(payload);
    for (const secret of ['SECRET-success-TASK-TITLE', 'SECRET-success-SUBTASK', 'SECRET-success-DESCRIPTION', '/SECRET/success/repo', 'SECRET-success-branch-r1']) {
      expect(shown).not.toContain(secret);
    }

    // Polling, listing, reading and re-ticking the same round must not notify again.
    const service = new OrchestrationService();
    await service.attention();
    await service.list(main.id);
    await service.get(row.id);
    await tickOrchestration(row.id);
    await tickOrchestration(row.id);
    await service.attention();
    await wait(150);
    expect(send.mock.calls.length).toBe(1);
  });

  it('keeps the committed awaiting_acceptance state when the push endpoint fails', async () => {
    send.mockClear();
    send.mockRejectedValueOnce(Object.assign(new Error('push unavailable'), { statusCode: 500 }) as never);
    const { row } = await createCandidate('failure');
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await tickOrchestration(row.id);
    await waitFor(() => send.mock.calls.length === 1);
    await wait(50);
    const saved = await prisma.orchestration.findUniqueOrThrow({ where: { id: row.id } });
    expect(saved.status).toBe('awaiting_acceptance');
    expect((await prisma.orchestrationStep.findFirstOrThrow({ where: { orchestrationId: row.id, kind: 'final' } })).status).toBe('succeeded');
    expect(await prisma.orchestrationEvent.count({ where: { orchestrationId: row.id, type: 'awaiting_acceptance' } })).toBe(1);
    expect(warned).toHaveBeenCalled();
    warned.mockRestore();
    expect(send.mock.calls.length).toBe(1);
  });

  it('does not overwrite a cancel that lands while the final review is waiting', async () => {
    send.mockClear();
    const { row } = await createCandidate('cancel-during-review');
    const gate = holdFinalReview();
    reviewGate = gate;
    try {
      const ticking = tickOrchestration(row.id);
      await gate.entered;
      const cancelled = await new OrchestrationService().cancel(row.id);
      expect(cancelled.status).toBe('cancelled');
      gate.release();
      await ticking;
      await wait(150);

      expect((await prisma.orchestration.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('cancelled');
      expect((await prisma.orchestrationStep.findFirstOrThrow({ where: { orchestrationId: row.id, kind: 'final' } })).status).toBe('pending');
      expect(await prisma.orchestrationEvent.count({ where: { orchestrationId: row.id, type: 'awaiting_acceptance' } })).toBe(0);
      expect(send).not.toHaveBeenCalled();
    } finally {
      reviewGate = null;
      gate.release();
    }
  });

  it('does not overwrite a pause that lands while the final review is waiting', async () => {
    send.mockClear();
    const { row } = await createCandidate('pause-during-review');
    const gate = holdFinalReview();
    reviewGate = gate;
    try {
      const ticking = tickOrchestration(row.id);
      await gate.entered;
      const paused = await new OrchestrationService().pause(row.id);
      expect(paused.status).toBe('paused');
      expect(paused.pauseReason).toBe('user_paused');
      gate.release();
      await ticking;
      await wait(150);

      expect((await prisma.orchestration.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('paused');
      expect((await prisma.orchestrationStep.findFirstOrThrow({ where: { orchestrationId: row.id, kind: 'final' } })).status).toBe('pending');
      expect(await prisma.orchestrationEvent.count({ where: { orchestrationId: row.id, type: 'awaiting_acceptance' } })).toBe(0);
      expect(send).not.toHaveBeenCalled();
    } finally {
      reviewGate = null;
      gate.release();
    }
  });

  it('moves a round to awaiting_acceptance exactly once when two ticks overlap', async () => {
    send.mockClear();
    const { row } = await createCandidate('overlapping-ticks');
    const gate = holdFinalReview();
    reviewGate = gate;
    try {
      const first = tickOrchestration(row.id);
      await gate.entered;
      const second = tickOrchestration(row.id);
      gate.release();
      await Promise.all([first, second]);
      await waitFor(() => send.mock.calls.length === 1);
      await wait(100);

      expect((await prisma.orchestration.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('awaiting_acceptance');
      expect((await prisma.orchestrationStep.findFirstOrThrow({ where: { orchestrationId: row.id, kind: 'final' } })).status).toBe('succeeded');
      expect(await prisma.orchestrationEvent.count({ where: { orchestrationId: row.id, type: 'awaiting_acceptance' } })).toBe(1);
      expect(send.mock.calls.length).toBe(1);
    } finally {
      reviewGate = null;
      gate.release();
    }
  });
});
