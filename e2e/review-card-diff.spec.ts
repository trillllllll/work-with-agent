import { test, expect, type APIRequestContext, type Locator, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// 一条真实原子提议：已有任务计划时间 14:00–15:00 → 19:00–20:00，同时在它下面新建子任务。
const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const composerBox = '向 AI 提问';
const request = '把安排核验改到19点并补一个子任务';
const childTitle = '核验子任务';

async function seed(client: APIRequestContext) {
  const response = await client.post(`${api}/api/tasks`, { data: { title: '安排核验', dueDate: '2026-10-15', scheduledStart: '2026-10-15T14:00', scheduledEnd: '2026-10-15T15:00' } });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data as { id: string };
}

async function ask(page: Page, message: string) {
  const box = page.getByRole('textbox', { name: composerBox });
  if (!(await box.isVisible())) await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click({ timeout: 5_000 }).catch(() => undefined);
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(message);
  await page.getByRole('button', { name: '发送', exact: true }).click();
}

async function pendingCard(page: Page) {
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('data-state', 'pending');
  return card;
}

/** The parent appears once with its own field diff; the new child sits in its children list. */
async function expectTwoChanges(card: Locator, parentId: string, tone: { update: string; create: string }) {
  const changes = card.getByTestId('review-changes');
  const parent = changes.locator(`:scope > li.review-change[data-entity-id="${parentId}"]`);
  await expect(parent).toHaveCount(1);
  await expect(parent).toHaveAttribute('data-op', 'update');
  await expect(parent.locator(':scope > .review-change-head .review-op')).toHaveText(tone.update);
  const start = parent.locator(':scope > .review-fields [data-field="scheduledStart"]');
  await expect(start.locator('[data-side="before"]')).toHaveText('2026-10-15 14:00');
  await expect(start.locator('[data-side="after"]')).toHaveText('2026-10-15 19:00');
  const end = parent.locator(':scope > .review-fields [data-field="scheduledEnd"]');
  await expect(end.locator('[data-side="before"]')).toHaveText('2026-10-15 15:00');
  await expect(end.locator('[data-side="after"]')).toHaveText('2026-10-15 20:00');
  const child = parent.locator(':scope > .review-change-children > li.review-change');
  await expect(child).toHaveCount(1);
  await expect(child).toHaveAttribute('data-op', 'create');
  await expect(child.locator('.review-change-title')).toHaveText(childTitle);
  await expect(child.locator('.review-op')).toHaveText(tone.create);
  // The original task is listed exactly once and no field claims completion.
  await expect(changes.locator('.review-change-title', { hasText: '安排核验' })).toHaveCount(1);
  await expect(parent.locator(':scope > .review-fields [data-field="status"]')).toHaveCount(0);
  await expect(changes.locator('[data-field="completedAt"]')).toHaveCount(0);
  await expect(child.locator('[data-field="status"] [data-side="after"]')).toHaveText('待办');
}

async function expectFits(page: Page, card: Locator) {
  expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test.beforeEach(async ({ page, request: client }) => {
  await resetE2eDatabase();
  const saved = await client.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'e2e-key' } });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.addInitScript(() => {
    localStorage.setItem('dovun.theme', 'light');
    (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true;
  });
});
test.afterAll(() => e2eDatabase.$disconnect());

