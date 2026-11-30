import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// 独立四象限页（#/quadrant）与清单内的四象限布局（#/board → 四象限）共用同一个 QuadrantBoard 和同一套手机外壳；
// 区别只在任务范围：独立页是全部可参与的任务，清单内只有当前清单。数据全部是合成的。
const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

async function data(response: Awaited<ReturnType<APIRequestContext['get']>>) {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}

test.beforeEach(resetE2eDatabase);
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

const HIGH = '重要且紧急，立即处理';
const PLANNED = '重要但不紧急，计划安排';
const LATER = '不重要且不紧急，减少或删除';
const box = async (locator: ReturnType<Page['locator']>) => (await locator.boundingBox())!;
const moreMenu = (page: Page) => page.locator('.dovun-page-header').getByRole('button', { name: /^更多/ });

type Route = 'standalone' | 'scoped';

async function seed(request: APIRequestContext) {
  const listA = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '合成清单甲' } }));
  const listB = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '合成清单乙' } }));
  const inA = await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: listA.id, title: '甲的任务', priority: 'high' } }));
  const doneInA = await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: listA.id, title: '甲已完成', priority: 'high' } }));
  await data(await request.patch(`${apiUrl}/api/tasks/${doneInA.id}`, { data: { status: 'done' } }));
  const inB = await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: listB.id, title: '乙的任务', priority: 'medium' } }));
  const inInbox = await data(await request.post(`${apiUrl}/api/tasks`, { data: { title: '收集箱任务', priority: 'low' } }));
  return { listA, listB, inA, doneInA, inB, inInbox };
}

async function open(page: Page, route: Route, topicId: string) {
  if (route === 'standalone') {
    await page.goto('/#/quadrant');
    await expect(page.getByRole('heading', { name: '四象限', exact: true })).toBeVisible();
  } else {
    await page.goto('/#/board');
    await page.evaluate((id) => localStorage.setItem('dovun.selectedTopic', id), topicId);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^合成清单/);
    await page.getByRole('main').getByRole('button', { name: '四象限', exact: true }).click();
  }
  await expect(page.getByTestId('quadrant-board')).toBeVisible();
}

async function showCompleted(page: Page, isMobile: boolean) {
  const desktopControl = page.getByRole('checkbox', { name: '显示已完成', exact: true });
  if (!isMobile && await desktopControl.isVisible()) { await desktopControl.check(); return; }
  await moreMenu(page).click();
  await page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true }).click();
}

