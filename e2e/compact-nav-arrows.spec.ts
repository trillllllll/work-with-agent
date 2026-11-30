import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// 窄图标栏（1024 ≤ 宽 < 1280）：上下箭头替代竖滑块。宽栏和手机抽屉保留原滑块。
// 验收边界：这里是 Chromium 的 CSS 像素；Windows 125%/150% 缩放下的小数 scrollTop 只由单测覆盖，真机需人工看。

const UP = '向上翻看导航';
const DOWN = '向下翻看导航';

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => {
    localStorage.setItem('dovun.theme', 'dark');
    (window as any).__REACT_GRAB_DISABLED__ = true;
  });
});
test.afterAll(() => e2eDatabase.$disconnect());

async function openCompact(page: Page, height: number) {
  await page.setViewportSize({ width: 1100, height });
  await page.goto('/#/plan');
  await expect(page.getByRole('button', { name: /^选择日期/ })).toBeVisible();
  const nav = page.locator('.dovun-workspace > .assistant-compact-nav');
  await expect(nav).toBeVisible();
  return {
    nav,
    scroller: nav.locator('.compact-nav-scroll'),
    up: nav.getByRole('button', { name: UP, exact: true }),
    down: nav.getByRole('button', { name: DOWN, exact: true }),
  };
}

const box = async (locator: ReturnType<Page['locator']>) => (await locator.boundingBox())!;

test('短窗口：64px 窄栏用上下箭头翻组，不画滑块，箭头不压住图标', async ({ page, isMobile }, testInfo) => {
  test.skip(isMobile, '桌面窄栏');
  const { nav, scroller, up, down } = await openCompact(page, 640);

  expect((await box(nav)).width).toBeCloseTo(64, 0);
  await expect(nav.locator('.sidebar-scroll-thumb')).toHaveCount(0);
  await expect(nav.locator('.sidebar-rail')).toHaveCount(0);
  expect(await scroller.evaluate(node => getComputedStyle(node).scrollbarWidth)).toBe('none');

  // 顶部：两条箭头区都预留，只有下箭头。
  await expect(nav.locator('.compact-nav-slot')).toHaveCount(2);
  await expect(up).toHaveCount(0);
  await expect(down).toBeVisible();
  const area = await box(scroller);
  const downBox = await box(down);
  expect(downBox.height).toBeCloseTo(20, 0);
  expect(downBox.y).toBeGreaterThanOrEqual(area.y + area.height - 0.5);

  // 图标（滚动区和底栏）都在 64px 栏的中线上。
  const navBox = await box(nav);
  const centers = await nav.locator('.sidebar-link svg').evaluateAll(nodes => nodes.map(node => { const rect = node.getBoundingClientRect(); return rect.left + rect.width / 2; }));
  expect(centers.length).toBeGreaterThan(10);
  for (const center of centers) expect(Math.abs(center - (navBox.x + navBox.width / 2))).toBeLessThanOrEqual(1);

  const footer = nav.locator('.sidebar-footer');
  const footerBefore = await box(footer);
  await expect(footer.getByRole('button', { name: '打开 AI 助手', exact: true })).toBeVisible();
  await expect(footer.getByTestId('sidebar-harness-sessions')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('compact-top.png') });

  // 原生滚轮仍可用；滚到中段两个箭头都在，滚动区高度不变，底栏不动。
  await scroller.hover();
  await page.mouse.wheel(0, 120);
  await expect.poll(() => scroller.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await expect(up).toBeVisible();
  await expect(down).toBeVisible();
  const middle = await box(scroller);
  expect(middle.height).toBeCloseTo(area.height, 0);
  expect(middle.y).toBeCloseTo(area.y, 0);
  expect((await box(up)).y + (await box(up)).height).toBeLessThanOrEqual(middle.y + 0.5);
  expect(await box(footer)).toEqual(footerBefore);
  await page.screenshot({ path: testInfo.outputPath('compact-middle.png') });

  // 平滑滚动：点一次下箭头会滚动。
  const beforeSmooth = await scroller.evaluate(node => node.scrollTop);
  await down.click();
  await expect.poll(() => scroller.evaluate(node => node.scrollTop)).toBeGreaterThan(beforeSmooth);
});

