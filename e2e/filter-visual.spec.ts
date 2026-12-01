import { assistantHeaderAction } from './assistant-toolbar.js';
import { test, expect } from './fixtures.js';
import { resetE2eDatabase } from './database.js';

test.beforeEach(resetE2eDatabase);

test('筛选区在桌面和窄屏可折叠且不横向溢出', async ({ page }) => {
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/inbox');
  await expect(page.getByRole('menuitemradio', { name: '未完成', exact: true })).toHaveCount(0);
  await page.locator('.dovun-page-header').getByRole('button', { name: /^更多/ }).click();
  await expect(page.getByRole('menuitemradio', { name: '未完成', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitemradio', { name: '手动排序', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  expect(await fits()).toBe(false);
  await (await assistantHeaderAction(page, '关闭聊天')).click();
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto('/#/search');
  await page.locator('.dovun-page-header').getByRole('button', { name: /^更多/ }).click();
  await expect(page.getByRole('menuitemradio', { name: '全部清单', exact: true })).toBeVisible();
  await page.getByRole('menuitem', { name: '安排日期', exact: true }).press('Enter');
  await expect(page.getByLabel('安排日期从', { exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.dovun-page-header').getByRole('button', { name: '更多', exact: true })).toBeFocused();
  expect(await fits()).toBe(false);
  // Today only has filters; the scoped pages also have a View submenu.
  await page.goto('/#/today');
  await expect(page.getByRole('button', { name: '筛选', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await expect(page.getByRole('menuitemradio', { name: '全部清单', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitemradio', { name: '全部标签', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '视图', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: '清除筛选', exact: true })).toBeDisabled();
  await expect(page.getByRole('menuitemradio', { name: '未完成', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('安排日期从', { exact: true })).toHaveCount(0);
  expect(await fits()).toBe(false);
  await page.keyboard.press('Escape');
  await page.goto('/#/tags');
  await page.locator('.dovun-page-header').getByRole('button', { name: /^更多/ }).click();
  await expect(page.getByRole('menuitemradio', { name: '全部标签', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menuitemradio', { name: '全部清单', exact: true })).toBeVisible();
  expect(await fits()).toBe(false);
});

test('搜索菜单可用键盘打开、选择和清除，保留关键词并回到入口', async ({ page }) => {
  await page.goto('/#/search');
  const more = page.locator('.dovun-page-header').getByRole('button', { name: /^更多/ });
  const keyword = page.getByRole('textbox', { name: '搜索任务', exact: true });
  await keyword.fill('合成关键词');
  await expect(more).not.toHaveAttribute('data-filtered', 'true');
  await more.press('ArrowDown');
  const anyStatus = page.getByRole('menuitemradio', { name: '全部状态', exact: true });
  const incomplete = page.getByRole('menuitemradio', { name: '未完成', exact: true });
  await expect(anyStatus).toBeFocused();
  await expect(anyStatus).toHaveAttribute('aria-checked', 'true');
  await expect(incomplete).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('ArrowDown');
  // Radix roving focus moves on a setTimeout; wait for it so Enter lands on 未完成, not the already-checked 全部状态.
  await expect(incomplete).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(more).toHaveAttribute('data-filtered', 'true');
  await expect(page.getByTestId('task-filter-summary')).toHaveText('未完成');
  await expect(more).toBeFocused();
  await more.press('Enter');
  await expect(page.getByRole('menu')).toContainText('筛选 · 1');
  await expect(incomplete).toHaveAttribute('aria-checked', 'true');
  await expect(anyStatus).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('menuitem', { name: '清除筛选', exact: true }).press('Enter');
  await expect(more).toBeFocused();
  await expect(more).toHaveAccessibleName('更多');
  await expect(page.getByTestId('task-filter-summary')).toHaveCount(0);
  await expect(keyword).toHaveValue('合成关键词');
});
