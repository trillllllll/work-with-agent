import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

test.beforeEach(async () => { await resetE2eDatabase(); });
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

async function seed(request: APIRequestContext) {
  const ids: string[] = [];
  for (let index = 1; index <= 24; index += 1) {
    const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: `抽屉任务 ${String(index).padStart(2, '0')}`, description: index === 8 ? Array.from({ length: 60 }, (_, line) => `第 ${line + 1} 行详情`).join('\n') : '' } });
    expect(created.ok(), await created.text()).toBe(true);
    ids.push((await created.json()).data.id);
  }
  return ids;
}

const sheet = (page: Page) => page.locator('.dovun-mobile-task-rail');
const sheetTop = (page: Page) => sheet(page).evaluate((node) => Math.round(node.getBoundingClientRect().top));
const viewportHeight = (page: Page) => page.evaluate(() => window.visualViewport?.height ?? window.innerHeight);
const mainScroll = (page: Page) => page.locator('main').evaluate((node) => node.scrollTop);

/** A real touch drag through Chromium's input pipeline; `onStep` runs between moves. */
async function touchDrag(page: Page, from: { x: number; y: number }, toY: number, options: { steps?: number; onStep?: (step: number) => Promise<void> } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const steps = options.steps ?? 12;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] });
  for (let step = 1; step <= steps; step += 1) {
    const y = from.y + (toY - from.y) * step / steps;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x, y }] });
    await page.waitForTimeout(16);
    await options.onStep?.(step);
  }
  await page.waitForTimeout(120);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

async function openFromList(page: Page, ids: string[]) {
  await page.goto('/#/inbox');
  const row = page.getByTestId(`task-row-${ids[7]}`);
  await expect(row).toBeVisible();
  await page.locator('main').evaluate((node) => { node.scrollTop = 160; });
  // 页头随滚动收起会让滚动锚点回调几十像素，等它停下再记下位置。
  let last = -1;
  await expect.poll(async () => { const now = await mainScroll(page); const stable = now === last && now > 40; last = now; return stable; }).toBe(true);
  await row.getByRole('button', { name: '抽屉任务 08', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail).toBeVisible();
  return { detail, scrolled: last };
}

test('手机任务详情先露出 3/4，跟手拉到全屏、收回、关闭，列表与草稿都在', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '底部抽屉只在手机视口');
  const ids = await seed(request);
  await page.setViewportSize({ width: 360, height: 740 });
  const { detail, scrolled } = await openFromList(page, ids);
  const height = await viewportHeight(page);
  const halfTop = Math.round(height * 0.25);

  // 3/4：顶边在 1/4 处，背后的列表还在、滚动位置没动。
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');
  await expect.poll(() => sheetTop(page)).toBeLessThanOrEqual(halfTop + 1);
  expect(await sheetTop(page)).toBeGreaterThanOrEqual(halfTop - 1);
  expect(await mainScroll(page)).toBe(scrolled);
  await expect(page.getByTestId(`task-row-${ids[2]}`)).toBeInViewport();
  const footer = page.getByRole('button', { name: '问 AI', exact: true });
  await expect(footer).toBeInViewport();

  // 输入还没保存的标题，后面切档时要还在。
  const title = detail.getByLabel('任务标题', { exact: true });
  await title.fill('切档前写的标题');

  // 内容正常上下滚动不带动抽屉。
  const panel = detail.getByRole('tabpanel');
  const panelBox = (await panel.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.synthesizeScrollGesture', { x: Math.round(panelBox.x + panelBox.width / 2), y: Math.round(panelBox.y + panelBox.height - 20), yDistance: -160, gestureSourceType: 'touch', speed: 800 });
  await cdp.detach();
  await expect.poll(() => panel.evaluate((node) => node.scrollTop)).toBeGreaterThan(40);
  expect(Math.abs(await sheetTop(page) - halfTop)).toBeLessThanOrEqual(1);
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');
  const panelScroll = await panel.evaluate((node) => node.scrollTop);

  // 按住手柄往上拉：面板随手指连续上移，松手吸附到全屏。
  const grip = page.getByRole('button', { name: '展开抽屉', exact: true });
  const gripBox = (await grip.boundingBox())!;
  const seen: number[] = [];
  await touchDrag(page, { x: gripBox.x + gripBox.width / 2, y: gripBox.y + gripBox.height / 2 }, 40, { onStep: async () => { seen.push(await sheetTop(page)); } });
  expect(seen.some((top) => top > 40 && top < halfTop - 20), `拖动中应出现中间位置：${seen.join(',')}`).toBe(true);
  for (let index = 1; index < seen.length; index += 1) expect(seen[index]).toBeLessThanOrEqual(seen[index - 1] + 1);
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'full');
  await expect.poll(() => sheetTop(page)).toBe(0);
  await expect(page.locator('main')).toHaveAttribute('inert', '');
  await expect(title).toHaveValue('切档前写的标题');
  expect(await panel.evaluate((node) => node.scrollTop)).toBe(panelScroll);
  await expect(footer).toBeInViewport();

  // 手柄下拉回到 3/4。
  const collapse = page.getByRole('button', { name: '收回抽屉', exact: true });
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  const collapseBox = (await collapse.boundingBox())!;
  await touchDrag(page, { x: collapseBox.x + collapseBox.width / 2, y: collapseBox.y + collapseBox.height / 2 }, halfTop + 10);
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');
  await expect.poll(async () => Math.abs(await sheetTop(page) - halfTop)).toBeLessThanOrEqual(1);
  await expect(title).toHaveValue('切档前写的标题');
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');

  // 键盘也能切档：手柄是按钮。
  await page.getByRole('button', { name: '展开抽屉', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'full');
  await page.keyboard.press('Enter');
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');

  // 关闭按钮回到原列表，滚动位置不变；自动保存的标题出现在列表里。
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(detail).toBeHidden();
  await expect(sheet(page)).toHaveCount(0);
  expect(await mainScroll(page)).toBe(scrolled);
  await expect(page.getByTestId(`task-row-${ids[7]}`)).toContainText('切档前写的标题');
  // 焦点回到打开详情的那一行。
  await expect(page.getByTestId(`task-row-${ids[7]}`).getByRole('button', { name: '切档前写的标题', exact: true })).toBeFocused();
});

