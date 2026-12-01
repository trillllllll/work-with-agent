import { test, expect, type Locator, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

function localKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function addDays(value: string, days: number) {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + days);
  return localKey(date);
}
function clockSeconds(value: string) {
  const [minutes, seconds] = value.split(':').map(Number);
  return minutes * 60 + seconds;
}

function pendingFocusRecords(page: Page) {
  return page.evaluate(() => new Promise<number>((resolve, reject) => {
    const open = indexedDB.open('dovun-learning-v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction('records').objectStore('records').getAll();
      read.onerror = () => { db.close(); reject(read.error); };
      read.onsuccess = () => {
        const count = read.result.filter((row) => row.kind === 'focus-session').length;
        db.close();
        resolve(count);
      };
    };
  }));
}

async function jsonData(response: { ok: () => boolean; text: () => Promise<string>; json: () => Promise<{ data: unknown }> }) {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}

async function drag(page: Page, from: Locator, to: Locator) {
  await from.scrollIntoViewIfNeeded();
  await to.scrollIntoViewIfNeeded();
  await to.evaluate((node) => {
    const main = node.closest('.app-main');
    if (!main) return;
    const cell = node.getBoundingClientRect();
    const box = main.getBoundingClientRect();
    main.scrollTop += cell.top + cell.height / 2 - box.top - box.height / 2;
  });
  await to.evaluate((node) => { const scroller = node.closest('[data-testid="timeline-scroll"]'); if (scroller) { const target = node.getBoundingClientRect(); const box = scroller.getBoundingClientRect(); scroller.scrollTop += target.top + target.height / 2 - box.top - box.height / 2; } });
  const source = await from.boundingBox();
  const target = await to.boundingBox();
  if (!source || !target) throw new Error('拖动区域没有布局');
  const startX = source.x + source.width / 2;
  const startY = source.y + source.height / 2;
  const endX = target.x + Math.min(Math.max(target.width / 2, 8), target.width - 4);
  const endY = target.y + target.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 24 });
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: endY, button: 'left', buttons: 0, clickCount: 1 });
  await session.detach();
}

test.afterAll(async () => { await e2eDatabase.$disconnect(); });

test.describe('规划页', () => {
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date(`${localKey()}T12:00:00`));
  await page.addInitScript(() => { if (localStorage.getItem('dovun.plan.showCompleted') === null) localStorage.setItem('dovun.plan.showCompleted', 'true'); });
  await page.addInitScript(() => {
    (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true;
    if (typeof Notification !== 'undefined') Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'denied' });
  });
});

