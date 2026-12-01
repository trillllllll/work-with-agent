import { openTaskViews, taskPageMore } from './task-view.js';
import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// Page hierarchy v2 (reference page-visual-hierarchy-v2, variant "new") on the production inbox.
// Counts come from real inbox tasks; titles are neutral test data.
const day = '2026-10-23';

test.use({ timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date(`${day}T13:20:00+08:00`));
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

test('focus line names the oldest overdue task and counts today and later', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'in-overdue-old', title: '较早逾期', dueDate: '2026-10-20' },
    { id: 'in-overdue-new', title: '较晚逾期', dueDate: '2026-10-22' },
    { id: 'in-today', title: '今天的事', dueDate: day },
    { id: 'in-doing', title: '进行中的事', status: 'doing' },
    { id: 'in-later-a', title: '稍后甲' },
    { id: 'in-later-b', title: '稍后乙', dueDate: '2026-10-30' },
    { id: 'in-done', title: '已完成的事', status: 'done', dueDate: '2026-10-01' },
  ] });
  await page.goto('/#/inbox');
  const focus = page.getByTestId('inbox-focus');
  await expect(focus.getByText('6 项未整理', { exact: true })).toBeVisible();
  await expect(focus.getByRole('heading', { level: 1 })).toHaveText('收集箱');
  await expect(focus.getByText('先较早逾期', { exact: true })).toBeVisible();
  await expect(focus.locator('.inbox-description')).toHaveText('它已逾期 3 天。之后看今天的 2 项；其余 2 项可以稍后整理到清单。');
  // Display only: the list keeps its own order and rows.
  await expect(page.getByTestId('task-row-in-overdue-old')).toBeVisible();
  await expect(page.getByTestId('task-row-in-later-a')).toBeVisible();
});

test('without an overdue task the original title and hint stay', async ({ page }) => {
  await e2eDatabase.task.create({ data: { id: 'in-plain', title: '普通事项' } });
  await page.goto('/#/inbox');
  const focus = page.getByTestId('inbox-focus');
  await expect(focus.getByRole('heading', { level: 1 })).toHaveText('收集箱');
  await expect(focus.locator('.inbox-description')).toHaveText('先记下来，慢慢理清。');
  await expect(focus.locator('.inbox-overdue-focus')).toHaveCount(0);
});