test('手机 3/4 抽屉下拉关闭；在背后列表点别的任务换成那条', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '底部抽屉只在手机视口');
  const ids = await seed(request);
  await page.setViewportSize({ width: 390, height: 844 });
  const { detail, scrolled } = await openFromList(page, ids);

  // 背后列表仍可点：换一条任务，抽屉留在原位。
  await page.getByTestId(`task-row-${ids[2]}`).getByRole('button', { name: '抽屉任务 03', exact: true }).click();
  await expect(detail.getByLabel('任务标题', { exact: true })).toHaveValue('抽屉任务 03');
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');

  const header = page.locator('.dovun-mobile-task-rail .dovun-rail-header');
  const height = await viewportHeight(page);
  // 入场/切换动画可能还在走：等抽屉落定在 3/4 再量手柄坐标，否则拖拽起点会落在移动中的页签栏外。
  await expect.poll(async () => Math.abs(await sheetTop(page) - Math.round(height * 0.25))).toBeLessThanOrEqual(1);
  const box = (await header.boundingBox())!;
  await touchDrag(page, { x: box.x + box.width - 30, y: box.y + box.height / 2 }, height - 20);
  await expect(detail).toBeHidden();
  expect(await mainScroll(page)).toBe(scrolled);
});

test('抽屉正在收起时点背后的任务，新任务保持打开不被旧关闭关掉', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '底部抽屉只在手机视口');
  const ids = await seed(request);
  await page.setViewportSize({ width: 390, height: 844 });
  const { detail } = await openFromList(page, ids);
  const header = page.locator('.dovun-mobile-task-rail .dovun-rail-header');
  const height = await viewportHeight(page);
  const halfTop = Math.round(height * 0.25);
  // 等入场动画结束、抽屉落定在 3/4，再量坐标；否则抓不到抽屉。
  await expect.poll(async () => Math.abs(await sheetTop(page) - halfTop)).toBeLessThanOrEqual(1);
  const box = (await header.boundingBox())!;
  const candidates = ids.slice(0, 6).map((id, index) => ({ id, title: `抽屉任务 ${String(index + 1).padStart(2, '0')}` }));

  // 下拉 A 松手，收起进行中抽屉顶边下移，背后的行逐一露出：
  // 用 elementFromPoint 抓住第一颗真正露出的行按钮，立刻用真实触摸点按（模拟用户快速连点）。
  await touchDrag(page, { x: box.x + box.width - 30, y: box.y + box.height / 2 }, height - 20, { steps: 5 });
  let tapped: { id: string; title: string; x: number; y: number } | null = null;
  const deadline = Date.now() + 400;
  while (Date.now() < deadline) {
    const hit = await page.evaluate((rows) => {
      for (const row of rows) {
        const button = document.querySelector<HTMLElement>(`[data-testid="task-row-${row.id}"] button[aria-label="${row.title}"]`);
        if (!button) continue;
        const rect = button.getBoundingClientRect();
        if (!rect.width) continue;
        const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
        const at = document.elementFromPoint(x, y);
        if (at && button.contains(at)) return { id: row.id, title: row.title, x, y };
      }
      return null;
    }, candidates);
    if (hit) { tapped = hit; break; }
    await page.waitForTimeout(15);
  }
  if (!tapped) throw new Error('收起过程中没有行按钮露出，无法点按 B');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tapped.x, y: tapped.y }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();

  // B 打开，并且跨过旧收起动画的结束定时器（≤340ms）和 120ms 回弹定时器后仍然开着。
  await expect(detail.getByLabel('任务标题', { exact: true })).toHaveValue(tapped.title);
  await page.waitForTimeout(600);
  await expect(detail.getByLabel('任务标题', { exact: true })).toHaveValue(tapped.title);
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');
  await expect.poll(async () => Math.abs(await sheetTop(page) - halfTop)).toBeLessThanOrEqual(1);

  // 对照：正常下拉关闭后抽屉消失，重开仍正常。
  const headerBox = (await header.boundingBox())!;
  await touchDrag(page, { x: headerBox.x + headerBox.width - 30, y: headerBox.y + headerBox.height / 2 }, height - 20);
  await expect(detail).toBeHidden();
  await expect(sheet(page)).toHaveCount(0);
  await page.getByTestId(`task-row-${tapped.id}`).getByRole('button', { name: tapped.title, exact: true }).click();
  await expect(detail.getByLabel('任务标题', { exact: true })).toHaveValue(tapped.title);
  await page.waitForTimeout(400);
  await expect(detail.getByLabel('任务标题', { exact: true })).toHaveValue(tapped.title);
});

