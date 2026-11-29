import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

async function data(response: Awaited<ReturnType<APIRequestContext['get']>>) {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}

test.beforeEach(resetE2eDatabase);
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

const PLANNED = '重要但不紧急，计划安排';
const URGENT = '不重要但紧急，快速处理或委派';

async function seedLane(request: APIRequestContext, count: number, priority: string, prefix: string) {
  const ids: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    const created = await data(await request.post(`${apiUrl}/api/tasks`, { data: { title: `${prefix}${String(index).padStart(2, '0')}`, priority } }));
    ids.push(created.id);
  }
  return ids;
}

const matrixHeight = (page: Page) => page.getByTestId('quadrant-board').locator('.quadrant-matrix').evaluate((node) => Math.round(node.getBoundingClientRect().height));
const laneHeights = (page: Page) => page.locator('.quadrant-lane').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)));
const laneScrolls = (page: Page) => page.locator('.quadrant-lane-body').evaluateAll((nodes) => nodes.map((node) => node.scrollTop));
const mainScroll = (page: Page) => page.locator('main').evaluate((node) => node.scrollTop);

async function openQuadrant(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto('/#/quadrant');
  await expect(page.getByRole('heading', { name: '四象限', exact: true })).toBeVisible();
}

test('桌面：长列表在格内滚到最后一项，标题与其他格不动，外框不随内容变高', async ({ page, request, isMobile }) => {
  test.skip(Boolean(isMobile), '桌面 2×2 布局单独验收，手机行为在后面的用例');
  const active = await seedLane(request, 26, 'medium', '计划任务 ');
  const doneOne = await data(await request.post(`${apiUrl}/api/tasks`, { data: { title: '已完成甲', priority: 'low' } }));
  const doneTwo = await data(await request.post(`${apiUrl}/api/tasks`, { data: { title: '已完成乙', priority: 'low' } }));
  await data(await request.patch(`${apiUrl}/api/tasks/${doneOne.id}`, { data: { status: 'done' } }));
  await data(await request.patch(`${apiUrl}/api/tasks/${doneTwo.id}`, { data: { status: 'done' } }));

  await openQuadrant(page, 1280, 800);
  const planned = page.getByRole('region', { name: PLANNED, exact: true });
  const plannedBody = planned.locator('.quadrant-lane-body');
  const plannedHeader = planned.locator('.quadrant-lane-header');
  const lastRow = page.getByTestId(`task-row-${active[active.length - 1]}`);

  const frameBefore = await matrixHeight(page);
  const headerTopBefore = (await plannedHeader.boundingBox())!.y;
  // 同一屏幕尺寸下四格等高。
  const heights = await laneHeights(page);
  expect(Math.max(...heights) - Math.min(...heights), `四格高度：${heights.join(',')}`).toBeLessThanOrEqual(1);

  // 长列表超出格子，最后一项要滚动才进得了视口。
  await expect(lastRow).not.toBeInViewport();
  await plannedBody.evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
  await expect(lastRow).toBeInViewport();

  // 标题和数量留在框顶，其他格与整页都没被带动，外框高度不变。
  expect(Math.abs((await plannedHeader.boundingBox())!.y - headerTopBefore)).toBeLessThanOrEqual(1);
  expect(await matrixHeight(page)).toBe(frameBefore);
  const scrolls = await laneScrolls(page);
  expect(scrolls.filter((top) => top > 0), `各格滚动位置：${scrolls.join(',')}`).toHaveLength(1);
  expect(await mainScroll(page)).toBe(0);

  // 展开已完成只是格内内容变多，不撑高外框。
  await page.getByRole('checkbox', { name: '显示已完成', exact: true }).check();
  const urgent = page.getByRole('region', { name: URGENT, exact: true });
  await urgent.getByText('已完成 · 2', { exact: true }).click();
  await expect(page.getByTestId(`task-row-${doneOne.id}`)).toBeVisible();
  expect(await matrixHeight(page)).toBe(frameBefore);
});

