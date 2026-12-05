import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const taskId = 'plan-assistant-rail-task';
const taskTitle = '规划助手侧栏任务';
const taskWidthKey = 'dovun.plan.taskRailWidth';
const assistantWidthKey = 'dovun.assistant.railWidth';

test.use({ timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setSystemTime(new Date('2026-10-16T13:00:00+08:00'));
  await page.addInitScript(() => localStorage.setItem('dovun.plan.mode', 'day'));
  await e2eDatabase.task.create({ data: {
    id: taskId, title: taskTitle, dueDate: '2026-10-16',
    scheduledStart: '2026-10-16T14:00', scheduledEnd: '2026-10-16T15:00',
  } });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

const rail = (page: Page) => page.getByRole('complementary', { name: '工作区' });
const taskSeparator = (page: Page) => page.getByRole('separator', { name: '调整任务详情宽度' });
const assistantSeparator = (page: Page) => page.getByRole('separator', { name: '调整 AI 助手宽度' });
const width = (page: Page) => rail(page).evaluate(node => Math.round(node.getBoundingClientRect().width));
const stored = (page: Page, key: string) => page.evaluate(storageKey => localStorage.getItem(storageKey), key);

async function openPlan(page: Page) {
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
}

async function openAssistant(page: Page) {
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  await expect(page.getByTestId('ai-assistant')).toBeVisible();
  await expect(assistantSeparator(page)).toBeVisible();
}

async function openTask(page: Page) {
  await page.getByRole('button', { name: `打开任务：${taskTitle}`, exact: true }).click();
  await expect(page.getByRole('textbox', { name: '详情', exact: true })).toBeVisible();
}

async function drag(page: Page, handle: ReturnType<typeof taskSeparator>, dx: number) {
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + Math.min(60, box.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 8 });
  await page.mouse.up();
}

test('standalone Planning assistant rail resizes with its own preference and recovers after the viewport', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面独立助手侧栏');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openPlan(page);
  // Baseline: there is no separator until the standalone assistant opens.
  await expect(assistantSeparator(page)).toHaveCount(0);
  await openAssistant(page);

  const handle = assistantSeparator(page);
  await expect(handle).toHaveAttribute('aria-orientation', 'vertical');
  const original = await width(page);
  await expect(handle).toHaveAttribute('aria-valuenow', String(original));

  await drag(page, handle, -120);
  const dragged = original + 120;
  await expect.poll(() => width(page)).toBe(dragged);
  await expect(handle).toHaveAttribute('aria-valuenow', String(dragged));
  expect(await stored(page, assistantWidthKey)).toBe(String(dragged));
  expect(await stored(page, taskWidthKey)).toBeNull();

  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => width(page)).toBe(dragged + 16);
  expect(await stored(page, assistantWidthKey)).toBe(String(dragged + 16));
  await page.keyboard.press('Enter');
  await expect.poll(() => width(page)).toBe(original);
  await expect(handle).toHaveAttribute('aria-valuenow', String(original));
  expect(await stored(page, assistantWidthKey)).toBeNull();

  // A wide clamped preference survives close/reopen, refresh and a narrow viewport.
  await drag(page, handle, -400);
  const preferred = await width(page);
  expect(await stored(page, assistantWidthKey)).toBe(String(preferred));
  await rail(page).getByRole('button', { name: '关闭聊天', exact: true }).click();
  await expect(assistantSeparator(page)).toHaveCount(0);
  await openAssistant(page);
  await expect.poll(() => width(page)).toBe(preferred);
  await expect(assistantSeparator(page)).toHaveAttribute('aria-valuenow', String(preferred));

  await page.reload();
  await openAssistant(page);
  await expect.poll(() => width(page)).toBe(preferred);

  await page.setViewportSize({ width: 1030, height: 900 });
  const maximum = Number(await assistantSeparator(page).getAttribute('aria-valuemax'));
  await expect.poll(() => width(page)).toBeLessThanOrEqual(maximum);
  await expect.poll(() => width(page)).toBeLessThan(preferred);
  expect(await stored(page, assistantWidthKey)).toBe(String(preferred));
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(assistantSeparator(page)).toHaveCount(0);
  await expect(rail(page)).toHaveAttribute('data-sheet-snap', 'half');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(assistantSeparator(page)).toBeVisible();
  await expect.poll(() => width(page)).toBe(preferred);
  expect(await stored(page, assistantWidthKey)).toBe(String(preferred));
});