test('上拉吸附还在动时，第二根手指立刻往下拉，抽屉跟这根手指走', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '底部抽屉只在手机视口');
  const ids = await seed(request);
  await page.setViewportSize({ width: 360, height: 740 });
  const { detail } = await openFromList(page, ids);
  const height = await viewportHeight(page);
  const halfTop = Math.round(height * 0.25);
  await expect.poll(async () => Math.abs(await sheetTop(page) - halfTop)).toBeLessThanOrEqual(1);
  await detail.getByLabel('任务标题', { exact: true }).fill('反向拖动前的标题');
  const header = page.locator('.dovun-mobile-task-rail .dovun-rail-header');
  const grip = (await page.getByRole('button', { name: '展开抽屉', exact: true }).boundingBox())!;
  const x = Math.round(grip.x + grip.width - 30);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', id: number, y?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x, y, id }] });

  // 第一根手指：往上拉过半程后松开，抽屉开始吸附到全屏。
  let y = Math.round(grip.y + grip.height / 2);
  await touch('touchStart', 1, y);
  for (const target of [y - 20, y - 60, y - 100, y - 140]) { await touch('touchMove', 1, target); await page.waitForTimeout(16); }
  await page.waitForTimeout(100);
  await touch('touchEnd', 1);

  // 第二根手指：吸附还没结束就按住页签栏右侧空白往下拉。
  const flight = await header.evaluate((node) => {
    const rail = node.closest('.dovun-mobile-task-rail')!;
    const box = node.getBoundingClientRect();
    return { y: Math.round(box.top + box.height / 2), top: rail.getBoundingClientRect().top, moving: rail.hasAttribute('data-dragging') };
  });
  y = flight.y;
  await touch('touchStart', 2, y);
  await touch('touchMove', 2, y + 12);
  expect(flight.moving, '第二根手指按下时第一次吸附应仍在进行').toBe(true);
  expect(flight.top).toBeGreaterThan(0);
  const grabbed = await sheetTop(page);
  const seen: number[] = [];
  for (let step = 1; step <= 10; step += 1) {
    await touch('touchMove', 2, y + 12 + step * 20);
    await page.waitForTimeout(16);
    seen.push(await sheetTop(page));
  }
  for (let index = 1; index < seen.length; index += 1) expect(seen[index], `应随手指往下：${grabbed},${seen.join(',')}`).toBeGreaterThan(seen[index - 1]);
  expect(Math.abs(seen[seen.length - 1] - (grabbed + 200)), `位移应等于手指位移：${grabbed},${seen.join(',')}`).toBeLessThanOrEqual(4);

  // 手指不动时，第一次吸附剩下的帧和定时器不能再把抽屉拉回全屏。
  const held = seen[seen.length - 1];
  await page.waitForTimeout(450);
  expect(await sheetTop(page)).toBe(held);
  await touch('touchEnd', 2);
  await cdp.detach();

  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');
  await expect.poll(async () => Math.abs(await sheetTop(page) - halfTop)).toBeLessThanOrEqual(1);
  await expect(sheet(page)).not.toHaveAttribute('data-dragging', '');
  await expect(detail.getByLabel('任务标题', { exact: true })).toHaveValue('反向拖动前的标题');
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');

  // 结束后关闭按钮立即可用。
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(detail).toBeHidden();
});

