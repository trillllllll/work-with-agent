import { openTaskViews, selectTaskView, taskPageMore } from './task-view.js';
import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// List page → Board layout. Real entry (#/board + layout switch), isolated database per test.
const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => { (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

async function seed(request: APIRequestContext) {
  const topic = (await (await request.post(`${apiUrl}/api/topics`, { data: { name: '看板隔离清单' } })).json()).data;
  const make = async (title: string, extra: Record<string, unknown> = {}) => (await (await request.post(`${apiUrl}/api/tasks`, { data: { topicId: topic.id, title, ...extra } })).json()).data;
  const parent = await make('父任务甲');
  const child = await make('子任务乙', { parentId: parent.id });
  const doing = await make('进行中丙');
  expect((await request.patch(`${apiUrl}/api/tasks/${doing.id}`, { data: { status: 'doing' } })).ok()).toBe(true);
  const done = [];
  for (const title of ['完成一', '完成二', '完成三', '完成四', '完成五']) {
    const item = await make(title);
    expect((await request.patch(`${apiUrl}/api/tasks/${item.id}`, { data: { status: 'done' } })).ok()).toBe(true);
    done.push(item);
  }
  return { topic, parent, child, doing, done };
}

async function openBoard(page: Page, topicId: string) {
  await page.addInitScript((id) => localStorage.setItem('dovun.selectedTopic', id), topicId);
  await page.goto('/#/board');
  await selectTaskView(page, '看板');
  await expect(page.getByRole('heading', { name: '待办', exact: true })).toBeVisible();
}
async function confirmRelatedChange(page: Page) {
  const confirmation = page.getByRole('dialog', { name: '确认连带修改', exact: true });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '确认影响并执行', exact: true }).click();
  await expect(confirmation).toBeHidden();
}

const column = (page: Page, status: string) => page.locator(`section[data-column="${status}"]`);

test('桌面看板：四列、卡片三个点击区、移到菜单、已完成折叠与子任务归属', async ({ page, request }) => {
  const { topic, parent, child, doing } = await seed(request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openBoard(page, topic.id);

  // Four columns side by side in workflow order.
  const boxes = await Promise.all(['todo', 'doing', 'blocked', 'done'].map(async (status) => (await column(page, status).boundingBox())!));
  for (let i = 1; i < boxes.length; i++) { expect(boxes[i].x).toBeGreaterThan(boxes[i - 1].x); expect(Math.abs(boxes[i].y - boxes[0].y)).toBeLessThan(2); }
  await expect(column(page, 'blocked')).toContainText('暂无');

  // Header: "New task" and the layout switch; no inline capture row, no status dropdown, no drag hint.
  await expect(page.getByRole('button', { name: '新建任务', exact: true })).toBeVisible();
  await expect(page.locator('.dovun-page-header').getByRole('button', { name: /^编辑清单/ })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: /^修改状态/ })).toHaveCount(0);
  await expect(page.getByText(/上下拖动调整顺序/)).toHaveCount(0);

  // Subtask shows its parent.
  await expect(page.getByTestId(`task-card-${child.id}`).getByTitle('父任务：父任务甲')).toBeVisible();

  // Done keeps three cards and folds the rest.
  const done = column(page, 'done');
  await expect(done.locator('[data-testid^="task-card-"]')).toHaveCount(3);
  await done.getByRole('button', { name: '显示其余 2 项' }).click();
  await expect(done.locator('[data-testid^="task-card-"]')).toHaveCount(5);
  await done.getByRole('button', { name: '收起已完成' }).click();
  await expect(done.locator('[data-testid^="task-card-"]')).toHaveCount(3);

  // Checkbox completes without opening details; reopening returns it to To do.
  const parentCard = page.getByTestId(`task-card-${parent.id}`);
  const childCard = page.getByTestId(`task-card-${child.id}`);
  await childCard.getByRole('checkbox', { name: '完成任务：子任务乙' }).click();
  await expect(page.getByRole('dialog', { name: '任务详情' })).toHaveCount(0);
  await confirmRelatedChange(page);
  await done.getByRole('button', { name: /显示其余/ }).click();
  await expect(done.getByTestId(`task-card-${child.id}`)).toBeVisible();
  await done.getByTestId(`task-card-${child.id}`).getByRole('checkbox', { name: '重开任务：子任务乙' }).click();
  await confirmRelatedChange(page);
  await expect(column(page, 'todo').getByTestId(`task-card-${child.id}`)).toBeVisible();

  // "···" puts "Move to" first; transitions the server forbids are disabled, not hidden.
  await parentCard.getByRole('button', { name: '任务操作：父任务甲' }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: '已阻塞', exact: true })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: '已完成', exact: true })).toBeEnabled();
  await expect(menu.getByRole('menuitem', { name: '待办', exact: true })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: '删除任务：父任务甲', exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: '进行中', exact: true }).click();
  const movedParent = column(page, 'doing').getByTestId(`task-card-${parent.id}`);
  const relatedDialog = page.getByRole('dialog', { name: '确认连带修改', exact: true });
  await expect(movedParent.or(relatedDialog).first()).toBeVisible();
  if (await relatedDialog.isVisible()) await confirmRelatedChange(page);
  await expect(movedParent).toBeVisible();

  // Right-click opens the same menu.
  await page.getByTestId(`task-card-${doing.id}`).click({ button: 'right' });
  await expect(page.getByRole('menu').getByRole('menuitem', { name: '已阻塞', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');

  // Title and the card body open details.
  await page.getByTestId(`task-card-${doing.id}`).getByRole('button', { name: '进行中丙', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByTestId(`task-card-${doing.id}`).click({ position: { x: 2, y: 2 } });
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true })).toBeVisible();
});

