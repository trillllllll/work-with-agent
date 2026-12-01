import type { Page } from './fixtures.js';

export const taskPageMore = (page: Page) => page.locator('.dovun-page-header').getByRole('button', { name: /^更多/ });

export async function openTaskViews(page: Page) {
  await taskPageMore(page).click();
  await page.getByRole('menuitem', { name: '视图', exact: true }).click();
  return page.getByRole('group', { name: '视图', exact: true });
}

export async function selectTaskView(page: Page, name: '列表' | '看板' | '四象限') {
  const views = await openTaskViews(page);
  await views.getByRole('menuitemradio', { name, exact: true }).click();
}