test('改计划时间和新建子任务在同一张卡里可辨，确认只改计划时间', async ({ page, request: client }) => {
  const task = await seed(client);
  await page.goto('/#/inbox');
  await ask(page, request);
  const card = await pendingCard(page);
  await expectTwoChanges(card, task.id, { update: '将修改', create: '将新建' });
  await expect(card.getByTestId('review-counts')).toContainText('新建 1');
  await expect(card.getByTestId('review-counts')).toContainText('修改 1');
  await expect(card.getByRole('status')).toContainText('等待确认');
  await expect(card.getByText('已修改')).toHaveCount(0);
  // v2 decision row in the work assistant: 确认修改 · 取消 · 更多提议操作 (adjust and re-preview inside).
  await expect(card.locator('.task-batch-actions button')).toHaveCount(3);
  await expect(card.locator('.task-batch-actions button').first()).toHaveText('确认修改');
  await expectFits(page, card);
  // Preview writes nothing.
  expect(await e2eDatabase.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ scheduledStart: '2026-10-15T14:00', scheduledEnd: '2026-10-15T15:00' });
  expect(await e2eDatabase.task.count({ where: { parentId: task.id } })).toBe(0);

  await card.getByRole('button', { name: '确认修改', exact: true }).click();
  await expect(card).toHaveAttribute('data-state', 'executed');
  await expect(card.getByRole('status')).toContainText('已修改');
  await card.getByRole('button', { name: '查看结果', exact: true }).click();
  await expectTwoChanges(card, task.id, { update: '已修改', create: '已新建' });

  const stored = await e2eDatabase.task.findUniqueOrThrow({ where: { id: task.id } });
  expect(stored).toMatchObject({ scheduledStart: '2026-10-15T19:00', scheduledEnd: '2026-10-15T20:00', status: 'todo', completedAt: null });
  const children = await e2eDatabase.task.findMany({ where: { parentId: task.id } });
  expect(children.map((item) => ({ title: item.title, status: item.status, completedAt: item.completedAt }))).toEqual([{ title: childTitle, status: 'todo', completedAt: null }]);
});

test('取消同一提议，计划时间和子任务都不落库', async ({ page, request: client }) => {
  const task = await seed(client);
  await page.goto('/#/inbox');
  await ask(page, request);
  const card = await pendingCard(page);
  await card.getByRole('button', { name: '取消', exact: true }).click();
  await expect(card).toHaveAttribute('data-state', 'rejected');
  await expect(card.getByRole('status')).toContainText('已取消，未修改数据');
  await expectTwoChanges(card, task.id, { update: '未修改', create: '未新建' });
  const stored = await e2eDatabase.task.findUniqueOrThrow({ where: { id: task.id } });
  expect(stored).toMatchObject({ scheduledStart: '2026-10-15T14:00', scheduledEnd: '2026-10-15T15:00', status: 'todo', completedAt: null });
  expect(await e2eDatabase.task.count({ where: { title: childTitle } })).toBe(0);
});

test('窄屏到桌面：字段名和值随卡宽换列，原值先于新值，不横向溢出', async ({ page, isMobile, request: client }) => {
  test.skip(Boolean(isMobile), '宽度由视口覆盖，手机项目跑上面两条');
  const task = await seed(client);
  await page.goto('/#/inbox');
  await ask(page, request);
  const card = await pendingCard(page);
  const start = card.locator(`[data-entity-id="${task.id}"] > .review-fields [data-field="scheduledStart"]`);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(card).toBeVisible();
    await expectFits(page, card);
    await expect.poll(async () => start.evaluate((el) => {
      const host = el.closest('.task-batch-card');
      const label = el.querySelector('.review-field-label')?.getBoundingClientRect();
      const values = el.querySelector('.review-field-values')?.getBoundingClientRect();
      const before = el.querySelector('[data-side="before"]')?.getBoundingClientRect();
      const after = el.querySelector('[data-side="after"]')?.getBoundingClientRect();
      if (!host || !label || !values || !before || !after || label.height < 8 || before.height < 8) return 'pending';
      const style = getComputedStyle(host);
      const inner = host.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      if (after.y < before.y - 8 || (Math.abs(after.y - before.y) < 8 && after.x <= before.x)) return `value order ${Math.round(inner)}`;
      if (inner >= 480) return values.x > label.x + 40 && Math.abs(values.y - label.y) < 8 ? 'ok' : `wide ${Math.round(inner)}`;
      return values.y > label.y + 8 && Math.abs(values.x - label.x) < 8 ? 'ok' : `narrow ${Math.round(inner)}`;
    })).toBe('ok');
    if (width < 480) expect((await card.getByRole('button', { name: '确认修改', exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
});