test('抽屉还在升起时就开始拖，接管入场动画并跟手', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '底部抽屉只在手机视口');
  const ids = await seed(request);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/#/inbox');
  // 拉长入场动画，保证手指按下时它确实还在播放。
  await page.addStyleTag({ content: '.dovun-mobile-task-rail { animation-duration: 3s !important; }' });
  await page.getByTestId(`task-row-${ids[7]}`).getByRole('button', { name: '抽屉任务 08', exact: true }).click();
  const header = page.locator('.dovun-mobile-task-rail .dovun-rail-header');
  await expect(header).toBeAttached();
  const start = await header.evaluate((node) => {
    const entrance = node.closest('.dovun-mobile-task-rail')?.getAnimations().find(
      (animation) => 'animationName' in animation && animation.animationName === 'task-sheet-rise',
    );
    if (!entrance) throw new Error('抽屉没有开始入场');
    // Put the actual animation at a hittable, unfinished phase without depending on frame timing.
    entrance.pause();
    entrance.currentTime = 900;
    const box = node.getBoundingClientRect();
    const x = Math.round(box.right - 30), y = Math.round(box.top + box.height / 2);
    if (!node.contains(document.elementFromPoint(x, y))) throw new Error('触点没有命中抽屉页签栏');
    return { x, y };
  });
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: start.x, y, id: 1 }] });
  await touch('touchStart', start.y);
  await touch('touchMove', start.y - 12);
  await expect(sheet(page)).toHaveAttribute('data-dragging', '');
  const grabbed = await sheetTop(page);
  expect(await sheet(page).evaluate((node) => node.getAnimations().some(
    (animation) => 'animationName' in animation && animation.animationName === 'task-sheet-rise',
  ))).toBe(false);
  for (let step = 1; step <= 5; step += 1) { await touch('touchMove', start.y - 12 - step * 10); await page.waitForTimeout(16); }
  expect(Math.abs(await sheetTop(page) - (grabbed - 50))).toBeLessThanOrEqual(4);
  await page.waitForTimeout(150);
  await touch('touchEnd');
  await cdp.detach();
  await expect(sheet(page)).not.toHaveAttribute('data-dragging', '');
  const snap = await sheet(page).getAttribute('data-sheet-snap');
  const height = await viewportHeight(page);
  const expected = snap === 'full' ? 0 : Math.round(height * 0.25);
  await expect.poll(async () => Math.abs(await sheetTop(page) - expected)).toBeLessThanOrEqual(1);
});

test('减少动态效果时手柄立即切档，不跑动画', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '底部抽屉只在手机视口');
  const ids = await seed(request);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 360, height: 740 });
  await openFromList(page, ids);
  expect(await sheet(page).evaluate((node) => getComputedStyle(node).animationName)).toBe('none');
  await page.getByRole('button', { name: '展开抽屉', exact: true }).click();
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'full');
  expect(await sheetTop(page)).toBe(0);
});

