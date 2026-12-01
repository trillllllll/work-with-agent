import { test, expect, type Locator, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// Page hierarchy v2 (reference page-visual-hierarchy-v2, variant "new") on the production planning page.
// Same timeline shape as the reference fixture: Friday 2026-10-23, now 13:20; titles are neutral test data.
const day = '2026-10-23';
const at = (time: string) => `${day}T${time}`;

test.use({ timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date(`${day}T13:20:00+08:00`));
  await e2eDatabase.task.createMany({ data: [
    { id: 'v2-done', title: '已完成安排', status: 'done', scheduledStart: at('09:00'), scheduledEnd: at('09:30'), dueDate: day },
    { id: 'v2-current', title: '进行中安排', scheduledStart: at('13:00'), scheduledEnd: at('13:45'), dueDate: day },
    { id: 'v2-next', title: '下一项安排', scheduledStart: at('14:00'), scheduledEnd: at('15:00'), dueDate: day },
    { id: 'v2-later', title: '稍后安排', scheduledStart: at('16:00'), scheduledEnd: at('16:30'), dueDate: day },
    { id: 'v2-last', title: '最后安排', scheduledStart: at('17:00'), scheduledEnd: at('17:30'), dueDate: day },
    { id: 'v2-overdue', title: '逾期事项', dueDate: '2026-10-22' },
    { id: 'v2-unplanned', title: '未安排事项' },
  ] });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

/**
 * The v2 "next" outline is `1.5px solid var(--foreground)` on all four sides. Browsers snap border widths
 * to whole device pixels (1.5px reads back as 1px at DPR 1 and about 1.14px at DPR 2.625), so the check is the
 * design itself: a full solid ring in the foreground colour, at least as thick as a plain card's border,
 * and never wider than the specified 1.5px.
 */
async function expectFocusRing(next: Locator, plain: Locator) {
  const ring = await next.evaluate((el) => {
    const style = getComputedStyle(el);
    const probe = document.createElement('span');
    probe.style.color = 'var(--foreground)';
    el.appendChild(probe);
    const foreground = getComputedStyle(probe).color;
    probe.remove();
    return {
      sides: (['Top', 'Right', 'Bottom', 'Left'] as const).map((side) => ({
        width: parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)),
        style: style.getPropertyValue(`border-${side.toLowerCase()}-style`),
        color: style.getPropertyValue(`border-${side.toLowerCase()}-color`),
      })),
      foreground,
    };
  });
  const plainWidth = await plain.evaluate((el) => parseFloat(getComputedStyle(el).borderTopWidth));
  for (const side of ring.sides) {
    expect(side.style).toBe('solid');
    expect(side.color).toBe(ring.foreground);
    expect(side.width).toBeGreaterThanOrEqual(plainWidth);
    expect(side.width).toBeLessThanOrEqual(1.5);
  }
  // Full ring: every side has the same snapped width.
  expect(new Set(ring.sides.map((side) => side.width)).size).toBe(1);
  // High contrast against the plain card outline.
  expect(await plain.evaluate((el) => getComputedStyle(el).borderTopColor)).not.toBe(ring.foreground);
}

async function openPlan(page: Page, mode: 'day' | 'week') {
  await page.addInitScript((value) => localStorage.setItem('dovun.plan.mode', value), mode);
  await page.goto('/#/plan');
  await expect(page.locator(`[data-plan-mode="${mode}"]`)).toHaveAttribute('aria-pressed', 'true');
}

test('focus line, navigation row and notice come from real tasks', async ({ page }) => {
  await openPlan(page, 'week');
  const focus = page.getByTestId('plan-focus');
  await expect(focus.locator('.plan-focus-kicker')).toHaveText('下一项 · 今天 10月23日 周五');
  await expect(focus.getByRole('heading', { level: 1 })).toHaveText('14:00 下一项安排');
  await expect(focus.locator('.plan-focus-sub')).toHaveText('40 分钟后开始。正在进行：进行中安排（到 13:45）。今天还剩 4 项。');
  // One solid button in the focus area; display settings stay in "…".
  await expect(focus.getByRole('button', { name: '新建任务', exact: true })).toBeVisible();
  await expect(focus.getByRole('button', { name: '更多规划操作', exact: true })).toBeVisible();

  const nav = page.getByTestId('plan-navrow');
  await expect(nav.getByRole('button', { name: /^选择日期/ })).toHaveText('10月19日 – 25日');
  await expect(nav.getByRole('group', { name: '视图' })).toBeVisible();

  const notice = page.getByTestId('plan-notice');
  // The reference's "schedule for today" button has no production action and is not shown.
  await expect(notice.getByRole('button')).toHaveCount(1);
  if (page.viewportSize()!.width <= 639) {
    await expect(notice).toHaveText('待安排 1 项有逾期');
    await expect(notice).not.toContainText('逾期事项');
    await expect(notice.getByRole('button', { name: /^待安排 1 项/ })).toHaveAttribute('aria-expanded', 'false');
    await notice.getByRole('button', { name: /^待安排/ }).click();
    const sheet = page.getByRole('dialog', { name: '待安排', exact: true });
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText('逾期 1 天');
    await expect(sheet).toContainText('逾期事项');
  } else {
    await expect(notice).toContainText('逾期 1 天');
    await expect(notice).toContainText('逾期事项');
    await expect(notice.getByRole('button', { name: /^待安排还有 1 项/ })).toHaveAttribute('aria-expanded', 'false');
    await notice.getByRole('button', { name: /^待安排/ }).click();
    await expect(page.getByRole('complementary', { name: '待安排任务' })).toBeVisible();
  }
});