test('桌面：格内滚动后任务详情和三点菜单仍可用', async ({ page, request, isMobile }) => {
  test.skip(Boolean(isMobile), '桌面布局单独验收');
  const active = await seedLane(request, 14, 'medium', '计划任务 ');
  await openQuadrant(page, 1280, 800);
  const planned = page.getByRole('region', { name: PLANNED, exact: true });
  const plannedBody = planned.locator('.quadrant-lane-body');
  // 滚到中段再操作，覆盖滚动容器的弹层定位。
  await plannedBody.evaluate((node) => node.scrollTo({ top: 200 }));
  const row = page.getByTestId(`task-row-${active[8]}`);
  await expect(row).toBeInViewport();

  await row.getByRole('button', { name: '计划任务 09', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true })).toBeVisible();

  await row.getByRole('button', { name: '任务操作：计划任务 09', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: '删除任务：计划任务 09', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem', { name: '删除任务：计划任务 09', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true })).toBeHidden();
});

test('桌面：格内滚动后仍能拖拽跨象限', async ({ page, request, isMobile }) => {
  test.skip(Boolean(isMobile), '鼠标拖拽在桌面验收；手机触摸拖拽受 pan-y 限制，维持现状');
  const active = await seedLane(request, 18, 'medium', '计划任务 ');
  await openQuadrant(page, 1280, 800);
  const planned = page.getByRole('region', { name: PLANNED, exact: true });
  await planned.locator('.quadrant-lane-body').evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
  const source = page.getByTestId(`task-row-${active[active.length - 1]}`);
  await expect(source).toBeInViewport();
  const target = page.getByRole('region', { name: URGENT, exact: true });
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;
  if (!from || !to) throw new Error('象限拖动区域没有布局');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x + to.width / 2, y: to.y + to.height / 2, button: 'left', buttons: 0, clickCount: 1 });
  await expect.poll(async () => (await data(await request.get(`${apiUrl}/api/tasks/${active[active.length - 1]}`))).priority).toBe('low');
});

test('手机：格内滑到底，格外继续滚整页，详情与菜单仍可用', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '手机单列布局单独验收');
  const active = await seedLane(request, 26, 'medium', '计划任务 ');
  // 矮视口：定高外框加页头会超出屏幕，整页才有滚动量可验「从格外继续滚整页」。
  await openQuadrant(page, 390, 560);
  const planned = page.getByRole('region', { name: PLANNED, exact: true });
  const plannedBody = planned.locator('.quadrant-lane-body');
  const lastRow = page.getByTestId(`task-row-${active[active.length - 1]}`);
  const frameBefore = await matrixHeight(page);
  const heights = await laneHeights(page);
  expect(Math.max(...heights) - Math.min(...heights), `四格高度：${heights.join(',')}`).toBeLessThanOrEqual(1);

  // 格内触摸滑动：短手势先验证「格内滑动不动整页」。
  await expect(lastRow).not.toBeInViewport();
  const cdp = await page.context().newCDPSession(page);
  // 手势点每次按格体当前位置取：链式滚动带整页后，旧坐标会落进别的格。
  const gesture = async (yDistance: number) => {
    const box = (await plannedBody.boundingBox())!;
    await cdp.send('Input.synthesizeScrollGesture', { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), yDistance, gestureSourceType: 'touch', speed: 1200 });
  };
  await gesture(-200);
  await expect.poll(() => plannedBody.evaluate((node) => node.scrollTop)).toBeGreaterThan(100);
  expect(await mainScroll(page)).toBe(0);
  // 连续格内滑动把长列表滚到最后一项：可见性按「行与格体裁剪窗口有实际交叠」判断
  // （矮视口下窗口可能比一行矮；触到格底后余量链式接整页，属手机预期）。
  const lastRowVisible = async () => {
    const [rowBox, body] = await Promise.all([lastRow.boundingBox(), plannedBody.boundingBox()]);
    if (!rowBox || !body) return false;
    const overlap = Math.min(rowBox.y + rowBox.height, body.y + body.height) - Math.max(rowBox.y, body.y);
    return overlap > Math.min(rowBox.height, body.height) / 2;
  };
  for (let index = 0; index < 10 && !(await lastRowVisible()); index += 1) {
    await gesture(-500);
    await page.waitForTimeout(120);
  }
  expect(await lastRowVisible(), '连续格内滑动应能把最后一项滚进裁剪窗口').toBe(true);
  expect(await matrixHeight(page)).toBe(frameBefore);
  await cdp.detach();

  // 从格外（页头）触摸继续滚整页。
  const heading = page.getByRole('heading', { name: '四象限', exact: true });
  const headingBox = (await heading.boundingBox())!;
  const pageScroll = await page.context().newCDPSession(page);
  await pageScroll.send('Input.synthesizeScrollGesture', { x: Math.round(headingBox.x + headingBox.width / 2), y: Math.round(headingBox.y + headingBox.height / 2), yDistance: -300, gestureSourceType: 'touch', speed: 1200 });
  await pageScroll.detach();
  await expect.poll(() => mainScroll(page)).toBeGreaterThan(50);

  // 点行打开抽屉，三点菜单仍可用。
  const row = page.getByTestId(`task-row-${active[0]}`);
  await row.scrollIntoViewIfNeeded();
  await row.getByRole('button', { name: '任务操作：计划任务 01', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: '删除任务：计划任务 01', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem', { name: '删除任务：计划任务 01', exact: true })).toHaveCount(0);

  await row.getByRole('button', { name: '计划任务 01', exact: true }).click();
  await expect(page.locator('.dovun-mobile-task-rail')).toHaveAttribute('data-sheet-snap', 'half');
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(page.locator('.dovun-mobile-task-rail')).toHaveCount(0);
});
