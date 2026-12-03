import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
import type { Editor } from '@tiptap/core';

const taskId = 'plan-rail-table';
const taskTitle = '规划侧栏表格';
const wideTable = '| 范围 | 条件 | 动作 | 校验 | 结论 |\n| --- | --- | --- | --- | --- |\n| 区域一 | 条件二 | 动作三 | 校验四 | 最后一列 |';
const smallTable = '| 短列甲 | 短列乙 |\n| --- | --- |\n| 甲 | 乙 |';
const description = ['编辑草稿落点', wideTable, smallTable, ...Array.from({ length: 18 }, (_, index) => `正文续行 ${index + 1}`)].join('\n\n');

test.use({ timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  // Pin the Planning day while leaving Date.now() moving for ProseMirror's focus and selection timing.
  await page.clock.setSystemTime(new Date('2026-10-16T13:00:00+08:00'));
  await e2eDatabase.task.create({ data: {
    id: taskId, title: taskTitle, description, dueDate: '2026-10-16',
    scheduledStart: '2026-10-16T14:00', scheduledEnd: '2026-10-16T15:00',
  } });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

const rail = (page: Page) => page.getByRole('complementary', { name: '工作区' });
const separator = (page: Page) => page.getByRole('separator', { name: '调整任务详情宽度' });
const details = (page: Page) => page.getByRole('dialog', { name: '任务详情', exact: true });
const prose = (page: Page) => details(page).getByRole('textbox', { name: '详情', exact: true });
const table = (page: Page) => details(page).getByRole('region', { name: '横向滚动任务表格' });
const railWidth = (page: Page) => rail(page).evaluate(node => Math.round(node.getBoundingClientRect().width));
const scrollLeft = (node: Element) => node.scrollLeft;

async function openTask(page: Page) {
  const opener = page.getByRole('button', { name: `打开任务：${taskTitle}`, exact: true });
  await opener.click();
  await expect(prose(page)).toContainText('最后一列');
  return opener;
}

async function openPlanTask(page: Page) {
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  return openTask(page);
}

async function dragSeparator(page: Page, dx: number, dy = 0) {
  const box = (await separator(page).boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + Math.min(60, box.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await page.mouse.up();
}

async function expectNoHorizontalPageScroll(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const main = document.querySelector('main[data-page="plan"]')!;
    return Math.max(document.documentElement.scrollWidth - window.innerWidth, main.scrollWidth - main.clientWidth);
  })).toBeLessThanOrEqual(1);
}

test('desktop Planning rail resizes, clamps to its container and remembers only a local width', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面侧栏');
  await page.setViewportSize({ width: 1440, height: 850 });
  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(path);
  });
  const opener = await openPlanTask(page);
  const handle = separator(page);
  await expect(handle).toHaveAttribute('aria-orientation', 'vertical');
  const original = await railWidth(page);
  await rail(page).evaluate(node => {
    const frame = node.parentElement!;
    frame.dataset.testResizeOtherClicks = '0';
    frame.addEventListener('click', event => {
      if (!(event.target as Element).closest('[role="separator"]')) frame.dataset.testResizeOtherClicks = '1';
    }, { capture: true });
  });
  await dragSeparator(page, -150, 30);
  await expect.poll(() => railWidth(page)).toBe(original + 150);
  await dragSeparator(page, 54, 25);
  const dragged = original + 96;
  await expect.poll(() => railWidth(page)).toBe(dragged);
  expect(await rail(page).evaluate(node => node.parentElement!.dataset.testResizeOtherClicks)).toBe('0');
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('');
  await expectNoHorizontalPageScroll(page);

  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(handle).toHaveCount(0);
  await opener.click();
  await expect.poll(() => railWidth(page)).toBe(dragged);
  await page.reload();
  await openTask(page);
  await expect.poll(() => railWidth(page)).toBe(dragged);

  // The separator is the first tab stop in the rail, immediately before its close button.
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(handle).toBeFocused();
  await expect(handle).toHaveCSS('outline-style', 'solid');
  const expectKeyboardResize = async (key: string, step: number) => {
    const semanticBefore = Number(await handle.getAttribute('aria-valuenow'));
    const measuredBefore = await railWidth(page);
    // ARIA reports the grid track. Measuring the rail's inner box loses its 1px edge border.
    expect(Math.abs(measuredBefore - semanticBefore)).toBeLessThanOrEqual(1);
    await page.keyboard.press(key);
    const semanticAfter = semanticBefore + step;
    await expect(handle).toHaveAttribute('aria-valuenow', String(semanticAfter));
    await expect.poll(() => railWidth(page)).toBe(measuredBefore + step);
    expect(Math.abs(await railWidth(page) - semanticAfter)).toBeLessThanOrEqual(1);
    await expect(handle).toBeFocused();
  };
  await expectKeyboardResize('ArrowLeft', 16);
  await expectKeyboardResize('Shift+ArrowRight', -64);
  await page.keyboard.press('Home');
  await expect(handle).toHaveAttribute('aria-valuenow', '312');
  await expect.poll(() => railWidth(page)).toBe(312);
  await page.keyboard.press('End');
  const maximum = Number(await handle.getAttribute('aria-valuemax'));
  await expect(handle).toHaveAttribute('aria-valuenow', String(maximum));
  await expect.poll(() => railWidth(page)).toBe(maximum);
  await expect.poll(() => page.locator('main[data-page="plan"]').evaluate(node => node.getBoundingClientRect().width)).toBeGreaterThanOrEqual(340);
  await expect(opener).toBeInViewport();
  await expectNoHorizontalPageScroll(page);
  const calendar = page.getByTestId('calendar-horizontal-scroll');
  const trayToggle = page.locator('button[aria-controls="plan-task-tray"]');
  await trayToggle.click();
  await expect(page.locator('#plan-task-tray')).toBeVisible();
  expect(await calendar.evaluate(node => node.clientWidth)).toBeGreaterThan(240);
  await trayToggle.click();

  await page.setViewportSize({ width: 1030, height: 850 });
  await expect.poll(() => railWidth(page)).toBeLessThan(maximum);
  await expectNoHorizontalPageScroll(page);
  await page.setViewportSize({ width: 900, height: 850 });
  await expect(handle).toHaveCount(0);
  await expect(rail(page)).toHaveAttribute('data-sheet-snap', 'half');
  await page.setViewportSize({ width: 1440, height: 850 });
  await expect.poll(() => railWidth(page)).toBe(maximum);
  await handle.dblclick();
  await expect.poll(() => railWidth(page)).toBe(original);
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${taskId}`).getByRole('button', { name: taskTitle, exact: true }).click();
  await expect(details(page)).toBeVisible();
  await expect(handle).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(await e2eDatabase.task.findUnique({ where: { id: taskId }, select: { description: true, revision: true } })).toEqual({ description, revision: 1 });
});

test('desktop task tables scroll locally and widening preserves the live editor', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面键盘、滚轮和侧栏拖动');
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.addInitScript(() => localStorage.setItem('dovun.theme', 'dark'));
  const opener = await openPlanTask(page);
  await expect(page.locator('html')).toHaveClass(/dark/);
  const editable = prose(page);
  const scroller = table(page);
  const scrollControl = scroller.getByRole('group', { name: '用方向键横向滚动表格' });
  await expect(scroller.getByRole('columnheader')).toHaveCount(5);
  await expect(scroller).toHaveAttribute('data-mobile-nav-ignore', '');
  await expect(scrollControl).toHaveAttribute('tabindex', '0');
  await expect(scrollControl).toHaveAttribute('contenteditable', 'false');
  const range = () => scroller.evaluate(node => node.scrollWidth - node.clientWidth);
  expect(await range()).toBeGreaterThan(160);
  const small = editable.locator('.tableWrapper').nth(1);
  expect(await small.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await expect(small).not.toHaveAttribute('tabindex', '0');
  await expect(small.getByRole('group', { name: '用方向键横向滚动表格' })).toHaveCount(0);

  const tabToTable = async () => {
    await editable.focus();
    await expect(editable).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(scrollControl).toBeFocused();
    await expect(scroller).toHaveCSS('outline-style', 'solid');
  };

  const lastColumn = scroller.getByRole('cell', { name: '最后一列' });
  await expect(lastColumn).not.toBeInViewport();
  await tabToTable();
  const selectionBeforeKeys = await page.evaluateHandle(() => {
    const selection = getSelection();
    return { anchor: selection?.anchorNode, offset: selection?.anchorOffset, focus: selection?.focusNode, focusOffset: selection?.focusOffset };
  });
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => scroller.evaluate(scrollLeft)).toBeGreaterThan(30);
  await expect(scrollControl).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => scroller.evaluate(scrollLeft)).toBe(0);
  await page.keyboard.press('End');
  await expect.poll(() => scroller.evaluate(scrollLeft)).toBe(await range());
  await expect(lastColumn).toBeInViewport();
  await page.keyboard.press('Home');
  await expect.poll(() => scroller.evaluate(scrollLeft)).toBe(0);
  await expect(scrollControl).toBeFocused();
  expect(await page.evaluate(before => {
    const selection = getSelection();
    return selection?.anchorNode === before.anchor && selection?.anchorOffset === before.offset &&
      selection?.focusNode === before.focus && selection?.focusOffset === before.focusOffset;
  }, selectionBeforeKeys)).toBe(true);
  await selectionBeforeKeys.dispose();
  await page.keyboard.press('Tab');
  await expect(scrollControl).not.toBeFocused();

  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(scroller).toHaveCount(0);
  await opener.click();
  await tabToTable();
  await page.keyboard.press('End');
  await expect.poll(() => scroller.evaluate(scrollLeft)).toBe(await range());
  await page.keyboard.press('Home');
  await expect.poll(() => scroller.evaluate(scrollLeft)).toBe(0);
  await expect(scrollControl).toBeFocused();

  await scroller.hover();
  await page.mouse.wheel(130, 0);
  await expect.poll(() => scroller.evaluate(scrollLeft)).toBeGreaterThan(40);
  await scroller.evaluate(node => { node.scrollLeft = 0; });

  await page.route(url => url.pathname === `/api/tasks/${taskId}`, route => route.request().method() === 'PATCH' ? route.abort() : route.continue());
  const body = details(page).getByRole('tabpanel', { name: '任务详情' });
  const paragraph = editable.locator('p').first();
  await expect(paragraph).toHaveText('编辑草稿落点');
  await paragraph.click();
  await paragraph.evaluate(node => getSelection()?.collapse(node.firstChild!, node.textContent!.length));
  await page.keyboard.insertText('追加草稿');
  const editorNode = await editable.elementHandle();
  const caret = () => paragraph.evaluate(node => {
    const selection = getSelection();
    if (!selection?.anchorNode || !node.contains(selection.anchorNode)) return null;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(selection.anchorNode, selection.anchorOffset);
    return { offset: range.toString().length, collapsed: selection.isCollapsed };
  });
  const beforeCaret = await caret();
  expect(beforeCaret).toEqual({ offset: '编辑草稿落点追加草稿'.length, collapsed: true });
  const beforeTop = await body.evaluate(node => node.scrollTop);
  const beforeRange = await range();
  await dragSeparator(page, -205);
  await expect.poll(range).toBeLessThan(beforeRange - 145);
  expect(await editable.evaluate((node, previous) => node === previous, editorNode)).toBe(true);
  await expect(editable).toBeFocused();
  expect(await caret()).toEqual(beforeCaret);
  expect(await body.evaluate(node => node.scrollTop)).toBe(beforeTop);
  await page.keyboard.insertText('照常输入');
  await expect(paragraph).toHaveText('编辑草稿落点追加草稿照常输入');

  await scroller.hover();
  await page.mouse.wheel(0, 180);
  await expect.poll(() => body.evaluate(node => node.scrollTop)).toBeGreaterThan(beforeTop + 80);
  await expectNoHorizontalPageScroll(page);
  await expect(page.getByRole('button', { name: '问 AI', exact: true })).toBeInViewport();
  await page.getByRole('tab', { name: '相关资料', exact: true }).click();
  await expect(editable).toBeHidden();
  await page.getByRole('tab', { name: '任务详情', exact: true }).click();
  await expect(paragraph).toHaveText('编辑草稿落点追加草稿照常输入');
  expect(await editable.evaluate((node, previous) => node === previous, editorNode)).toBe(true);
  expect(await e2eDatabase.task.findUnique({ where: { id: taskId }, select: { description: true } })).toEqual({ description });
});

test('Tab still moves between editable task table cells after widening the rail', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面表格编辑键盘操作');
  await page.setViewportSize({ width: 1440, height: 940 });
  await openPlanTask(page);
  await dragSeparator(page, -205);

  const editable = prose(page);
  const firstCell = editable.getByRole('cell', { name: '区域一' });
  await firstCell.locator('p').click();
  await expect(editable).toBeFocused();
  // The DOM caret can move before ProseMirror receives selectionchange, especially in Chromium.
  const editorCell = () => editable.evaluate(node => {
    const { $from } = (node as HTMLElement & { editor: Editor }).editor.state.selection;
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      const ancestor = $from.node(depth);
      if (ancestor.type.spec.tableRole === 'cell') return ancestor.textContent;
    }
    return null;
  });
  await expect.poll(editorCell).toBe('区域一');
  await page.keyboard.press('Tab');
  await expect.poll(editorCell).toBe('条件二');
  await expect.poll(() => editable.evaluate(() => getSelection()?.anchorNode?.parentElement?.closest('td')?.textContent)).toBe('条件二');
});

test('mobile table owns horizontal panning at both edges while ordinary sheet content still opens navigation', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Chromium 手机触摸输入');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openPlanTask(page);
  await expect(separator(page)).toHaveCount(0);
  await expect(rail(page)).toHaveAttribute('data-sheet-snap', 'half');
  const scroller = table(page);
  await expect(scroller.getByRole('columnheader')).toHaveCount(5);
  await scroller.scrollIntoViewIfNeeded();
  await expect(scroller).toBeInViewport({ ratio: 0.9 });
  await expectNoHorizontalPageScroll(page);

  const menu = page.locator('.assistant-navigation-sheet');
  const sheetPosition = () => page.evaluate(() => {
    const sheet = document.querySelector('.dovun-mobile-task-rail')!;
    const body = sheet.querySelector('.dovun-task-detail [role="tabpanel"]')!;
    const main = document.querySelector('main[data-page="plan"]')!;
    return { top: sheet.getBoundingClientRect().top, snap: sheet.getAttribute('data-sheet-snap'), bodyY: body.scrollTop, mainY: main.scrollTop, mainX: main.scrollLeft, pageX: window.scrollX, pageY: window.scrollY };
  });
  const position = await sheetPosition();
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (x: number, y: number, dx: number, whileDown?: () => Promise<void>) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 0 }] });
    for (let step = 1; step <= 8; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * step / 8, y, id: 0 }] });
    }
    await whileDown?.();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const box = (await scroller.boundingBox())!;
  const y = box.y + box.height / 2;
  const swipeFromTable = async (x: number, dx: number) => {
    expect(await scroller.evaluate((node, point) => node.contains(document.elementFromPoint(point.x, point.y)), { x, y })).toBe(true);
    await swipe(x, y, dx, async () => {
      await expect(menu).toHaveCount(0);
      expect(await sheetPosition()).toEqual(position);
    });
    await expect(menu).toHaveCount(0);
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(await sheetPosition()).toEqual(position);
  };
  try {
    const max = await scroller.evaluate(node => node.scrollWidth - node.clientWidth);
    expect(max).toBeGreaterThan(160);
    await swipeFromTable(290, -180);
    await expect.poll(() => scroller.evaluate(scrollLeft)).toBeGreaterThan(75);
    await scroller.evaluate(node => { node.scrollLeft = node.scrollWidth; });
    await swipeFromTable(290, -180);
    await expect.poll(() => scroller.evaluate(scrollLeft)).toBe(max);
    await swipeFromTable(92, 210);
    await expect.poll(() => scroller.evaluate(scrollLeft)).toBeLessThan(max - 75);
    await scroller.evaluate(node => { node.scrollLeft = 0; });
    await swipeFromTable(92, 210);
    await expect.poll(() => scroller.evaluate(scrollLeft)).toBe(0);

    const header = (await details(page).locator('.task-detail-header').boundingBox())!;
    await swipe(92, header.y + 6, 210, async () => { await expect(menu).toBeVisible(); });
    await expect(menu).toBeVisible();
    await menu.getByRole('button', { name: '返回页面', exact: true }).click();
    await expect(menu).toHaveCount(0);
    expect(await sheetPosition()).toEqual(position);
  } finally {
    await cdp.detach();
  }
});
