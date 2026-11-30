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
  await page.locator('.dovun-page-header').getByRole('button', { name: /^更多/ }).click();
  await page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true }).click();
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

// 手机：页头一行 + 2×2 一屏；三种常见宽度都验。高度取对应机型的 CSS 视口。
const phones = [{ width: 320, height: 640 }, { width: 390, height: 844 }, { width: 430, height: 932 }];
const HIGH = '重要且紧急，立即处理';
const LATER = '不重要且不紧急，减少或删除';
const box = async (locator: ReturnType<Page['locator']>) => (await locator.boundingBox())!;

for (const size of phones) {
  test(`手机 ${size.width}px：一屏 2×2，四格等高各自滚动，最后一行不被悬浮按钮盖住`, async ({ page, request, isMobile }) => {
    test.skip(!isMobile, '手机 2×2 布局单独验收');
    const planned = await seedLane(request, 30, 'medium', '计划任务 ');
    await seedLane(request, 3, 'high', '立即任务 ');
    await seedLane(request, 2, 'low', '委派任务 ');
    await openQuadrant(page, size.width, size.height);

    const lanes = page.locator('.quadrant-lane');
    await expect(lanes).toHaveCount(4);
    const [tl, tr, bl, br] = await Promise.all([0, 1, 2, 3].map((index) => box(lanes.nth(index))));
    // 左上、右上、左下、右下：同一屏两行两列，宽高一致。
    expect(Math.abs(tl.y - tr.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(bl.y - br.y)).toBeLessThanOrEqual(1);
    expect(tr.x).toBeGreaterThan(tl.x + tl.width - 2);
    expect(bl.y).toBeGreaterThan(tl.y + tl.height - 2);
    for (const lane of [tr, bl, br]) {
      expect(Math.abs(lane.width - tl.width), `格宽 ${lane.width} / ${tl.width}`).toBeLessThanOrEqual(1);
      expect(Math.abs(lane.height - tl.height), `格高 ${lane.height} / ${tl.height}`).toBeLessThanOrEqual(1);
    }
    await expect(page.getByRole('region', { name: HIGH, exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('region', { name: LATER, exact: true })).toBeInViewport({ ratio: 1 });

    // 一屏：整页没有纵向滚动量，也不横向溢出。
    expect(await page.locator('main').evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);

    // 顶部只有一行：标题与「···」同排，没有单独的筛选行和「显示已完成」行。
    const heading = await box(page.getByRole('heading', { name: '四象限', exact: true }));
    const more = await box(page.locator('.dovun-page-header').getByRole('button', { name: '更多', exact: true }));
    expect(more.y).toBeLessThan(heading.y + heading.height);
    expect(more.y + more.height).toBeGreaterThan(heading.y);
    await expect(page.getByRole('button', { name: '筛选', exact: true })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: '显示已完成', exact: true })).toHaveCount(0);

    // 矩阵底边让开底部悬浮按钮。
    const matrix = await box(page.getByTestId('quadrant-board').locator('.quadrant-matrix'));
    const floats = page.locator('.mobile-global-assistant, .mobile-global-nav');
    for (let index = 0; index < await floats.count(); index += 1) {
      const float = await box(floats.nth(index));
      expect(matrix.y + matrix.height, '矩阵底边应在悬浮按钮上方').toBeLessThanOrEqual(float.y + 1);
    }

    // 格内滚到底：最后一行完整可见且在悬浮按钮上方；其他格、整页和外框都不动。
    const frameBefore = await matrixHeight(page);
    const plannedBody = page.getByRole('region', { name: PLANNED, exact: true }).locator('.quadrant-lane-body');
    const lastRow = page.getByTestId(`task-row-${planned[planned.length - 1]}`);
    await expect(lastRow).not.toBeInViewport();
    const cdp = await page.context().newCDPSession(page);
    for (let index = 0; index < 12; index += 1) {
      const body = await box(plannedBody);
      await cdp.send('Input.synthesizeScrollGesture', { x: Math.round(body.x + body.width / 2), y: Math.round(body.y + body.height / 2), yDistance: -500, gestureSourceType: 'touch', speed: 1600 });
      if (await plannedBody.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 1)) break;
    }
    await cdp.detach();
    expect(await plannedBody.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 1), '格内应能滚到底').toBe(true);
    await expect(lastRow).toBeInViewport({ ratio: 1 });
    const last = await box(lastRow);
    for (let index = 0; index < await floats.count(); index += 1) expect(last.y + last.height).toBeLessThanOrEqual((await box(floats.nth(index))).y + 1);
    const scrolls = await laneScrolls(page);
    expect(scrolls.filter((top) => top > 0), `各格滚动位置：${scrolls.join(',')}`).toHaveLength(1);
    expect(await mainScroll(page)).toBe(0);
    expect(await matrixHeight(page)).toBe(frameBefore);
  });

  test(`手机 ${size.width}px：勾选只完成任务，点标题打开详情且可再次打开`, async ({ page, request, isMobile }) => {
    test.skip(!isMobile, '手机 2×2 布局单独验收');
    const [first, second] = await seedLane(request, 2, 'high', '立即任务 ');
    await openQuadrant(page, size.width, size.height);
    const rail = page.locator('.dovun-mobile-task-rail');

    // 勾选热区覆盖整行高度，点它只改状态，不打开详情。
    const firstRow = page.getByTestId(`task-row-${first}`);
    const check = firstRow.locator('.task-inline-check');
    const checkBox = await box(check);
    expect(checkBox.width).toBeGreaterThanOrEqual(32);
    expect(checkBox.height).toBeGreaterThanOrEqual(40);
    await check.click();
    await expect.poll(async () => (await data(await request.get(`${apiUrl}/api/tasks/${first}`))).status).toBe('done');
    await expect(rail).toHaveCount(0);
    await expect(firstRow).toHaveCount(0);

    // 点标题打开详情；关掉后同一任务能再次打开。
    const secondRow = page.getByTestId(`task-row-${second}`);
    for (let round = 0; round < 2; round += 1) {
      await secondRow.getByRole('button', { name: '立即任务 02', exact: true }).click();
      await expect(rail).toHaveAttribute('data-sheet-snap', 'half');
      await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
      await expect(rail).toHaveCount(0);
    }
    expect(await data(await request.get(`${apiUrl}/api/tasks/${second}`))).toMatchObject({ status: 'todo' });

    // 行菜单仍在。
    await secondRow.getByRole('button', { name: '任务操作：立即任务 02', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '删除任务：立即任务 02', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
  });
}

test('手机：「···」菜单收齐显示已完成、状态、清单和日期筛选，清除后恢复', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '覆盖 390px 触屏视口');
  const list = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '菜单筛选清单' } }));
  const inList = await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: list.id, title: '清单里的任务', priority: 'medium', dueDate: '2030-02-10' } }));
  const early = await data(await request.post(`${apiUrl}/api/tasks`, { data: { title: '较早的任务', priority: 'medium', dueDate: '2030-01-05' } }));
  const done = await data(await request.post(`${apiUrl}/api/tasks`, { data: { title: '做完的任务', priority: 'high' } }));
  await data(await request.patch(`${apiUrl}/api/tasks/${done.id}`, { data: { status: 'done' } }));
  await openQuadrant(page, 390, 844);
  const header = page.locator('.dovun-page-header');
  const more = header.getByRole('button', { name: /^更多/ });
  const high = page.getByRole('region', { name: HIGH, exact: true });

  // 显示已完成：视图开关，不算筛选，不点亮圆点。
  await expect(high.getByTestId('quadrant-count-high')).toHaveText('0');
  await more.click();
  await page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true }).click();
  await expect(high.getByTestId('quadrant-count-high')).toHaveText('1');
  await high.getByText('已完成 · 1', { exact: true }).click();
  await expect(page.getByTestId(`task-row-${done.id}`)).toBeVisible();
  await expect(more).not.toHaveAttribute('data-filtered', /.*/);

  // 状态：只看未完成。
  await more.click();
  await page.getByRole('menuitemradio', { name: '未完成', exact: true }).click();
  await expect(page.getByTestId(`task-row-${done.id}`)).toHaveCount(0);
  await expect(more).toHaveAttribute('data-filtered', 'true');
  await expect(more).toHaveAccessibleName(/未完成/);

  // 清单。
  await more.click();
  await page.getByRole('menuitemradio', { name: '菜单筛选清单', exact: true }).click();
  await expect(page.getByTestId(`task-row-${inList.id}`)).toBeVisible();
  await expect(page.getByTestId(`task-row-${early.id}`)).toHaveCount(0);

  // 清除，再用日期范围：菜单里的日期输入可直接填写。
  await more.click();
  await page.getByRole('menuitem', { name: '清除筛选', exact: true }).click();
  await expect(page.getByTestId(`task-row-${early.id}`)).toBeVisible();
  await expect(more).toHaveAccessibleName('更多');
  await more.click();
  await page.getByRole('menuitem', { name: '安排日期', exact: true }).press('Enter');
  await page.getByLabel('安排日期从', { exact: true }).fill('2030-02-01');
  await expect(page.getByTestId(`task-row-${early.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`task-row-${inList.id}`)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await expect(more).toHaveAccessibleName(/安排日期 2030-02-01 至 不限/);

  // 清除筛选不关掉「显示已完成」。
  await more.click();
  await page.getByRole('menuitem', { name: '清除筛选', exact: true }).click();
  await expect(page.getByTestId(`task-row-${early.id}`)).toBeVisible();
  await expect(high.getByTestId('quadrant-count-high')).toHaveText('1');
});

test('今天页「···」菜单不新增状态、日期或显示已完成', async ({ page }) => {
  await page.goto('/#/today');
  await page.locator('.dovun-page-header').getByRole('button', { name: '更多', exact: true }).click();
  await expect(page.getByRole('menuitemradio', { name: '全部清单', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menuitemradio', { name: '未完成', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('安排日期从', { exact: true })).toHaveCount(0);
});
