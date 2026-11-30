/**
 * Orchestration acceptance push navigation without a real push service.
 * The round is seeded directly; a service-worker message simulates an existing tab,
 * and a normal navigation to the same target simulates a cold-opened window.
 */
import { beforeAll, test, expect } from '@playwright/test';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const state: { taskId: string; orchestrationId: string } = { taskId: '', orchestrationId: '' };
const at = () => new Date().toISOString();

test.describe.configure({ mode: 'serial' });

beforeAll(async () => {
  await resetE2eDatabase();
  const main = await e2eDatabase.task.create({ data: { title: '推送验收任务', description: '模拟推送点击', createdAt: at(), updatedAt: at() } });
  const sub = await e2eDatabase.task.create({ data: { title: '推送子任务', description: '子任务', parentId: main.id, sortOrder: 0, createdAt: at(), updatedAt: at() } });
  const row = await e2eDatabase.orchestration.create({ data: {
    taskId: main.id, round: 1, status: 'awaiting_acceptance', projectId: 'push-e2e-project',
    integrationBranch: 'orch/push-e2e-r1', integrationHead: '0123456789abcdef', finalComment: '全部完成',
    planJson: JSON.stringify({ goalCriteria: '完成', steps: [{ taskId: sub.id, dependsOn: [], acceptanceCriteria: '', rationale: '' }] }),
    taskSnapshotJson: JSON.stringify({
      main: { id: main.id, title: main.title, description: main.description },
      subtasks: [{ id: sub.id, title: sub.title, description: sub.description, sortOrder: 0, revision: 1 }],
    }),
    grantJson: JSON.stringify({ provider: 'codex', maxParallel: 1, allowShell: false }),
    createdAt: at(), updatedAt: at(),
  } });
  await e2eDatabase.orchestrationStep.createMany({ data: [
    { orchestrationId: row.id, kind: 'setup', position: 0, status: 'succeeded', createdAt: at(), updatedAt: at() },
    { orchestrationId: row.id, kind: 'develop', subtaskId: sub.id, position: 1, status: 'succeeded', createdAt: at(), updatedAt: at() },
    { orchestrationId: row.id, kind: 'merge', subtaskId: sub.id, position: 2, status: 'succeeded', createdAt: at(), updatedAt: at() },
    { orchestrationId: row.id, kind: 'final', position: 3, status: 'succeeded', createdAt: at(), updatedAt: at() },
  ] });
  state.taskId = main.id;
  state.orchestrationId = row.id;
});

test('a service-worker message focuses the exact round in an already open task', async ({ page }) => {
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${state.taskId}`).getByRole('button', { name: '推送验收任务', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情' });
  await expect(detail).toBeVisible();
  await expect(page.getByRole('dialog', { name: '主控编排' })).toBeHidden();

  await page.evaluate((url) => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'dovun-push-open', url } }));
  }, `/#/runs?orchestration=${state.orchestrationId}`);

  const round = page.getByRole('dialog', { name: '主控编排' });
  await expect(round).toBeVisible();
  await expect(round.getByTestId('orchestration-accept')).toBeVisible();
  await expect(round.getByText('待验收', { exact: true })).toBeVisible();
});

test('a cold-opened notification URL opens the task and that round, then cleans the address', async ({ page }) => {
  await page.goto(`/#/runs?orchestration=${state.orchestrationId}`);
  const detail = page.getByRole('dialog', { name: '任务详情' });
  await expect(detail).toBeVisible();
  const round = page.getByRole('dialog', { name: '主控编排' });
  await expect(round).toBeVisible();
  await expect(round.getByTestId('orchestration-accept')).toBeVisible();
  await expect(page).toHaveURL(/#\/runs$/);
});

test('a foreign or protocol-relative target never opens a task', async ({ page }) => {
  await page.goto('/#/inbox');
  await expect(page.getByTestId(`task-row-${state.taskId}`)).toBeVisible();
  for (const url of ['https://evil.example/#/runs?orchestration=orch_123', '//evil.example/#/runs?orchestration=orch_123']) {
    await page.evaluate((target) => {
      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'dovun-push-open', url: target } }));
    }, url);
  }
  await expect(page.getByRole('dialog', { name: '任务详情' })).toBeHidden();
  await expect(page.getByRole('dialog', { name: '主控编排' })).toBeHidden();
});