test('手机 AI 助手抽屉：3/4 升起、背后页面可用、拉全屏、下拉关闭；弹层内同样抽屉', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, '底部抽屉只在手机视口');
  const ids = await seed(request);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  await expect(assistant).toBeVisible();
  const height = await viewportHeight(page);
  const halfTop = Math.round(height * 0.25);
  const chatSheet = page.locator('aside.dovun-mobile-sheet');
  const chatSheetTop = () => chatSheet.evaluate((node) => Math.round(node.getBoundingClientRect().top));
  await expect(chatSheet).toHaveAttribute('data-sheet-snap', 'half');
  // Compare the fixed half-snap geometry after the entrance animation, not between its frames.
  await chatSheet.evaluate(async (node) => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    await Promise.allSettled(node.getAnimations().map((animation) => animation.finished));
  });
  expect(await chatSheetTop()).toBeGreaterThanOrEqual(halfTop - 1);
  expect(await chatSheetTop()).toBeLessThanOrEqual(halfTop + 1);
  // 面板形态没有主导航按钮，关闭在头部左上；背后的页面保留，还能滚动。
  await expect(assistant.getByRole('button', { name: '主导航', exact: true })).toHaveCount(0);
  await expect(assistant.getByRole('button', { name: '关闭聊天', exact: true })).toBeVisible();
  // 背后的页面能继续滚动（页头收缩会回调几十像素，只要求真的滚动了）。
  await page.locator('main').evaluate((node) => { node.scrollTop = 160; });
  await expect.poll(async () => mainScroll(page)).toBeGreaterThan(60);
  const scrolled = await mainScroll(page);
  expect(Math.abs(await chatSheetTop() - halfTop)).toBeLessThanOrEqual(1);
  // 手柄拉到全屏（临时放大），背后页面 inert，草稿还在。
  await assistant.getByRole('textbox', { name: '向 AI 提问' }).fill('抽屉草稿');
  const grip = (await page.locator('aside.dovun-mobile-sheet .dovun-sheet-grip').boundingBox())!;
  await touchDrag(page, { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 }, 40);
  await expect(chatSheet).toHaveAttribute('data-sheet-snap', 'full');
  await expect.poll(chatSheetTop).toBe(0);
  await expect(page.locator('main')).toHaveAttribute('inert', '');
  await expect(assistant.getByRole('textbox', { name: '向 AI 提问' })).toHaveValue('抽屉草稿');
  // 从手柄下拉到底松手：关闭抽屉，背后列表与浮动按钮回来。
  const gripFull = (await page.locator('aside.dovun-mobile-sheet .dovun-sheet-grip').boundingBox())!;
  await touchDrag(page, { x: gripFull.x + gripFull.width / 2, y: gripFull.y + gripFull.height / 2 }, Math.round(height * 0.9));
  await expect(chatSheet).toHaveCount(0);
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');
  // 关闭移除了抽屉垫高，scrollTop 数值会漂移；背后列表停在原处才是要保的状态。
  await expect(page.getByTestId(`task-row-${ids[2]}`).getByRole('button', { name: '抽屉任务 03', exact: true })).toBeInViewport();
  await expect(page.getByRole('button', { name: '打开 AI 助手', exact: true })).toBeVisible();
  // 弹层里打开助手也是抽屉：弹层内容留在底下可见。
  await page.goto('/#/settings');
  await expect(page.getByTestId('workspace-modal-scroller')).toBeVisible();
  await page.getByTestId('workspace-assistant-fab').click();
  const modalSheet = page.locator('.assistant-workspace-open .dovun-mobile-sheet');
  await expect(modalSheet).toHaveAttribute('data-sheet-snap', 'half');
  await expect(page.getByTestId('workspace-modal-scroller')).toBeVisible();
  await expect(page.getByTestId('ai-assistant').getByRole('button', { name: '主导航', exact: true })).toHaveCount(0);
  await page.getByTestId('ai-assistant').getByRole('button', { name: '关闭聊天', exact: true }).click();
  await expect(modalSheet).toHaveCount(0);
  await expect(page.getByTestId('workspace-assistant-fab')).toBeVisible();
});

test('桌面任务详情仍是右侧栏，没有抽屉手柄', async ({ page, request, isMobile }) => {
  test.skip(Boolean(isMobile), '桌面布局在桌面视口验收');
  const ids = await seed(request);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${ids[7]}`).getByRole('button', { name: '抽屉任务 08', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '展开抽屉', exact: true })).toHaveCount(0);
  await expect(sheet(page)).toHaveCount(0);
  const rail = (await page.locator('.dovun-work-rail').boundingBox())!;
  expect(rail.x).toBeGreaterThan(700);
  expect(rail.y).toBeLessThan(20);
  expect(rail.height).toBeGreaterThan(760);
  expect(await page.locator('.dovun-work-rail').evaluate((node) => getComputedStyle(node).position)).not.toBe('absolute');
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');
});