test('week grid: today is wider and marks the current and next items', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openPlan(page, 'week');
  const today = page.locator(`[data-testid="time-band-day"][data-date="${day}"]`);
  const other = page.locator('[data-testid="time-band-day"][data-date="2026-10-22"]');
  await expect(today).toHaveAttribute('data-today', 'true');
  const [todayBox, otherBox] = [await today.boundingBox(), await other.boundingBox()];
  expect(todayBox!.width / otherBox!.width).toBeGreaterThan(1.6);
  // Columns are separated by spacing, not by vertical rules.
  expect(todayBox!.x - (otherBox!.x + otherBox!.width)).toBeGreaterThanOrEqual(3.5);

  const card = (id: string) => page.locator(`[data-testid="task-block"][data-task-id="${id}"]`);
  await expect(card('v2-current')).toHaveAttribute('data-focus', 'current');
  await expect(card('v2-next')).toHaveAttribute('data-focus', 'next');
  await expectFocusRing(card('v2-next'), card('v2-later'));
  await expect(card('v2-later')).not.toHaveAttribute('data-focus', /.+/);
  await expect(page.locator('.plan-now-label')).toHaveText('13:20 现在');
  await expect(page.locator('.plan-now-label')).toBeVisible();
  await expect(page.locator('.plan-day-column-head[data-today] .plan-day-number')).toHaveCSS('font-size', '16px');
});

test('without a next item the header keeps the existing period title', async ({ page }) => {
  await page.clock.setFixedTime(new Date(`${day}T18:00:00+08:00`));
  await openPlan(page, 'day');
  await expect(page.getByTestId('plan-focus').getByRole('heading', { level: 1 })).toHaveText('10/23 · 周五');
  await expect(page.getByTestId('plan-focus').locator('.plan-focus-sub')).toHaveCount(0);
});

