import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

async function data(response: Awaited<ReturnType<APIRequestContext['get']>>) {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}

test.beforeEach(resetE2eDatabase);
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

// 桌面四象限保留筛选行和「显示已完成」开关；手机（<1024px）两者都在页头与今天页同一个「···」菜单里。
const moreMenu = (page: Page) => page.locator('.dovun-page-header').getByRole('button', { name: /^更多/ });
async function filterStatus(page: Page, isMobile: boolean, label: '已完成' | '未完成' | '全部状态') {
  if (isMobile) {
    await moreMenu(page).click();
    await page.getByRole('menuitemradio', { name: label, exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await page.getByLabel('筛选完成状态').selectOption({ label });
}
async function showCompleted(page: Page, isMobile: boolean) {
  if (isMobile) {
    await moreMenu(page).click();
    await page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true }).click();
    return;
  }
  await page.getByRole('checkbox', { name: '显示已完成', exact: true }).check();
}

// 拖到某一格：按下后页面主滚动区可能被 dnd-kit 自动滚动（指针在 main 底部 20% 内时），
// 事先量好的目标中心会滑到别的格。所以松手前按「当前」布局重新瞄准，并以事实为准：
// 指针下的格子和 dnd-kit 自己标出的 data-drag-over 都是目标格，且 main 已停止滚动，才松手。
// 拖动期间 main 的滚动量写进注解，复验时可直接看到是否发生过自动滚动。
async function dragToLane(page: Page, source: ReturnType<Page['locator']>, target: ReturnType<Page['locator']>, quadrant: string) {
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error('象限拖动区域没有布局');
  const mainTop = () => page.locator('main').evaluate((node) => node.scrollTop);
  const startScroll = await mainTop();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  let point = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
  await page.mouse.move(point.x, point.y, { steps: 12 });
  const afterMoveScroll = await mainTop();
  let lastScroll = Number.NaN;
  let fact = '';
  await expect.poll(async () => {
    const box = await target.boundingBox();
    if (!box) return '目标格没有布局';
    point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(point.x, point.y);
    const now = await page.evaluate(({ x, y }) => ({
      scrollTop: document.querySelector('main')?.scrollTop ?? 0,
      hit: document.elementsFromPoint(x, y).map((node) => node.closest('[data-quadrant]')).find(Boolean)?.getAttribute('data-quadrant') ?? null,
      over: document.querySelector('[data-quadrant][data-drag-over]')?.getAttribute('data-quadrant') ?? null,
    }), point);
    const settled = now.scrollTop === lastScroll;
    lastScroll = now.scrollTop;
    fact = `指针下=${now.hit} 拖放目标=${now.over} main.scrollTop=${now.scrollTop}${settled ? '' : '（仍在变）'}`;
    return settled && now.hit === quadrant && now.over === quadrant ? 'ok' : fact;
  }, { message: `松手前指针与拖放目标应都在 ${quadrant}` }).toBe('ok');
  test.info().annotations.push({ type: 'quadrant-drag', description: `目标 ${quadrant}：main.scrollTop 按下前 ${startScroll}，移动后 ${afterMoveScroll}，松手时 ${lastScroll}；${fact}` });
  // 松手方式与原用例相同（CDP mouseReleased），只是坐标换成刚核实过的点。
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  await session.detach();
}

test('四象限按已完成筛选，显示开关和计数跟随结果', async ({ page, request, isMobile }) => {
  const active = await data(await request.post(`${apiUrl}/api/tasks`, { data: { title: '仍待处理', priority: 'medium' } }));
  const completed = await data(await request.post(`${apiUrl}/api/tasks`, { data: { title: '已经做完', priority: 'medium' } }));
  await data(await request.patch(`${apiUrl}/api/tasks/${completed.id}`, { data: { status: 'done' } }));
  await page.goto('/#/quadrant');
  const activeRow = page.getByTestId(`task-row-${active.id}`);
  const completedRow = page.getByTestId(`task-row-${completed.id}`);
  const lane = page.getByRole('region', { name: '重要但不紧急，计划安排', exact: true });
  const count = lane.getByTestId('quadrant-count-medium');
  await expect(activeRow).toBeVisible();
  await filterStatus(page, Boolean(isMobile), '已完成');
  await expect(activeRow).toHaveCount(0);
  await expect(count).toHaveText('0');
  await showCompleted(page, Boolean(isMobile));
  await expect(count).toHaveText('1');
  await lane.getByText('已完成 · 1', { exact: true }).click();
  await expect(completedRow).toBeVisible();
  await expect(activeRow).toHaveCount(0);
});

test('四象限复用优先级，并支持全局、清单和拖动保存', async ({ page, request, isMobile }) => {
  const list = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '四象限清单' } }));
  const high = await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: list.id, title: '立即处理', priority: 'high' } }));
  await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: list.id, title: '计划安排', priority: 'medium' } }));
  await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: list.id, title: '快速处理', priority: 'low' } }));
  await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: list.id, title: '减少删除', priority: 'none' } }));
  const completed = await data(await request.post(`${apiUrl}/api/tasks`, { data: { topicId: list.id, title: '已完成任务', priority: 'medium' } }));
  await data(await request.patch(`${apiUrl}/api/tasks/${completed.id}`, { data: { status: 'done' } }));

  await page.goto('/#/quadrant');
  await expect(page.getByRole('heading', { name: '四象限', exact: true })).toBeVisible();
  for (const name of ['重要且紧急', '重要但不紧急', '不重要但紧急', '不重要且不紧急']) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(page.getByTestId(`task-row-${high.id}`)).toBeVisible();
  await expect(page.getByTestId(`task-row-${completed.id}`)).toBeHidden();
  // 徽章只数当前可见任务：已完成隐藏时不计入，打开显示后计入
  const plannedRegion = page.getByRole('region', { name: '重要但不紧急，计划安排', exact: true });
  await expect(plannedRegion.getByTestId('quadrant-count-medium')).toHaveText('1');
  await showCompleted(page, Boolean(isMobile));
  await expect(plannedRegion.getByTestId('quadrant-count-medium')).toHaveText('2');
  await page.getByText('已完成 · 1', { exact: true }).click();
  await expect(page.getByTestId(`task-row-${completed.id}`)).toBeVisible();

  await page.goto('/#/board');
  await expect(page.getByRole('heading', { name: '四象限清单', exact: true })).toBeVisible();
  const quadrantToggle = page.getByRole('main').getByRole('button', { name: '四象限', exact: true });
  await quadrantToggle.click();
  await expect(page.getByTestId(`task-row-${high.id}`)).toBeVisible();
  await dragToLane(page, page.getByTestId(`task-row-${high.id}`), page.getByRole('region', { name: '重要但不紧急，计划安排', exact: true }), 'medium');
  await expect.poll(async () => (await data(await request.get(`${apiUrl}/api/tasks/${high.id}`))).priority).toBe('medium');
  await page.reload();
  await page.getByRole('main').getByRole('button', { name: '四象限', exact: true }).click();
  const mediumRegion = page.getByRole('region', { name: '重要但不紧急，计划安排', exact: true });
  await expect(mediumRegion.getByTestId(`task-row-${high.id}`)).toBeVisible();
  const lowRegion = page.getByRole('region', { name: '不重要但紧急，快速处理或委派', exact: true });
  await page.route(`**/api/tasks/${high.id}`, async (route) => {
    if (route.request().method() === 'PATCH') await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ data: null, error: '象限保存失败' }) });
    else await route.continue();
  });
  await dragToLane(page, mediumRegion.getByTestId(`task-row-${high.id}`), lowRegion, 'low');
  await expect(page.getByText('象限保存失败', { exact: true }).first()).toBeVisible();
  await expect(mediumRegion.getByTestId(`task-row-${high.id}`)).toBeVisible();
  await page.unroute(`**/api/tasks/${high.id}`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
});