test('task detail and standalone assistant keep separate widths across tabs, close/reopen and modes', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面工作侧栏');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openPlan(page);
  await openAssistant(page);
  await drag(page, assistantSeparator(page), -120);
  const assistantWidth = await width(page);
  expect(await stored(page, assistantWidthKey)).toBe(String(assistantWidth));

  // Opening a Planning task switches the same shell rail from assistant to task width.
  await openTask(page);
  await expect(taskSeparator(page)).toBeVisible();
  await expect(assistantSeparator(page)).toHaveCount(0);
  const taskDefault = await width(page);
  expect(taskDefault).not.toBe(assistantWidth);
  await expect(taskSeparator(page)).toHaveAttribute('aria-valuenow', String(taskDefault));
  expect(await stored(page, taskWidthKey)).toBeNull();
  await drag(page, taskSeparator(page), -100);
  const taskWidth = taskDefault + 100;
  await expect.poll(() => width(page)).toBe(taskWidth);
  expect(await stored(page, taskWidthKey)).toBe(String(taskWidth));
  expect(await stored(page, assistantWidthKey)).toBe(String(assistantWidth));

  // The Task/AI tabs inside one Planning task rail keep one task width and the task ARIA label.
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await expect(page.getByTestId('ai-assistant')).toBeVisible();
  await expect(taskSeparator(page)).toBeVisible();
  await expect(assistantSeparator(page)).toHaveCount(0);
  await expect(taskSeparator(page)).toHaveAttribute('aria-label', '调整任务详情宽度');
  await expect.poll(() => width(page)).toBe(taskWidth);
  expect(await stored(page, taskWidthKey)).toBe(String(taskWidth));
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '详情', exact: true })).toBeVisible();
  await expect.poll(() => width(page)).toBe(taskWidth);

  await rail(page).getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(taskSeparator(page)).toHaveCount(0);

  // A new standalone assistant mount uses the assistant preference, not the task width.
  await openAssistant(page);
  await expect(assistantSeparator(page)).toBeVisible();
  await expect.poll(() => width(page)).toBe(assistantWidth);
  await expect(assistantSeparator(page)).toHaveAttribute('aria-valuenow', String(assistantWidth));

  // Switching back to a Planning task in the live rail immediately applies the task preference.
  await openTask(page);
  await expect(taskSeparator(page)).toBeVisible();
  await expect.poll(() => width(page)).toBe(taskWidth);
  expect(await stored(page, assistantWidthKey)).toBe(String(assistantWidth));

  // Outside Planning, task details keep their existing non-resizable contract.
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${taskId}`).getByRole('button', { name: taskTitle, exact: true }).click();
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true }).last()).toBeVisible();
  await expect(page.getByRole('separator')).toHaveCount(0);

  // A standalone assistant without a task reuses its own preference and keeps the
  // separator attached to the rail's left edge outside Planning.
  await rail(page).getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(page.getByRole('separator')).toHaveCount(0);
  await openAssistant(page);
  await expect.poll(() => width(page)).toBe(assistantWidth);
  const railBox = (await rail(page).boundingBox())!;
  const handleBox = (await assistantSeparator(page).boundingBox())!;
  expect(Math.abs(handleBox.x - railBox.x)).toBeLessThanOrEqual(1);

  // Full-page assistant and workspace-modal assistant never receive the shell divider.
  await rail(page).getByRole('button', { name: '放大到独立页', exact: true }).click();
  await expect(page.getByTestId('ai-assistant')).toBeVisible();
  await expect(page.getByRole('separator')).toHaveCount(0);
  await page.goto('/#/settings');
  await page.getByRole('button', { name: 'AI 助手', exact: true }).last().click();
  await expect(page.getByTestId('ai-assistant')).toBeVisible();
  await expect(page.getByRole('separator')).toHaveCount(0);
});