test('范围：独立页列出全部清单和收集箱，清单内只列当前清单', async ({ page, request }) => {
  const { listA, inA, inB, inInbox } = await seed(request);
  await open(page, 'standalone', listA.id);
  for (const task of [inA, inB, inInbox]) await expect(page.getByTestId(`task-row-${task.id}`)).toBeVisible();

  await open(page, 'scoped', listA.id);
  await expect(page.getByRole('heading', { name: '合成清单甲', exact: true })).toBeVisible();
  await expect(page.getByTestId(`task-row-${inA.id}`)).toBeVisible();
  await expect(page.getByTestId(`task-row-${inB.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`task-row-${inInbox.id}`)).toHaveCount(0);
});

for (const route of ['standalone', 'scoped'] as const) {
  test(`${route}：显示已完成、勾选、拖动和详情重开走同一套交互`, async ({ page, request, isMobile }) => {
    const { listA, inA, doneInA } = await seed(request);
    await open(page, route, listA.id);
    const high = page.getByRole('region', { name: HIGH, exact: true });

    // 显示已完成：手机在「···」里，桌面在矩阵上方的开关；两条路由一致。
    await expect(high.getByTestId('quadrant-count-high')).toHaveText('1');
    await showCompleted(page, Boolean(isMobile));
    await expect(high.getByTestId('quadrant-count-high')).toHaveText('2');
    await high.getByText('已完成 · 1', { exact: true }).click();
    await expect(page.getByTestId(`task-row-${doneInA.id}`)).toBeVisible();

    // 点标题打开详情，关掉后能再打开。
    const row = page.getByTestId(`task-row-${inA.id}`);
    for (let round = 0; round < 2; round += 1) {
      await row.getByRole('button', { name: '甲的任务', exact: true }).click();
      const detail = isMobile ? page.locator('.dovun-mobile-task-rail') : page.getByRole('dialog', { name: '任务详情', exact: true });
      await expect(detail).toBeVisible();
      await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
      await expect(detail).toHaveCount(0);
    }

    // 拖到另一格只改优先级，清单不变。松手方式与 quadrant-scroll.spec.ts 相同（CDP mouseReleased）。
    const target = page.getByRole('region', { name: PLANNED, exact: true });
    const from = await box(row);
    const to = await box(target);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
    const session = await page.context().newCDPSession(page);
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x + to.width / 2, y: to.y + to.height / 2, button: 'left', buttons: 0, clickCount: 1 });
    await session.detach();
    await expect.poll(async () => (await data(await request.get(`${apiUrl}/api/tasks/${inA.id}`))).priority).toBe('medium');
    expect((await data(await request.get(`${apiUrl}/api/tasks/${inA.id}`))).topicId).toBe(listA.id);
    await expect(target.getByTestId(`task-row-${inA.id}`)).toBeVisible();

    // 勾选只完成任务，不打开详情。
    const checkbox = target.getByTestId(`task-row-${inA.id}`).getByRole('checkbox');
    await expect(checkbox).toBeEnabled();
    await page.waitForTimeout(450); // Let the shared post-drag click suppression finish.
    const checkLabel = target.getByTestId(`task-row-${inA.id}`).locator('.task-inline-check');
    if (isMobile) await checkLabel.tap(); else await checkLabel.click();
    await expect.poll(async () => (await data(await request.get(`${apiUrl}/api/tasks/${inA.id}`))).status).toBe('done');
    await expect(page.locator('.dovun-mobile-task-rail')).toHaveCount(0);
  });

  test(`${route}：手机 390px 一屏 2×2、页头「···」收齐筛选，各格自己滚动`, async ({ page, request, isMobile }) => {
    test.skip(!isMobile, '手机外壳单独验收');
    const { listA } = await seed(request);
    for (let index = 1; index <= 24; index += 1) await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: listA.id, title: `计划 ${String(index).padStart(2, '0')}`, priority: 'medium' } }));
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, route, listA.id);

    await expect(page.locator('.dovun-task-content')).toHaveClass(/is-mobile-quadrant/);
    const lanes = page.locator('.quadrant-lane');
    const [tl, tr, bl, br] = await Promise.all([0, 1, 2, 3].map((index) => box(lanes.nth(index))));
    expect(Math.abs(tl.y - tr.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(bl.y - br.y)).toBeLessThanOrEqual(1);
    expect(tr.x).toBeGreaterThan(tl.x + tl.width - 2);
    expect(bl.y).toBeGreaterThan(tl.y + tl.height - 2);
    await expect(page.getByRole('region', { name: LATER, exact: true })).toBeInViewport({ ratio: 1 });

    // 没有单独的「显示已完成」行和筛选弹层，都在「···」里；清单内不提供「全部清单」（范围固定为当前清单）。
    await expect(page.getByRole('checkbox', { name: '显示已完成', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '筛选', exact: true })).toHaveCount(0);
    await moreMenu(page).click();
    await expect(page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitemradio', { name: '未完成', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitemradio', { name: '全部清单', exact: true })).toHaveCount(route === 'standalone' ? 1 : 0);
    await page.keyboard.press('Escape');

    // 长格在格内滚到底，其他格和整页不动。
    const body = page.getByRole('region', { name: PLANNED, exact: true }).locator('.quadrant-lane-body');
    await body.evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
    const scrolls = await page.locator('.quadrant-lane-body').evaluateAll((nodes) => nodes.map((node) => node.scrollTop));
    expect(scrolls.filter((top) => top > 0)).toHaveLength(1);
    expect(await page.locator('main').evaluate((node) => node.scrollTop)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
  });
}

test('清单内：录入进当前清单；归档清单只读、不可拖动', async ({ page, request }) => {
  const { listA, listB } = await seed(request);
  await open(page, 'scoped', listA.id);
  await page.getByRole('textbox', { name: '任务名称', exact: true }).fill('清单内新建');
  await page.keyboard.press('Enter');
  const created = page.getByRole('region', { name: LATER, exact: true }).getByText('清单内新建', { exact: true });
  await expect(created).toBeVisible();
  const tasks = await data(await request.get(`${apiUrl}/api/tasks?topicId=${listA.id}`));
  expect(tasks.find((task: { title: string }) => task.title === '清单内新建')?.topicId).toBe(listA.id);
  // 手机外壳与桌面一样保留清单页头的编辑入口和布局切换。
  await expect(page.getByRole('main').getByRole('button', { name: '编辑清单：合成清单甲', exact: true })).toBeVisible();

  await data(await request.post(`${apiUrl}/api/topics/${listB.id}/archive`));
  await page.evaluate((id) => localStorage.setItem('dovun.selectedTopic', id), listB.id);
  await page.reload();
  await expect(page.getByRole('heading', { name: '合成清单乙', exact: true })).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: '四象限', exact: true }).click();
  await expect(page.getByText('此清单已归档，内容只读。', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '任务名称', exact: true })).toHaveCount(0);
  const archivedRow = page.locator('.quadrant-row').first();
  await expect(archivedRow.locator('.task-drag-handle')).toHaveCount(0);
  await expect(archivedRow.getByRole('checkbox')).toBeDisabled();
});
async function touchDrag(page: Page, from: { x: number; y: number }, toY: number, steps = 10) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] });
  for (let step = 1; step <= steps; step += 1) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x, y: from.y + (toY - from.y) * step / steps }] });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

async function dragClose(page: Page) {
  const box = (await page.locator('.dovun-mobile-task-rail [data-task-sheet-drag]').first().boundingBox())!;
  const height = await page.evaluate(() => window.visualViewport?.height ?? window.innerHeight);
  await touchDrag(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, height - 10);
}


for (const route of ['standalone', 'scoped'] as const) {
  test(`${route}：手机下拉关甲时立刻点乙，旧关闭不能关掉乙`, async ({ page, request, isMobile }) => {
    test.skip(!isMobile, '验证触屏抽屉');
    const { listA, inA } = await seed(request);
    const inSame = await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: listA.id, title: '快速打开乙', priority: 'medium' } }));
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, route, listA.id);
    await page.getByTestId(`task-row-${inA.id}`).getByRole('button', { name: '甲的任务', exact: true }).tap();
    const rail = page.locator('.dovun-mobile-task-rail');
    await expect(rail.getByLabel('任务标题', { exact: true })).toHaveValue('甲的任务');
    await page.waitForTimeout(350);
    await dragClose(page);
    await page.getByTestId(`task-row-${inSame.id}`).getByRole('button', { name: '快速打开乙', exact: true }).tap({ force: true });
    await expect(rail.getByLabel('任务标题', { exact: true })).toHaveValue('快速打开乙');
    await page.waitForTimeout(500);
    await expect(rail.getByLabel('任务标题', { exact: true })).toHaveValue('快速打开乙');
  });
}