test('规划页保持路由，并按公式摆放 14:00 时间块', async ({ page, request }, testInfo) => {
  const today = localKey();
  const created = await jsonData(await request.post(`${apiUrl}/api/tasks`, { data: { title: '下午安排', estimatedMinutes: 90, dueDate: today, scheduledStart: `${today}T14:00`, scheduledEnd: `${today}T15:30` } })) as { id: string };
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await expect(page).toHaveURL(/#\/plan$/);
  await expect(page.getByRole('button', { name: /^选择日期/ })).toBeVisible();
  const block = page.locator(`[data-testid="task-block"][data-task-id="${created.id}"]`);
  await expect(block).toBeVisible();
  const style = await block.evaluate((node) => {
    const parent = node.parentElement as HTMLElement;
    return { top: parent.style.top, height: parent.style.height };
  });
  expect(style.top).toBe('1344px');
  expect(style.height).toBe('142px');

  await page.getByRole('button', { name: '周', exact: true }).click();
  await expect(page.locator('[data-plan-mode="week"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator(`[data-testid="task-block"][data-task-id="${created.id}"]`)).toBeVisible();

  await page.getByRole('button', { name: '月', exact: true }).click();
  const monthCell = page.locator(`[data-drop-id="cell:${today}"]`);
  if (testInfo.project.name === 'mobile') {
    await expect(monthCell).toContainText('下午安排');
    expect(await monthCell.innerText()).not.toContain('14:00');
    await expect(monthCell.locator('.plan-month-task')).toHaveAttribute('title', /14:00/);
  } else {
    await expect(monthCell).toContainText('14:00');
  }
});

test('托盘拖到 16:00 得到一小时并可从变更历史撤销', async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '鼠标跨列拖动；触屏安排由 schedule.spec.ts 的详情编辑覆盖');
  const today = localKey();
  const created = await jsonData(await request.post(`${apiUrl}/api/tasks`, { data: { title: '待安排事项' } })) as { id: string };
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await page.getByRole('button', { name: /^待安排/ }).click();
  const tray = page.getByTestId('tray-item').filter({ hasText: '待安排事项' });
  await expect(tray).toBeVisible();
  await drag(page, tray, page.locator(`[data-drop-id="slot:${today}:16:00"]`));
  const readTask = async () => jsonData(await request.get(`${apiUrl}/api/tasks/${created.id}`));
  await expect.poll(readTask).toMatchObject({ scheduledStart: `${today}T16:00`, scheduledEnd: `${today}T17:00`, dueDate: today });
  await page.locator(`[data-testid="task-block"][data-task-id="${created.id}"]`).getByRole('button', { name: '打开任务：待安排事项', exact: true }).click();
  await expect(page.getByRole('button', { name: '安排时间', exact: true })).toContainText('16:00 — 17:00');
  await page.goto('/#/changes');
  const change = page.getByTestId('change-row').filter({ hasText: '待安排事项' })
    .filter({ has: page.getByText('更新', { exact: true }) });
  await change.getByRole('button', { name: '撤销', exact: true }).click();
  await expect.poll(readTask).toMatchObject({ scheduledStart: null, scheduledEnd: null, dueDate: null });
});

test('月视图拖到另一天保留时分', async ({ page, request }) => {
  // 固定在月中的周三拖到周四：手机上月视图最小 560px 宽、横向滚动，若"明天"落在可视区右侧边缘
  // （今天是周四到周日时），dnd-kit 的自动滚动会在松手前把网格再往右推一两列，结果取决于运行日期和机器快慢。
  const today = '2026-10-14';
  await page.clock.setFixedTime(new Date(`${today}T12:00:00`));
  const next = addDays(today, 1);
  const created = await jsonData(await request.post(`${apiUrl}/api/tasks`, { data: { title: '跨日安排', dueDate: today, scheduledStart: `${today}T14:00`, scheduledEnd: `${today}T15:30` } })) as { id: string };
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await page.getByRole('button', { name: '月', exact: true }).click();
  const source = page.locator(`[data-drop-id="cell:${today}"]`).getByText('跨日安排');
  await drag(page, source, page.locator(`[data-drop-id="cell:${next}"]`));
  await expect.poll(async () => await jsonData(await request.get(`${apiUrl}/api/tasks/${created.id}`)) as { dueDate: string; scheduledStart: string; scheduledEnd: string }).toMatchObject({ dueDate: next, scheduledStart: `${next}T14:00`, scheduledEnd: `${next}T15:30` });
});

test('暗色模式下规划页和专注页使用主题色', async ({ page }, testInfo) => {
  await page.goto(testInfo.project.name === 'mobile' ? '/#/more' : '/#/plan');
  await page.getByRole('button', { name: '切换主题' }).click();
  await page.getByRole('menuitem', { name: '深色' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  if (testInfo.project.name === 'mobile') await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  const darkTone = await page.getByRole('button', { name: /^选择日期/ }).evaluate((node) => getComputedStyle(node).color);
  const darkChannels = darkTone.match(/\d+/g)!.map(Number);
  expect((darkChannels[0] + darkChannels[1] + darkChannels[2]) / 3).toBeGreaterThan(160);
  // v2: "Today" is a ghost button in muted text, the same tone as the focus kicker.
  const mutedTone = await page.locator('.plan-focus-kicker').evaluate((node) => getComputedStyle(node).color);
  await expect(page.getByTestId('plan-page').getByRole('button', { name: '今天', exact: true })).toHaveCSS('color', mutedTone);
  const lightFills = await page.getByTestId('plan-page').locator('*').evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor).filter((color) => color === 'rgb(255, 255, 255)'));
  expect(lightFills).toEqual([]);
  await page.goto('/#/focus');
  const focusFills = await page.getByTestId('focus-page').locator('*').evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor).filter((color) => color === 'rgb(255, 255, 255)'));
  expect(focusFills).toEqual([]);
});

test('375px 周视图可横滑，专注芯片在悬浮按钮上方', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  // 底部标签栏已换成侧栏抽屉，入口是左下角的悬浮「主导航」按钮。
  await expect(page.getByRole('button', { name: '主导航', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '周', exact: true }).click();
  const scroll = await page.getByTestId('calendar-horizontal-scroll').evaluate((node) => ({ scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, pageWidth: document.documentElement.scrollWidth }));
  expect(scroll.scrollWidth).toBeGreaterThanOrEqual(720);
  expect(scroll.clientWidth).toBeLessThanOrEqual(375);
  expect(scroll.pageWidth).toBeLessThanOrEqual(375);
  await page.goto('/#/focus');
  await page.getByRole('button', { name: '开始专注', exact: true }).click();
  await expect(page.getByTestId('focus-chip')).toHaveCount(0);
  await page.getByRole('button', { name: '主导航', exact: true }).click();
  const navigation = page.getByRole('dialog');
  await expect(navigation.locator('.app-sidebar')).toBeVisible();
  await navigation.getByRole('button', { name: '今天', exact: true }).click();
  const chip = page.getByTestId('focus-chip');
  await expect(chip).toBeVisible();
  const chipBox = await chip.boundingBox();
  const assistantButton = page.getByRole('button', { name: '打开 AI 助手', exact: true });
  const buttonBox = await assistantButton.boundingBox();
  if (!chipBox || !buttonBox) throw new Error('芯片或悬浮按钮没有布局');
  expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(buttonBox.y + 1);
});
});

test.describe('专注计时', () => {
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => { if (localStorage.getItem('dovun.plan.showCompleted') === null) localStorage.setItem('dovun.plan.showCompleted', 'true'); });
  await page.addInitScript(() => {
    (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true;
    if (typeof Notification !== 'undefined') Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'denied' });
  });
});