test('看板新建任务、筛选反馈与编辑清单入口', async ({ page, request }) => {
  const { topic } = await seed(request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openBoard(page, topic.id);

  await page.getByRole('button', { name: '新建任务', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建任务', exact: true });
  await dialog.getByRole('textbox').fill('看板新任务');
  await dialog.getByRole('textbox').press('Enter');
  await expect(dialog).toBeHidden();
  await expect(column(page, 'todo').getByRole('button', { name: '看板新任务', exact: true })).toBeVisible();

  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '未完成', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(column(page, 'done')).toContainText('已被状态筛选隐藏');
  await expect(page.getByTestId('task-filter-summary')).toHaveText('未完成');
  await expect(page.getByRole('button', { name: /^更多（已筛选/ })).toHaveAttribute('data-filtered', 'true');

  await page.getByRole('button', { name: /^更多/ }).click();
  await page.getByRole('menuitemradio', { name: '已完成', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^更多/ }).click();
  await page.getByRole('menuitem', { name: '安排日期', exact: true }).click();
  await page.getByLabel('安排日期从', { exact: true }).fill('2099-01-01');
  await page.keyboard.press('Escape');
  await expect(page.getByText('没有符合筛选条件的任务。')).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: '清除筛选', exact: true }).first().click();
  await expect(column(page, 'done').locator('[data-testid^="task-card-"]')).toHaveCount(3);

  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitem', { name: '编辑清单…', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑清单', exact: true });
  await expect(edit.getByLabel('清单名称', { exact: true })).toBeVisible();
  await edit.getByLabel('清单名称', { exact: true }).fill('从看板修改清单');
  await edit.getByRole('button', { name: '保存清单', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(page.getByRole('heading', { name: '从看板修改清单', exact: true })).toBeVisible();
  await expect(column(page, 'todo')).toBeVisible();
});

test('已归档清单的看板只读', async ({ page, request }) => {
  const { topic, parent } = await seed(request);
  expect((await request.post(`${apiUrl}/api/topics/${topic.id}/archive`)).ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openBoard(page, topic.id);
  await expect(page.getByText('此清单已归档，内容只读。')).toBeVisible();
  await expect(page.getByRole('button', { name: '新建任务', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: '完成任务：父任务甲' })).toBeDisabled();
  await page.getByTestId(`task-card-${parent.id}`).getByRole('button', { name: '任务操作：父任务甲' }).click();
  await expect(page.getByRole('menu').getByRole('menuitem', { name: '进行中', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menu').getByRole('menuitem', { name: '结果摘要' })).toBeVisible();
});

test('窄桌面四列横向滚动，不折成两行', async ({ page, request }) => {
  const { topic } = await seed(request);
  await page.setViewportSize({ width: 850, height: 800 });
  await openBoard(page, topic.id);
  const todo = (await column(page, 'todo').boundingBox())!;
  const done = (await column(page, 'done').boundingBox())!;
  expect(Math.abs(done.y - todo.y)).toBeLessThan(2);
  expect(await page.locator('.list-board').evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
});

test('手机看板：列露边、定位点、布局开关收进更多', async ({ page, request }) => {
  const { topic } = await seed(request);
  await page.setViewportSize({ width: 390, height: 844 });
  await openBoard(page, topic.id);
  await expect(page.getByRole('button', { name: '看板', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '新建任务', exact: true })).toBeVisible();
  const todo = (await column(page, 'todo').boundingBox())!;
  const doing = (await column(page, 'doing').boundingBox())!;
  expect(todo.width).toBeLessThan(390);
  expect(doing.x).toBeLessThan(390);
  await expect(page.locator('.list-board-pager i')).toHaveCount(4);
  await expect(page.locator('.list-board-pager i.is-on')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
  await selectTaskView(page, '列表');
  await expect(page.getByRole('heading', { name: '待办', exact: true })).toHaveCount(0);
});

test('清单三个视图共用页头，桌面和手机从更多菜单切换', async ({ page, request, isMobile }) => {
  await page.setViewportSize(isMobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  const { topic, parent } = await seed(request);
  await page.goto(`/#/board/${topic.id}`);
  const header = page.locator('.dovun-page-header');
  const title = header.getByRole('heading', { level: 1, name: topic.name });
  const create = header.getByRole('button', { name: '新建任务', exact: true });
  const more = taskPageMore(page);
  await expect(page.getByTestId(`task-row-${parent.id}`)).toBeVisible();
  await expect(title).toBeVisible();

  const targets = [title, create, more];
  const positions = await Promise.all(targets.map(target => target.boundingBox()));
  const sequence = ['列表', '看板', '四象限'] as const;
  for (const [index, current] of sequence.entries()) {
    const next = sequence[(index + 1) % sequence.length];
    const views = await openTaskViews(page);
    await expect(views.getByRole('menuitemradio')).toHaveText([...sequence]);
    const active = views.getByRole('menuitemradio', { checked: true });
    await expect(active).toHaveText(current);
    await expect(active.locator('svg')).toBeVisible();
    await views.getByRole('menuitemradio', { name: next, exact: true }).click();
    if (next === '看板') await expect(column(page, 'todo')).toBeVisible();
    else if (next === '四象限') await expect(page.getByTestId('quadrant-board')).toBeVisible();
    else await expect(page.getByTestId('task-list')).toBeVisible();
    await expect(header.getByRole('button', { name: /^(列表|看板|四象限)$/ })).toHaveCount(0);
    for (const [i, target] of targets.entries()) {
      const box = await target.boundingBox(), baseline = positions[i];
      if (!box || !baseline) throw new Error('切换视图后页头缺少可见控件');
      expect(Math.abs(box.x - baseline.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(box.y - baseline.y)).toBeLessThanOrEqual(2);
    }
    await expect(more).toBeFocused();
  }
});
