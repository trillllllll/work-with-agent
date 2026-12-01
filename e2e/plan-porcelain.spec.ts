import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

test.use({ colorScheme: 'light' });

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => {
    (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true;
  });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

test('production planning and task pages share the porcelain preview skin', async ({ page }) => {
  // v2 title sizes: 26px, and 22px under the phone breakpoint (< 640px).
  const titleSize = (page.viewportSize()?.width ?? 1280) < 640 ? '22px' : '26px';
  await page.goto('/#/plan');
  await expect(page.getByRole('button', { name: /^选择日期/ })).toBeVisible();
  await expect(page.locator('main.dovun-main[data-page="plan"]')).toHaveCSS('background-image', /linear-gradient/);
  // v2 hierarchy: the focus line replaces the serif date title; the period label is plain 13px text.
  await expect(page.locator('.plan-focus-title')).toHaveCSS('font-size', titleSize);
  await expect(page.locator('.plan-nav-label')).toHaveCSS('font-size', '13px');
  expect(await page.locator('html').evaluate(element => getComputedStyle(element).getPropertyValue('--preview-face').trim())).toBe('#fffdf8');

  await e2eDatabase.task.create({ data: { id: 'porcelain-later', title: '瓷面稍后' } });
  await page.goto('/#/inbox');
  // v2 hierarchy: the inbox focus title is the plain 26px/650 sans title, not the serif page title.
  await expect(page.locator('.dovun-page-header h1')).toHaveCSS('font-size', titleSize);
  await expect(page.locator('.dovun-page-header h1')).not.toHaveCSS('font-family', /Songti SC/);
  await expect(page.locator('main.dovun-main[data-page="inbox"]')).toHaveCSS('background-image', /linear-gradient/);
  // v2 groups: the porcelain sheet sits on each group sheet instead of one list surface.
  await expect(page.locator('.dovun-task-content .inbox-groups .inbox-group-rows').first()).toHaveCSS('background-image', /linear-gradient/);

  await page.evaluate(() => document.documentElement.classList.add('dark'));
  expect(await page.locator('html').evaluate(element => getComputedStyle(element).getPropertyValue('--preview-face').trim())).toBe('');
});

test('the narrow dark planning view uses the v2 phone focus typography', async ({ page }) => {
  await page.setViewportSize({ width: 497, height: 868 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/#/plan');
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await page.getByRole('button', { name: '日', exact: true }).click();
  const date = page.getByRole('button', { name: /^选择日期/ });
  await expect(date).toHaveCSS('font-size', '13px');
  await expect(date).toHaveCSS('font-weight', '500');
  await expect(page.locator('.plan-focus-title')).toHaveCSS('font-size', '22px');
  await expect(page.locator('.plan-focus')).toHaveCSS('flex-direction', 'column');
  expect(await page.locator('html').evaluate(element => getComputedStyle(element).getPropertyValue('--preview-face').trim())).toBe('');
});

test('dark workspace pages share the demo heading typography', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  // The inbox left this list for the v2 focus title (covered in plan-visual-hierarchy.spec).
  for (const route of ['today', 'library', 'stats', 'focus']) {
    await page.goto('/#/' + route);
    const heading = page.locator('main[data-page="' + route + '"]').getByRole('heading', { level: 1 });
    await expect(heading).toBeVisible();
    await expect(heading).toHaveCSS('font-family', /Songti SC/);
  }
  await expect(page.getByTestId('focus-remaining')).toHaveCSS('font-family', /Bodoni 72/);
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  expect(await page.locator('html').evaluate(element => getComputedStyle(element).getPropertyValue('--preview-face').trim())).toBe('');
});

test('narrow task and settings dialogs use the shared layout', async ({ page }) => {
  await page.setViewportSize({ width: 497, height: 868 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const now = new Date().toISOString();
  await e2eDatabase.task.create({ data: { id: 'porcelain-modal-task', title: '任务详情排版', createdAt: now, updatedAt: now } });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '任务详情排版', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail.getByLabel('任务标题', { exact: true })).toHaveCSS('font-size', '20px');
  await expect(detail.locator('.task-info-rows')).toHaveCSS('border-radius', '10px');

  await page.goto('/#/settings');
  await expect(page.locator('.workspace-modal-title')).toHaveCSS('font-family', /Songti SC/);
  await page.goto('/#/settings/model');
  await expect(page.locator('.workspace-modal-detail-title')).toHaveCSS('font-family', /Songti SC/);
});

test('planning date title and controls do not overlap when opening the AI assistant', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop assistant rail');
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem('dovun.plan.mode', 'day');
  });

  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto('/#/plan');
    await expect(page.getByTestId('calendar-horizontal-scroll')).toBeVisible();
    const assistant = page.getByRole('button', { name: '打开 AI 助手', exact: true });
    const rail = page.locator('.dovun-work-rail[data-chat]');
    await expect(rail).toHaveCount(0);
    await page.getByRole('button', { name: '日', exact: true }).click();
    const title = page.locator('.plan-nav-label');
    const visibleDate = async () => {
      const titleBox = (await title.boundingBox())!;
      const toolbar = (await page.locator('.plan-view-switch').boundingBox())!;
      // Either one horizontal row with enough room, or two separate rows.
      expect(titleBox.x + titleBox.width <= toolbar.x + 1 ||
        titleBox.y + titleBox.height <= toolbar.y + 1).toBe(true);
      expect(await title.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })).toBe(true);
    };

    await visibleDate();
    await assistant.click();
    await expect(rail).toBeVisible();
    await expect.poll(async () => (await page.locator('.plan-page').boundingBox())!.width).toBeLessThan(1000);
    await visibleDate();
    await page.getByRole('button', { name: '周', exact: true }).click();
    await visibleDate();
    await rail.getByRole('button', { name: '关闭聊天', exact: true }).click();
    await expect(rail).toHaveCount(0);
    await visibleDate();
  }
});