test('一分钟专注完成后留下记录，刷新则暂停且不归零', async ({ page, request }) => {
  test.setTimeout(45_000);
  await page.clock.install();
  await page.goto('/#/focus');
  await page.evaluate(() => {
    localStorage.setItem('dovun.focusTimer', JSON.stringify({ phase: 'idle', taskId: null, taskTitle: null, accumulatedMs: 0, segmentStartedAt: null, sessionStartedAt: null, plannedMinutes: 1, breakMinutes: 5, cycle: 0, autoStartBreak: false }));
  });
  await page.reload();
  await expect(page.getByTestId('focus-page')).toBeVisible();
  await expect(page.getByTestId('focus-remaining')).toHaveText('01:00');
  await page.getByRole('button', { name: '开始专注', exact: true }).click();
  await page.goto('/#/inbox');
  const chip = page.getByTestId('focus-chip');
  await expect(chip).toBeVisible();
  const clock = chip.locator('.tabular-nums');
  await page.clock.runFor(1500);
  await expect(clock).not.toHaveText('01:00');
  const before = clockSeconds((await clock.textContent()) ?? '00:00');
  expect(before).toBeGreaterThan(0);
  await page.reload();
  await expect(chip).toBeVisible();
  await expect(chip.getByRole('button', { name: '继续' })).toBeVisible();
  const after = clockSeconds((await clock.textContent()) ?? '00:00');
  expect(after).toBeGreaterThan(0);
  expect(after).toBeLessThanOrEqual(before);
  expect(after).toBeLessThan(60);
  await chip.getByRole('button', { name: '继续' }).click();
  await page.clock.fastForward(61_000);
  await expect(page.getByText('专注完成，休息一下').first()).toBeVisible();
  await expect(chip).toContainText('休息一下');
  await expect.poll(async () => {
    const rows = await jsonData(await request.get(`${apiUrl}/api/focus-sessions`)) as { durationMinutes: number; completed: boolean; kind: string; startedAt: string }[];
    return rows.some((row) => row.kind === 'focus' && row.durationMinutes === 1 && row.completed && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(row.startedAt));
  }).toBe(true);
});

for (const scenario of [
  { title: '首次请求断网，联网后补写专注记录', day: 10, failure: 'offline' },
  { title: '专注写入后的回执丢失，重开页面只认领原记录', day: 11, failure: 'receipt' },
  { title: '专注记录遇到限流时保留，恢复连接后补写', day: 12, failure: 'rate-limit' },
] as const) {
  test(scenario.title, async ({ page, request, isMobile }) => {
    await page.clock.install({ time: new Date(Date.UTC(2026, 4, scenario.day, 10, isMobile ? 20 : 10)) });
    await page.addInitScript(() => {
      if (localStorage.getItem('dovun.focusTimer')) return;
      localStorage.setItem('dovun.focusTimer', JSON.stringify({ phase: 'idle', taskId: null, taskTitle: null, accumulatedMs: 0, segmentStartedAt: null, sessionStartedAt: null, plannedMinutes: 1, breakMinutes: 5, cycle: 0, autoStartBreak: false }));
    });
    const writes: Array<{ startedAt: string; endedAt: string }> = [];
    let fail = true;
    await page.route(/\/api\/focus-sessions(?:\?|$)/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      writes.push(route.request().postDataJSON());
      if (!fail) return route.continue();
      if (scenario.failure === 'rate-limit') return route.fulfill({ status: 429, json: { data: null, error: 'Too many requests' } });
      if (scenario.failure === 'receipt') {
        const response = await route.fetch();
        expect(response.ok(), await response.text()).toBe(true);
      }
      await route.abort();
    });

    await page.goto('/#/focus');
    await expect(page.getByTestId('focus-remaining')).toHaveText('01:00');
    await page.getByRole('button', { name: '开始专注', exact: true }).click();
    await page.clock.fastForward(61_000);
    await expect(page.getByText('专注完成，休息一下').first()).toBeVisible();
    await expect(page.getByText('专注记录保存失败，联网后会自动重试', { exact: true })).toBeVisible();
    await expect.poll(() => pendingFocusRecords(page)).toBe(1);
    expect(writes).toHaveLength(1);

    const readThisSession = async () => {
      const [body] = writes;
      const day = body.startedAt.slice(0, 10);
      const rows = await jsonData(await request.get(`${apiUrl}/api/focus-sessions?from=${day}&to=${day}`)) as typeof writes;
      return rows.filter((row) => row.startedAt === body.startedAt && row.endedAt === body.endedAt);
    };
    const alreadyStored = scenario.failure === 'receipt';
    expect(await readThisSession()).toHaveLength(alreadyStored ? 1 : 0);
    fail = false;
    if (alreadyStored) await page.reload();
    else await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('online'));
    });
    await expect.poll(() => pendingFocusRecords(page)).toBe(0);
    expect(await readThisSession()).toHaveLength(1);
    expect(writes).toHaveLength(alreadyStored ? 1 : 2);
  });
}
});