test.describe('phone day agenda (v2 PlanAgenda)', () => {
  test.use({ planPhoneDay: 'agenda', viewport: { width: 390, height: 844 } });

  test('lists all-day and timed items with the now line, next and in-progress marks; rows open the real task', async ({ page }) => {
    await e2eDatabase.task.create({ data: { id: 'v2-allday', title: '全天事项', dueDate: day } });
    await openPlan(page, 'day');
    const agenda = page.getByTestId('plan-agenda');
    await expect(agenda).toBeVisible();
    await expect(page.getByTestId('timeline-scroll')).toHaveCount(0);
    const rows = agenda.locator('.plan-agenda-row');
    // Default preference (dovun.plan.showCompleted unset = off): the planning query leaves completed tasks out.
    await expect(rows.locator('.plan-agenda-title')).toHaveText(['全天事项', '进行中安排', '下一项安排', '稍后安排', '最后安排']);
    await expect(agenda.locator('.plan-agenda-row[data-done]')).toHaveCount(0);
    await expect(rows.first().locator('.plan-agenda-time')).toHaveText('全天');

    // Turning on "显示已完成" in the production planning menu brings the completed item back as a struck-through row.
    await page.getByRole('button', { name: '更多规划操作', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true }).click();
    await expect(rows.locator('.plan-agenda-title')).toHaveText(['全天事项', '已完成安排', '进行中安排', '下一项安排', '稍后安排', '最后安排']);
    const done = agenda.locator('.plan-agenda-row[data-done]');
    await expect(done).toHaveCount(1);
    await expect(done.locator('.plan-agenda-time')).toHaveText('09:00');
    await expect(done.locator('.plan-agenda-title')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(done.locator('.plan-agenda-title')).toHaveCSS('font-weight', '450');
    // A completed item is never the current or next one.
    await expect(done).not.toHaveAttribute('data-next');
    await expect(done).not.toHaveAttribute('data-current');
    expect(await page.evaluate(() => localStorage.getItem('dovun.plan.showCompleted'))).toBe('true');
    const current = agenda.locator('.plan-agenda-row[data-current]');
    await expect(current.locator('.plan-agenda-meta')).toHaveText('进行中 · 到 13:45');
    await expect(current.getByText('进行中', { exact: true })).toBeVisible();
    const next = agenda.locator('.plan-agenda-row[data-next]');
    await expect(next.locator('.plan-agenda-time')).toHaveText('14:00');
    await expect(next.locator('.plan-agenda-meta')).toHaveText('40 分钟后开始 · 到 15:00');
    await expect(next.getByText('下一项', { exact: true })).toBeVisible();
    await expect(next.locator('.plan-agenda-title')).toHaveCSS('font-size', '16px');
    // The now line sits right before the next item.
    await expect(page.getByTestId('plan-agenda-now')).toHaveText('13:20 现在');
    expect(await page.getByTestId('plan-agenda-now').evaluate((el) => el.parentElement?.querySelector('.plan-agenda-row')?.getAttribute('data-next'))).toBe('true');
    await next.click();
    await expect(page.getByRole('dialog', { name: '任务详情', exact: true }).getByLabel('任务标题', { exact: true })).toHaveValue('下一项安排');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test('the time grid stays one switch away, with drag targets and the day/week/month switch', async ({ page }) => {
    await openPlan(page, 'day');
    await page.getByRole('button', { name: '在时间格中调整', exact: true }).click();
    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await expect(page.locator(`[data-drop-id="slot:${day}:14:00"]`)).toHaveCount(1);
    await expect(page.getByTestId('plan-agenda')).toHaveCount(0);
    // The choice persists; the menu switches back to the list.
    await page.reload();
    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await page.getByRole('button', { name: '更多规划操作', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: '按时间格显示', exact: true }).click();
    await expect(page.getByTestId('plan-agenda')).toBeVisible();
    // Week and month keep their own views on the phone.
    await page.getByRole('button', { name: '周', exact: true }).click();
    await expect(page.getByTestId('plan-agenda')).toHaveCount(0);
    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await page.getByRole('button', { name: '日', exact: true }).click();
    await expect(page.getByTestId('plan-agenda')).toBeVisible();
  });
});

for (const width of [320, 390]) {
  test(`phone keeps the time grid and puts title actions on the right at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openPlan(page, 'day');
    const focus = page.getByTestId('plan-focus');
    const title = focus.getByRole('heading', { level: 1 });
    const titleGroup = title.locator('..');
    const add = focus.getByRole('button', { name: '新建任务', exact: true });
    const more = focus.getByRole('button', { name: '更多规划操作', exact: true });
    await expect(title).toHaveText('14:00 下一项安排');
    await expect(title).toBeVisible();
    await expect(add).toBeVisible();
    await expect(more).toBeVisible();
    await expect(title).toHaveCSS('font-size', '22px');

    // The date eyebrow can wrap above the heading. The actions must stay in the
    // same header row as that whole title group, not align to a specific line of text.
    const [titleBox, addBox, moreBox, focusBox] = await Promise.all([titleGroup.boundingBox(), add.boundingBox(), more.boundingBox(), focus.boundingBox()]);
    expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(addBox!.x + 1);
    expect(addBox!.x + addBox!.width).toBeLessThanOrEqual(moreBox!.x + 1);
    for (const action of [addBox!, moreBox!]) {
      expect(action.y).toBeLessThan(titleBox!.y + titleBox!.height);
      expect(action.y + action.height).toBeGreaterThan(titleBox!.y);
      expect(action.x).toBeGreaterThanOrEqual(0);
      expect(action.x + action.width).toBeLessThanOrEqual(width + 1);
    }
    const rightPadding = await focus.evaluate(el => parseFloat(getComputedStyle(el).paddingRight));
    expect(Math.abs(moreBox!.x + moreBox!.width - (focusBox!.x + focusBox!.width - rightPadding))).toBeLessThanOrEqual(1);
    expect(Math.abs(addBox!.y + addBox!.height / 2 - moreBox!.y - moreBox!.height / 2)).toBeLessThanOrEqual(1);

    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await expect(page.locator(`[data-drop-id="slot:${day}:14:00"]`)).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
