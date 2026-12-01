import { test, expect, type Page } from './fixtures.js';
import type { TestInfo } from '@playwright/test';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const day = '2026-10-23';
const at = (time: string) => `${day}T${time}`;
const titles = ['先安排第一项', '先安排第二项', '先安排第三项', '需要完整显示的逾期任务标题，核对特别长的文字在窄屏时能够换行并且不遮住安排入口'];
const ids = ['staging-a', 'staging-b', 'staging-c', 'staging-overdue'];
const dock = (page: Page) => page.getByTestId('staging-dock');
const entry = (page: Page) => page.getByTestId('compact-tray-entry');
const dialog = (page: Page) => page.getByRole('dialog', { name: '待安排', exact: true });
const block = (page: Page, id: string) => page.locator(`[data-testid="task-block"][data-task-id="${id}"]`);
const visibleIds = (page: Page) => dock(page).locator('[data-stage-id]').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.stageId));
const allIds = (page: Page) => page.getByTestId('expanded-staging').locator('[data-stage-id]').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.stageId));
const readSchedule = (id: string) => e2eDatabase.task.findUniqueOrThrow({ where: { id }, select: { dueDate: true, scheduledStart: true, scheduledEnd: true, revision: true, title: true } });
const readAll = () => e2eDatabase.task.findMany({ orderBy: { id: 'asc' }, select: { id: true, dueDate: true, scheduledStart: true, scheduledEnd: true, revision: true, title: true } });

