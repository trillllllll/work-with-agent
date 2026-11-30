import { test, expect, type Locator, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// Regression for side-by-side planning cards: the bottom-right completion target used to cover the title of
// narrow cards, so clicking the title completed the task instead of opening it.
const day = '2026-11-26';
const at = (time: string) => `${day}T${time}`;

test.use({ timezoneId: 'Asia/Shanghai', viewport: { width: 578, height: 850 } });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date(`${day}T11:30:00+08:00`));
  await e2eDatabase.task.createMany({ data: [
    { id: 'wide', title: '正常并排任务', scheduledStart: at('11:00'), scheduledEnd: at('12:00'), dueDate: day },
    { id: 'slim', title: '清理测试用独立任务', scheduledStart: at('11:30'), scheduledEnd: at('12:00'), dueDate: day },
  ] });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

const status = async (id: string) => (await e2eDatabase.task.findUnique({ where: { id } }))?.status;
const schedule = async (id: string) => { const task = await e2eDatabase.task.findUnique({ where: { id } }); return [task?.scheduledStart, task?.scheduledEnd]; };
const block = (page: Page, id: string) => page.locator(`[data-testid="task-block"][data-task-id="${id}"]`);
// The create dialog's title input carries the same "任务标题" label. Scope to the detail so a click that falls through
// to an empty slot (create dialog, empty value) fails as "detail not found" instead of looking like an empty detail title.
const detailTitle = (page: Page) => page.getByRole('dialog', { name: '任务详情', exact: true }).getByLabel('任务标题', { exact: true });

async function openPlan(page: Page, mode: 'day' | 'week', { showCompleted = false } = {}) {
  await page.addInitScript((value) => localStorage.setItem('dovun.plan.mode', value), mode);
  // The plan loads open tasks only by default; a completed card leaves the timeline once the list refetches.
  if (showCompleted) await page.addInitScript(() => localStorage.setItem('dovun.plan.showCompleted', 'true'));
  await page.goto('/#/plan');
  await expect(page.locator(`[data-plan-mode="${mode}"]`)).toHaveAttribute('aria-pressed', 'true');
  await block(page, 'slim').scrollIntoViewIfNeeded();
}

/** Rectangles of the card, its detail button, title, time row and completion target. */
async function geometry(card: Locator) {
  return card.evaluate((element) => {
    const rect = (node: Element | null) => { if (!node) return null; const r = node.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const check = element.querySelector('.plan-task-check');
    const visibleCheck = check && getComputedStyle(check).display !== 'none' ? check : null;
    // The completion target is absolutely positioned against the card's padding box (clientHeight), not its border box.
    return { card: rect(element), inner: { height: element.clientHeight }, open: rect(element.querySelector('.plan-task-open')), title: rect(element.querySelector('.plan-task-title')), when: rect(element.querySelector('.plan-timed-when')), check: rect(visibleCheck), circle: rect(visibleCheck?.querySelector('input') ?? null) };
  });
}
type Box = { left: number; top: number; right: number; bottom: number };
const intersects = (a: Box, b: Box) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

/**
 * Samples the title and classifies what each point actually hits. The start/end resize handles legitimately
 * overlay the card's top and bottom 8px; a click on them opens the detail (ResizeHandle onClick → onOpen),
 * so they count as detail targets. Nothing in the title may hit the completion target or anything else.
 */
async function titleHits(card: Locator) {
  return card.evaluate((element) => {
    const title = element.querySelector('.plan-task-title')!.getBoundingClientRect();
    const counts = { open: 0, resize: 0, check: 0, other: 0 };
    let resizePoint: { x: number; y: number } | null = null;
    for (let y = Math.ceil(title.top + 1); y < title.bottom - 1; y += 2) for (let x = Math.ceil(title.left + 1); x < title.right - 1; x += 2) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || !element.contains(hit)) continue;
      if (hit.closest('.plan-task-check')) counts.check += 1;
      else if (hit.closest('button[aria-label^="调整开始："], button[aria-label^="调整结束："]')) { counts.resize += 1; resizePoint ??= { x, y }; }
      else if (hit.closest('.plan-task-open')) counts.open += 1;
      else counts.other += 1;
    }
    return { ...counts, resizePoint };
  });
}
const closeDetail = async (page: Page) => {
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(detailTitle(page)).toBeHidden();
};

for (const colorScheme of ['light', 'dark'] as const) {
  test(`${colorScheme}: 并排过窄的卡片整张打开详情，在详情里完成`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await openPlan(page, 'week');
    const card = block(page, 'slim');
    const box = await geometry(card);
    expect(box.card!.width).toBeLessThan(88);
    expect(box.check).toBeNull();
    await expect(card.getByRole('checkbox')).toHaveCount(0);
    expect(box.open!.width).toBeGreaterThanOrEqual(box.card!.width - 2);
    expect(box.open!.height).toBeGreaterThanOrEqual(box.card!.height - 2);
    const hits = await titleHits(card);
    expect(hits.open).toBeGreaterThan(0);
    expect(hits.check).toBe(0);
    expect(hits.other).toBe(0);

    // A title point under the start resize handle: a plain click opens the detail and never completes the task.
    if (hits.resizePoint) {
      await page.mouse.click(hits.resizePoint.x, hits.resizePoint.y);
      await expect(detailTitle(page)).toHaveValue('清理测试用独立任务');
      expect(await status('slim')).toBe('todo');
      await closeDetail(page);
    }

    // Mouse: the spot where the old completion label covered the title now opens the detail.
    await page.mouse.click(box.title!.right - 4, box.title!.top + box.title!.height / 2);
    await expect(detailTitle(page)).toHaveValue('清理测试用独立任务');
    expect(await status('slim')).toBe('todo');
    await page.getByRole('checkbox', { name: '完成任务：清理测试用独立任务', exact: true }).click();
    await expect.poll(() => status('slim')).toBe('done');
  });
}