test('title row keeps New task and "···"; the layout switch lives in the menu; capture sits outside the sheet', async ({ page }) => {
  await e2eDatabase.task.create({ data: { id: 'in-plain', title: '普通事项' } });
  await page.goto('/#/inbox');
  const focus = page.getByTestId('inbox-focus');
  await expect(focus.getByRole('button', { name: '新建任务', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '看板', exact: true })).toHaveCount(0);

  const capture = page.locator('.dovun-inbox > .quick-capture');
  await expect(capture).toHaveCount(1);
  await expect(page.locator('.inbox-task-surface .quick-capture')).toHaveCount(0);
  await focus.getByRole('button', { name: '新建任务', exact: true }).click();
  await expect(capture.getByRole('textbox')).toBeFocused();

  const views = await openTaskViews(page);
  await expect(views.getByRole('menuitemradio')).toHaveCount(2);
  await expect(views.getByRole('menuitemradio', { name: '列表', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('menuitemradio', { name: '看板', exact: true }).click();
  await expect(page.getByRole('heading', { name: '待办', exact: true })).toBeVisible();
  // Capture is still available in Board layout.
  await expect(capture).toHaveCount(1);
  const boardViews = await openTaskViews(page);
  const active = boardViews.getByRole('menuitemradio', { checked: true });
  await expect(active).toHaveText('看板');
  await expect(active.locator('svg')).toBeVisible();
  await boardViews.getByRole('menuitemradio', { name: '列表', exact: true }).click();
  await expect(page.getByTestId('inbox-groups')).toBeVisible();
});

test('窄屏左侧视图菜单支持真实点击、键盘返回和外部退出', async ({ page, isMobile }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/#/inbox');
  const more = taskPageMore(page);
  const viewTrigger = page.getByRole('menuitem', { name: '视图', exact: true });
  const views = await openTaskViews(page);
  const board = views.getByRole('menuitemradio', { name: '看板', exact: true });
  await expect(board).toBeInViewport({ ratio: 1 });
  if (isMobile) await board.tap();
  else await board.click();
  await expect(page.getByRole('heading', { name: '待办', exact: true })).toBeVisible();
  await expect(more).toBeFocused();

  await more.press('Enter');
  await viewTrigger.press('ArrowRight');
  await expect(views.getByRole('menuitemradio', { checked: true })).toHaveText('看板');
  await page.keyboard.press('ArrowLeft');
  await expect(views).toBeHidden();
  await expect(viewTrigger).toBeFocused();
  await viewTrigger.press('ArrowRight');
  await expect(views).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(more).toBeFocused();

  await openTaskViews(page);
  await page.getByRole('heading', { level: 1, name: '收集箱' }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('v2 groups: need card with overdue badge, today, foldable later; children stay with the root; done stays folded', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'g-over', title: '逾期根', dueDate: '2026-10-21', sortOrder: 0 },
    { id: 'g-today', title: '今天根', dueDate: day, sortOrder: 1 },
    { id: 'g-later', title: '稍后根', sortOrder: 2 },
    { id: 'g-done', title: '完成根', status: 'done', sortOrder: 3 },
  ] });
  await e2eDatabase.task.create({ data: { id: 'g-child', title: '稍后根的子任务', parentId: 'g-later', dueDate: day } });
  await page.goto('/#/inbox');
  const groups = page.getByTestId('inbox-groups');
  // Order: need → today → later, each with its real root count.
  const titles = groups.locator('.inbox-group-title, .inbox-later-trigger');
  await expect(titles).toHaveText(['需要先处理1', '今天1', '稍后整理1']);
  const need = groups.locator('.inbox-group-need');
  await expect(need.getByTestId('task-row-g-over')).toBeVisible();
  await expect(need.locator('.inbox-overdue-badge')).toHaveText('逾期 2 天');
  await expect(need.getByTestId('task-row-g-over').locator('.task-inline-title').first()).toHaveCSS('font-size', '16px');
  await expect(groups.getByRole('region', { name: '今天', exact: true }).getByTestId('task-row-g-today')).toBeVisible();
  // A dated child stays under its undated root instead of moving to "today".
  const later = groups.locator('.inbox-group-later');
  await expect(later.getByTestId('task-row-g-child')).toBeVisible();
  await expect(later).toHaveAttribute('open', '');
  await later.locator('.inbox-later-trigger').click();
  await expect(later.getByTestId('task-row-g-later')).toBeHidden();
  await later.locator('.inbox-later-trigger').click();
  await expect(later.getByTestId('task-row-g-later')).toBeVisible();
  // The done fold is still there, after the groups.
  await expect(groups.getByText('已完成 · 1')).toBeVisible();
  await expect(groups.getByTestId('task-row-g-done')).toBeHidden();
  // Focus line counts match the groups.
  await expect(page.getByTestId('inbox-focus').locator('.inbox-description')).toHaveText('它已逾期 2 天。之后看今天的 1 项；其余 1 项可以稍后整理到清单。');
});

test('moving a task within one group keeps the persisted order of tasks in other groups', async ({ page }) => {
  // Persisted roots: L1, T, L2. Display: today [T], later [L1, L2].
  await e2eDatabase.task.createMany({ data: [
    { id: 'o-l1', title: '稍后一', sortOrder: 0 },
    { id: 'o-t', title: '今天项', dueDate: day, sortOrder: 1 },
    { id: 'o-l2', title: '稍后二', sortOrder: 2 },
  ] });
  await page.goto('/#/inbox');
  const later = page.locator('.inbox-group-later');
  await expect(later.locator('article[data-testid]')).toHaveCount(2);
  await later.getByTestId('task-row-o-l2').getByRole('button', { name: '任务操作：稍后二', exact: true }).click();
  await page.getByRole('menuitem', { name: '上移任务：稍后二', exact: true }).click();
  // L2 takes L1's slot; T keeps the middle slot it had.
  await expect.poll(async () => (await e2eDatabase.task.findMany({ where: { id: { in: ['o-l1', 'o-t', 'o-l2'] } }, orderBy: { sortOrder: 'asc' } })).map((task) => task.id)).toEqual(['o-l2', 'o-t', 'o-l1']);
  await page.reload();
  await expect(later.locator('article[data-testid]').first()).toHaveAttribute('data-testid', 'task-row-o-l2');
  // Drag handles are still offered in grouped manual order.
  await expect(page.locator('.inbox-groups .task-drag-handle').first()).toBeAttached();
});

test('phone keeps the page name and actions above the overdue notice', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await e2eDatabase.task.create({ data: { id: 'in-overdue', title: '逾期事项', dueDate: '2026-10-22' } });
  await page.goto('/#/inbox');
  const header = page.getByTestId('inbox-focus');
  const title = await header.getByRole('heading', { name: '收集箱', exact: true }).boundingBox();
  const create = await header.getByRole('button', { name: '新建任务' }).boundingBox();
  const more = await header.getByRole('button', { name: '更多', exact: true }).boundingBox();
  const overdue = await header.getByText('先逾期事项', { exact: true }).boundingBox();
  if (!title || !create || !more || !overdue) throw new Error('收集箱页头缺少可见控件或提示');
  expect(title.x + title.width).toBeLessThanOrEqual(create.x);
  expect(create.x + create.width).toBeLessThanOrEqual(more.x);
  expect(Math.abs(create.y - more.y)).toBeLessThanOrEqual(4);
  expect(overdue.y).toBeGreaterThanOrEqual(title.y + title.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