test.use({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date(`${day}T20:00:00+08:00`));
  await page.addInitScript(() => {
    localStorage.setItem('dovun.plan.mode', 'day');
    if (!localStorage.getItem('dovun.theme')) localStorage.setItem('dovun.theme', 'dark');
  });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

async function seed() {
  await e2eDatabase.task.createMany({ data: [
    ...ids.map((id, index) => ({ id, title: titles[index], ...(index === 3 ? { dueDate: '2026-10-20' } : {}) })),
    { id: 'staging-existing', title: '保留原时间块', dueDate: day, scheduledStart: at('09:00'), scheduledEnd: at('10:00') },
    { id: 'staging-overlap', title: '时间格边缘已有任务', dueDate: day, scheduledStart: at('10:15'), scheduledEnd: at('11:30') },
    { id: 'staging-tomorrow', title: '明日任务', dueDate: '2026-10-24', scheduledStart: '2026-10-24T10:00', scheduledEnd: '2026-10-24T11:00' },
    { id: 'staging-done', title: '不计入待安排', status: 'done' },
  ] });
}
async function openPlan(page: Page) {
  await page.goto('/#/plan');
  await expect(page.getByTestId('timeline-scroll')).toBeVisible();
}
async function stage(page: Page, indices: number[]) {
  await entry(page).click();
  await expect(dialog(page)).toBeVisible();
  for (const i of indices) {
    await dialog(page).getByRole('button', { name: `安排：${titles[i]}`, exact: true }).click();
    await expect(dialog(page).getByRole('button', { name: `已暂存：${titles[i]}`, exact: true })).toBeDisabled();
  }
  await expect.poll(() => allIds(page)).toEqual(indices.map(i => ids[i]));
  await expect(dialog(page)).toHaveAttribute('data-stage-expanded', 'true');
  await dialog(page).getByRole('button', { name: '关闭面板', exact: true }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(dock(page)).toBeVisible();
  await expect.poll(() => visibleIds(page)).toEqual(indices.slice(0, 3).map(i => ids[i]));
}
async function position(page: Page, y = 816) {
  await page.locator('main.app-main').evaluate(el => { el.scrollTop = 0; });
  await page.getByTestId('timeline-scroll').evaluate((el, top) => { el.scrollTop = top; }, y);
}
async function snapshot(page: Page) {
  return page.evaluate(() => ({
    date: document.querySelector('.plan-nav-label')?.textContent,
    mode: document.querySelector('[data-plan-mode][aria-pressed="true"]')?.getAttribute('data-plan-mode'),
    scroll: document.querySelector('[data-testid="timeline-scroll"]')?.scrollTop,
    horizontal: document.querySelector('[data-testid="calendar-horizontal-scroll"]')?.scrollLeft,
    main: document.querySelector('main.app-main')?.scrollTop,
    blocks: Array.from(document.querySelectorAll<HTMLElement>('[data-testid="task-block"]')).map(el => el.dataset.taskId),
  }));
}
async function shot(page: Page, testInfo: TestInfo, name: string) {
  if (process.env.DOVUN_SHOTS === '1') await page.screenshot({ path: testInfo.outputPath(`${name}-dark-390.png`), animations: 'disabled' });
}

type Point = { x: number; y: number };
async function drag(page: Page, id: string, action: 'cancel' | 'invalid' | 'success', touch: boolean) {
  const source = dock(page).locator(`[data-testid="staged-drag"][data-stage-id="${id}"]`);
  await expect(source).toBeVisible();
  const box = await source.boundingBox();
  if (!box) throw new Error('Missing staged source geometry');
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  // Record native release coordinates and the actual preview at event capture time.
  await page.evaluate(() => {
    const w = window as unknown as { stagingProbe: { type: string; trusted: boolean; x: number; y: number; marked: string[] }[]; stagingProbeAbort?: AbortController };
    w.stagingProbeAbort?.abort();
    w.stagingProbeAbort = new AbortController();
    w.stagingProbe = [];
    const record = (event: Event) => {
      const p = event as TouchEvent & MouseEvent;
      const touch = p.changedTouches?.[0] ?? p;
      w.stagingProbe.push({ type: event.type, trusted: event.isTrusted, x: touch.clientX, y: touch.clientY, marked: Array.from(document.querySelectorAll<HTMLElement>('[data-drop-id][data-over]')).map(e => e.dataset.dropId!) });
    };
    window.addEventListener('touchstart', record, { capture: true, once: true, signal: w.stagingProbeAbort.signal });
    window.addEventListener('touchend', record, { capture: true, once: true, signal: w.stagingProbeAbort.signal });
    window.addEventListener('touchcancel', record, { capture: true, once: true, signal: w.stagingProbeAbort.signal });
    window.addEventListener('mousedown', record, { capture: true, once: true, signal: w.stagingProbeAbort.signal });
    window.addEventListener('mouseup', record, { capture: true, once: true, signal: w.stagingProbeAbort.signal });
  });
  const session = touch ? await page.context().newCDPSession(page) : null;
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', p?: Point) => session!.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ ...p, id: 1 }] : [] });
  let active = false;
  try {
    if (touch) await send('touchStart', start);
    else { await page.mouse.move(start.x, start.y); await page.mouse.down(); await page.mouse.move(start.x, start.y - 10); }
    active = true;
    await expect(page.getByTestId('plan-drag-overlay')).toBeVisible();
    const slot = page.locator(`[data-drop-id="slot:${day}:10:00"]`);
    const target = await slot.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const point = { x: r.left + r.width / 2, y: r.top + r.height / 4 };
      const scroll = el.closest('[data-testid="timeline-scroll"]')!.getBoundingClientRect();
      const hit = document.elementFromPoint(point.x, point.y);
      if (point.x <= 0 || point.x >= innerWidth || point.y <= scroll.top || point.y >= scroll.bottom || point.y >= innerHeight || !hit?.closest('[data-testid="timeline-scroll"]')) throw new Error(`Slot not visible at ${JSON.stringify(point)}; ${JSON.stringify(scroll.toJSON())}`);
      return point;
    });
    if (touch) await send('touchMove', target); else await page.mouse.move(target.x, target.y, { steps: 12 });
    await expect(slot).toHaveAttribute('data-over', '');
    await expect(page.locator('[data-drop-id][data-over]')).toHaveCount(1);
    const hitAtTarget = await page.evaluate(p => Boolean(document.elementFromPoint(p.x, p.y)?.closest('[data-testid="timeline-scroll"]')), target);
    expect(hitAtTarget).toBe(true);
    let release = target;
    if (action === 'invalid') {
      const header = await page.getByTestId('plan-focus').boundingBox();
      if (!header) throw new Error('Missing invalid drop surface');
      release = { x: header.x + 10, y: header.y + 10 };
      if (touch) await send('touchMove', release); else await page.mouse.move(release.x, release.y, { steps: 5 });
      await expect(page.locator('[data-drop-id][data-over]')).toHaveCount(0);
    }
    if (touch) await send(action === 'cancel' ? 'touchCancel' : 'touchEnd'); else await page.mouse.up();
    active = false;
    await expect(page.getByTestId('plan-drag-overlay')).toBeHidden();
    const events = await page.evaluate(() => (window as any).stagingProbe as { type: string; trusted: boolean; x: number; y: number; marked: string[] }[]);
    const press = events.find(e => e.type === (touch ? 'touchstart' : 'mousedown'));
    const end = events.find(e => e.type === (touch ? action === 'cancel' ? 'touchcancel' : 'touchend' : 'mouseup'));
    expect(press?.trusted).toBe(true);
    expect(end?.trusted).toBe(true);
    if (action !== 'cancel') {
      expect(Math.abs(end!.x - release.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(end!.y - release.y)).toBeLessThanOrEqual(2);
      expect(end!.marked).toEqual(action === 'success' ? [`slot:${day}:10:00`] : []);
    }
  } finally {
    if (active && touch) await send('touchCancel').catch(() => undefined);
    else if (active) await page.mouse.up();
    await session?.detach();
  }
}

test.describe('actual mobile route and native touch', () => {
  test.use({ hasTouch: true, isMobile: true });
  test('four staged tasks: collapse, hide, reopen, explicit restore, same-round cancel → invalid → success', async ({ page }, testInfo) => {
    await seed();
    const before = await readAll();
    await openPlan(page);
    await expect(entry(page)).toHaveText('待安排 3 项有逾期');
    await expect(entry(page)).not.toContainText(titles[3]);
    const header = page.getByTestId('plan-focus');
    const titleBox = await header.getByRole('heading').boundingBox();
    const buttonBox = await header.getByRole('button', { name: '新建任务', exact: true }).boundingBox();
    expect(buttonBox!.x).toBeGreaterThan(titleBox!.x);
    expect(buttonBox!.y).toBeLessThan(titleBox!.y + titleBox!.height);
    await stage(page, [0, 1, 2, 3]);
    await expect(dock(page).getByRole('button', { name: '展开暂存区，另有 1 项' })).toBeVisible();
    await dock(page).getByRole('button', { name: '展开暂存区，另有 1 项' }).tap();
    await expect.poll(() => allIds(page)).toEqual(ids);
    await expect(dialog(page).getByText(titles[3], { exact: true })).toHaveCount(2); // full title in the overdue row and stage list
    await expect(dialog(page).getByText('逾期 3 天', { exact: true })).toBeVisible();
    await shot(page, testInfo, 'expanded');
    await dialog(page).getByRole('button', { name: '关闭面板', exact: true }).tap();
    await expect(dialog(page)).toBeHidden();
    // A non-today selection catches a reset to the current date.
    await page.getByRole('button', { name: '下一段', exact: true }).tap();
    await expect(block(page, 'staging-tomorrow')).toBeVisible();
    await position(page, 420);
    const dateBefore = await snapshot(page);
    const height = () => page.getByTestId('timeline-scroll').evaluate(el => el.clientHeight);
    const collapsedHeight = await height();
    await shot(page, testInfo, 'collapsed');
    const hide = dock(page).getByRole('button', { name: '隐藏底部暂存栏' });
    const rect = await hide.boundingBox();
    expect(rect!.width).toBeGreaterThanOrEqual(44); expect(rect!.height).toBeGreaterThanOrEqual(44);
    await hide.tap();
    await expect(dock(page)).toHaveCount(0);
    await expect(page.getByTestId('hidden-staging-indicator')).toHaveText('暂存 4 项');
    await expect.poll(height).toBeGreaterThan(collapsedHeight);
    await expect.poll(() => snapshot(page)).toEqual(dateBefore);
    expect(await readAll()).toEqual(before);
    await shot(page, testInfo, 'hidden');
    await entry(page).tap();
    await expect.poll(() => allIds(page)).toEqual(ids);
    await expect(dialog(page).getByRole('button', { name: '恢复底部暂存栏' })).toBeVisible();
    await shot(page, testInfo, 'reopened');
    await dialog(page).getByRole('button', { name: '关闭面板', exact: true }).tap();
    await expect(dialog(page)).toBeHidden();
    await expect(dock(page)).toHaveCount(0);
    await expect.poll(() => snapshot(page)).toEqual(dateBefore);
    await entry(page).tap();
    await expect.poll(() => allIds(page)).toEqual(ids);
    await dialog(page).getByRole('button', { name: '恢复底部暂存栏' }).tap();
    await expect(dialog(page)).toBeHidden();
    await expect.poll(() => visibleIds(page)).toEqual(ids.slice(0, 3));
    await expect.poll(() => snapshot(page)).toEqual(dateBefore);
    await expect.poll(height).toBe(collapsedHeight);
    await page.getByRole('button', { name: '今天', exact: true }).tap();
    await expect(block(page, 'staging-existing')).toBeVisible();
    await position(page);
    const base = await snapshot(page);
    await shot(page, testInfo, 'restored');
    for (const action of ['cancel', 'invalid'] as const) {
      await drag(page, ids[0], action, true);
      await expect.poll(() => visibleIds(page)).toEqual(ids.slice(0, 3));
      await expect.poll(() => snapshot(page)).toEqual(base);
      expect(await readAll()).toEqual(before);
    }
    await drag(page, ids[0], 'success', true);
    await expect.poll(() => readSchedule(ids[0])).toMatchObject({ dueDate: day, scheduledStart: at('10:00'), scheduledEnd: at('11:00') });
    await expect(block(page, ids[0])).toBeVisible();
    await expect(entry(page)).toHaveText('待安排 2 项有逾期');
    await expect.poll(() => visibleIds(page)).toEqual(ids.slice(1));
    expect((await readAll()).filter(row => row.id !== ids[0])).toEqual(before.filter(row => row.id !== ids[0]));
    await shot(page, testInfo, 'dropped');
  });

  test('revision conflict retains staging, refreshes authoritative task, and permits deliberate retry', async ({ page }) => {
    await seed(); await openPlan(page); await stage(page, [0]); await position(page);
    const old = await readSchedule(ids[0]);
    const revised = `${titles[0]}（另一端修订）`;
    let intercepted = false;
    await page.route(`**/api/tasks/${ids[0]}`, async route => {
      if (route.request().method() !== 'PATCH' || intercepted) return route.continue();
      intercepted = true;
      expect(route.request().postDataJSON().expectedRevision).toBe(old.revision);
      // Mutate only this isolated test row immediately before the real API receives the stale revision.
      await e2eDatabase.task.update({ where: { id: ids[0] }, data: { title: revised, revision: { increment: 1 } } });
      return route.continue();
    });
    const response = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${ids[0]}`) && r.request().method() === 'PATCH');
    await drag(page, ids[0], 'success', true);
    expect((await response).status()).toBe(409);
    expect(await readSchedule(ids[0])).toMatchObject({ title: revised, dueDate: null, scheduledStart: null, scheduledEnd: null });
    await expect(block(page, ids[0])).toHaveCount(0);
    await expect(dock(page)).toContainText(revised);
    await expect.poll(() => visibleIds(page)).toEqual([ids[0]]);
    await expect(entry(page)).toHaveText('待安排 3 项有逾期');
    await expect(dock(page).getByRole('button', { name: '隐藏底部暂存栏' })).toBeEnabled();
    await position(page);
    await drag(page, ids[0], 'success', true);
    await expect.poll(() => readSchedule(ids[0])).toMatchObject({ title: revised, scheduledStart: at('10:00'), scheduledEnd: at('11:00') });
    await expect(block(page, ids[0])).toBeVisible();
    await expect(dock(page)).toHaveCount(0);
  });
});

test.describe('narrow mouse and light empty state', () => {
  test.use({ hasTouch: false, isMobile: false });
  test('mouse uses the same real schedule writer and clears the last staged item', async ({ page }) => {
    await e2eDatabase.task.create({ data: { id: ids[0], title: titles[0] } });
    await openPlan(page); await stage(page, [0]); await position(page);
    await drag(page, ids[0], 'success', false);
    await expect.poll(() => readSchedule(ids[0])).toMatchObject({ scheduledStart: at('10:00'), scheduledEnd: at('11:00') });
    await expect(block(page, ids[0])).toBeVisible();
    await expect(dock(page)).toHaveCount(0);
    await expect(entry(page)).toHaveCount(0);
    await page.evaluate(() => localStorage.setItem('dovun.theme', 'light'));
    await page.reload();
    await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
    await expect(block(page, ids[0])).toBeVisible();
    await expect(entry(page)).toHaveCount(0);
    await expect(dock(page)).toHaveCount(0);
  });
});