test('箭头按组翻页，到头时焦点移到另一侧箭头；键盘 Tab、Enter、空格可用', async ({ page, isMobile }, testInfo) => {
  test.skip(isMobile, '桌面窄栏');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { nav, scroller, up, down } = await openCompact(page, 640);
  await expect(down).toBeVisible();

  // 减少动态效果：点一次立刻落到下一组的顶。
  await down.click();
  const landed = await scroller.evaluate(node => {
    const tops = [...node.querySelectorAll<HTMLElement>('.dovun-compact-group')].map(group => group.offsetTop);
    return { top: node.scrollTop, tops, max: node.scrollHeight - node.clientHeight };
  });
  expect(landed.top).toBeGreaterThan(0);
  expect(landed.tops.some(top => Math.abs(top - landed.top) <= 1) || Math.abs(landed.top - landed.max) <= 1).toBe(true);

  // 鼠标连点到底：下箭头消失，焦点落在上箭头而不是页面。
  for (let index = 0; index < 20 && await down.count(); index += 1) {
    const before = await scroller.evaluate(node => node.scrollTop);
    await down.click();
    await expect.poll(() => scroller.evaluate(node => node.scrollTop)).not.toBe(before);
    await scroller.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  }
  await expect(down).toHaveCount(0);
  await expect(up).toBeFocused();
  await expect(nav.locator('.compact-nav-slot')).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath('compact-bottom.png') });

  // 键盘：Enter 与空格交替翻回顶部，上箭头消失后焦点到下箭头。
  for (let index = 0; index < 20 && await up.count(); index += 1) { await page.keyboard.press(index % 2 ? 'Space' : 'Enter'); await scroller.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))); }
  await expect(up).toHaveCount(0);
  await expect.poll(() => scroller.evaluate(node => node.scrollTop)).toBe(0);
  await expect(down).toBeFocused();

  // Tab 顺序：滚动区最后一个图标之后是下箭头。
  await scroller.locator('.sidebar-link').last().evaluate(node => (node as HTMLElement).focus({ preventScroll: true }));
  await page.keyboard.press('Tab');
  await expect(down).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => scroller.evaluate(node => node.scrollTop)).toBeGreaterThan(0);

  // 浅色和深色下箭头颜色不同、都可见。
  const dark = await down.evaluate(node => getComputedStyle(node).color);
  const light = await down.evaluate(node => {
    document.documentElement.classList.remove('dark');
    const color = getComputedStyle(node).color;
    document.documentElement.classList.add('dark');
    return color;
  });
  expect(light).not.toBe(dark);
});

test('高窗口：图标都放得下时不留箭头区', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面窄栏');
  const { nav, scroller, up, down } = await openCompact(page, 1440);
  await expect.poll(() => scroller.evaluate(node => node.scrollHeight <= (node.parentElement as HTMLElement).clientHeight + 1)).toBe(true);
  await expect(nav.locator('.compact-nav-slot')).toHaveCount(0);
  await expect(up).toHaveCount(0);
  await expect(down).toHaveCount(0);
  expect((await box(scroller)).height).toBeCloseTo((await box(nav.locator('.compact-nav-rail'))).height, 0);

  // 窗口变矮后箭头区出现，再变高又收起。
  await page.setViewportSize({ width: 1100, height: 640 });
  await expect(down).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 1440 });
  await expect(nav.locator('.compact-nav-slot')).toHaveCount(0);
});

test('右侧工作栏打开时窄栏仍是 64px，箭头照常工作', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面窄栏');
  const { nav, scroller, down } = await openCompact(page, 640);
  await nav.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  await expect(page.getByTestId('ai-assistant')).toBeVisible();
  await expect(nav.getByRole('button', { name: '打开 AI 助手', exact: true })).toHaveAttribute('aria-expanded', 'true');
  const navBox = await box(nav);
  expect(navBox.width).toBeCloseTo(64, 0);
  const rail = await box(page.locator('.dovun-work-rail'));
  expect(rail.x).toBeGreaterThanOrEqual(navBox.x + navBox.width);
  await expect(down).toBeVisible();
  await down.click();
  await expect.poll(() => scroller.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('宽栏保留原来的浮动滑块，不出现箭头', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面宽栏');
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.goto('/#/plan');
  const sidebar = page.locator('.dovun-workspace > .app-sidebar');
  await expect(sidebar).toBeVisible();
  await expect(sidebar).not.toHaveClass(/assistant-compact-nav/);
  await expect(sidebar.locator('.sidebar-rail .sidebar-scroll-thumb')).toHaveCount(1);
  await expect(sidebar.locator('.compact-nav-rail')).toHaveCount(0);
  await expect(sidebar.getByRole('button', { name: DOWN, exact: true })).toHaveCount(0);
});

test('手机导航抽屉不变：仍是完整侧栏和原滑块', async ({ page, isMobile }) => {
  if (!isMobile) await page.setViewportSize({ width: 390, height: 640 });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '主导航', exact: true }).click();
  const sheet = page.locator('.assistant-navigation-sheet');
  await expect(sheet.locator('.app-sidebar')).toBeVisible();
  await expect(sheet.locator('.assistant-compact-nav')).toHaveCount(0);
  await expect(sheet.locator('.sidebar-rail .sidebar-scroll-thumb')).toHaveCount(1);
  await expect(sheet.locator('.compact-nav-rail')).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: DOWN, exact: true })).toHaveCount(0);
});

test('实时跨 1024 和 1280 断点，只在中间档启用箭头', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面窗口断点');
  await page.setViewportSize({ width: 1023, height: 640 });
  await page.goto('/#/plan');
  const fixedSidebar = page.locator('.dovun-workspace > .app-sidebar');
  await expect(page.getByRole('button', { name: '主导航' })).toBeVisible();
  await expect(fixedSidebar).toHaveCount(0);
  await page.setViewportSize({ width: 1024, height: 640 });
  await expect(fixedSidebar.locator('.compact-nav-rail')).toBeVisible();
  await expect(fixedSidebar.locator('.sidebar-scroll-thumb')).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 640 });
  await expect(fixedSidebar.locator('.sidebar-scroll-thumb')).toHaveCount(1);
  await expect(fixedSidebar.locator('.compact-nav-rail')).toHaveCount(0);
  await page.setViewportSize({ width: 1279, height: 640 });
  await expect(fixedSidebar.locator('.compact-nav-rail')).toBeVisible();
});