test('并排过窄的卡片可用键盘打开详情', async ({ page }) => {
  await openPlan(page, 'week');
  const open = block(page, 'slim').getByRole('button', { name: '打开任务：清理测试用独立任务', exact: true });
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(detailTitle(page)).toHaveValue('清理测试用独立任务');
  expect(await status('slim')).toBe('todo');
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`${colorScheme}: 有空间的卡片标题打开详情，圆点独立完成且不压住文字`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await openPlan(page, 'day');
    for (const id of ['wide', 'slim']) {
      const card = block(page, id);
      const box = await geometry(card);
      expect(box.card!.width).toBeGreaterThanOrEqual(88);
      expect(box.check).not.toBeNull();
      expect(box.check!.width).toBeGreaterThanOrEqual(44);
      // Same geometry as the baseline: 44px tall, capped at the padding box minus 4px on short cards.
      expect(box.check!.height).toBeGreaterThanOrEqual(Math.min(44, box.inner.height - 4) - 0.5);
      expect(intersects(box.check!, box.title!)).toBe(false);
      if (box.when) expect(intersects(box.check!, box.when)).toBe(false);
      const hits = await titleHits(card);
      expect(hits.open).toBeGreaterThan(0);
      expect(hits.check).toBe(0);
      expect(hits.other).toBe(0);
      // The visible circle itself is the completion control, not covered by a resize handle.
      expect(await card.evaluate((element, point) => !!document.elementFromPoint(point.x, point.y)?.closest('.plan-task-check'), { x: box.circle!.left + box.circle!.width / 2, y: box.circle!.top + box.circle!.height / 2 })).toBe(true);
    }

    const card = block(page, 'slim');
    const box = await geometry(card);
    await page.mouse.click(box.title!.right - 2, box.title!.top + box.title!.height / 2);
    await expect(detailTitle(page)).toHaveValue('清理测试用独立任务');
    expect(await status('slim')).toBe('todo');
    await closeDetail(page);

    await page.mouse.click(box.circle!.left + box.circle!.width / 2, box.circle!.top + box.circle!.height / 2);
    await expect.poll(() => status('slim')).toBe('done');
    await expect(detailTitle(page)).toHaveCount(0);
  });
}

test('有空间的卡片用键盘分别打开详情和切换完成', async ({ page }) => {
  // Keep completed tasks on the timeline so the card's checkbox can be asserted after the toggle.
  await openPlan(page, 'day', { showCompleted: true });
  const card = block(page, 'slim');
  await card.getByRole('button', { name: '打开任务：清理测试用独立任务', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(detailTitle(page)).toHaveValue('清理测试用独立任务');
  expect(await status('slim')).toBe('todo');
  // Escape only closes the detail while focus is inside the task editor (TaskExpand's data-task-editor guard);
  // focus is still on the card here, so close the work rail through its own close button, from the keyboard.
  const close = page.getByRole('button', { name: '关闭工作侧栏', exact: true });
  await close.focus();
  await page.keyboard.press('Enter');
  await expect(detailTitle(page)).toHaveCount(0);

  const check = card.getByRole('checkbox', { name: '完成任务：清理测试用独立任务', exact: true });
  await expect(check).not.toBeChecked();
  await check.focus();
  await page.keyboard.press('Space');
  await expect.poll(() => status('slim')).toBe('done');
  await expect(card.getByRole('checkbox', { name: '重开任务：清理测试用独立任务', exact: true })).toBeChecked();
  await expect(card.getByRole('checkbox', { name: '完成任务：清理测试用独立任务', exact: true })).toHaveCount(0);
  await expect(detailTitle(page)).toHaveCount(0);
});

test('窄卡片仍可调整结束时间并拖到其他时间', async ({ page }) => {
  await openPlan(page, 'week');
  const card = block(page, 'slim');
  const handle = card.getByLabel('调整结束：清理测试用独立任务', { exact: true });
  const handleBox = (await handle.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2 + 48, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => schedule('slim')).toEqual([at('11:30'), at('12:30')]);
  expect(await status('slim')).toBe('todo');

  const target = page.locator(`[data-drop-id="slot:${day}:14:00"]`);
  await target.scrollIntoViewIfNeeded();
  const from = (await card.getByRole('button', { name: '打开任务：清理测试用独立任务', exact: true }).boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 8, from.y + from.height / 2, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
  await page.mouse.up();
  await expect.poll(() => schedule('slim')).toEqual([at('14:00'), at('15:00')]);
  expect(await status('slim')).toBe('todo');
  await expect(detailTitle(page)).toHaveCount(0);
});
