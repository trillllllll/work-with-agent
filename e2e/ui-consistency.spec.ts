import { test, expect, type Page } from './fixtures.js';
import { assistantHeaderAction, assistantMenuItem } from './assistant-toolbar.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

test.beforeEach(async ({ page, isMobile }) => {
  await resetE2eDatabase();
  await page.setViewportSize({ width: isMobile ? 320 : 1440, height: 900 });
});
test.afterAll(() => e2eDatabase.$disconnect());

test('收集箱看板可以完成和重开，状态与详情各自独立', async ({ page, isMobile }) => {
  const task = await e2eDatabase.task.create({ data: { title: '核对样品' } });
  await page.goto('/#/inbox');
  await page.locator('.dovun-page-header').getByRole('button', { name: '更多', exact: true }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  // The task-header branch nests these same radio choices under a view submenu.
  const viewMenu = page.getByRole('menuitem', { name: '视图', exact: true });
  if (await viewMenu.isVisible()) await viewMenu.click();
  await page.getByRole('menuitemradio', { name: '看板', exact: true }).click();
  const card = page.getByTestId(`task-card-${task.id}`);
  const status = card.getByRole('combobox');
  const detail = page.getByRole('button', { name: '关闭工作侧栏', exact: true });
  for (const [label, saved] of [['完成任务', 'done'], ['重开任务', 'todo']]) {
    const check = card.getByRole('checkbox', { name: `${label}：核对样品` });
    if (isMobile) {
      const hit = check.locator('..');
      const bounds = await hit.boundingBox();
      expect(bounds?.width).toBeGreaterThanOrEqual(44);
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
      await hit.tap();
    } else await check.click();
    await expect.poll(async () => (await e2eDatabase.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe(saved);
    await expect(detail).toHaveCount(0);
  }
  await status.click();
  await page.getByRole('option', { name: '进行中', exact: true }).click();
  await expect(status).toHaveText('进行中');
  await expect(detail).toHaveCount(0);
  await card.getByRole('button', { name: '任务操作：核对样品', exact: true }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(detail).toHaveCount(0);
  await page.keyboard.press('Escape');
  for (const target of ['title', 'padding']) {
    if (target === 'title') await card.getByRole('button', { name: '核对样品', exact: true }).click();
    else await card.click({ position: { x: 7, y: 10 } });
    await expect(detail).toBeVisible();
    await expect(card).toHaveAttribute('data-selected', 'true');
    await detail.click();
    await expect(card).not.toHaveAttribute('data-selected', 'true');
  }
});

test('四象限区分已完成任务被隐藏与真正空格', async ({ page }) => {
  await e2eDatabase.task.create({ data: { title: '已核对样品', priority: 'high', status: 'done' } });
  await page.goto('/#/quadrant');
  const lane = page.getByRole('region', { name: '重要且紧急，立即处理', exact: true });
  await expect(lane.getByTestId('quadrant-count-high')).toHaveText('0');
  await expect(lane.getByText('已隐藏 1 项已完成任务')).toBeVisible();
  await expect(page.getByRole('region', { name: '重要但不紧急，计划安排' }).getByText('拖动任务到这里')).toBeVisible();
  await page.locator('.dovun-page-header').getByRole('button', { name: '更多' }).click();
  await page.getByRole('menuitemcheckbox', { name: '显示已完成' }).click();
  await expect(lane.getByTestId('quadrant-count-high')).toHaveText('1');
  await lane.getByText('已完成 · 1', { exact: true }).click();
  await expect(lane.getByRole('button', { name: '已核对样品', exact: true })).toBeVisible();
});

test('资料库清除筛选、清除搜索与离开空文件夹是三个独立动作', async ({ page }) => {
  const now = new Date().toISOString();
  const folder = await e2eDatabase.libraryFolder.create({ data: {
    id: 'empty-folder', name: '合成文件夹', normalizedName: '合成文件夹', createdAt: now, updatedAt: now,
  } });
  await page.addInitScript(id => sessionStorage.setItem('wwa.library', JSON.stringify({
    folderId: id, query: '合成关键词', kind: 'link',
  })), folder.id);
  await page.goto('/#/library');
  const list = page.getByTestId('library-list');
  const search = page.getByRole('searchbox', { name: '搜索资料' });
  await expect(list.getByText('没有符合条件的资料')).toBeVisible();
  await list.getByRole('button', { name: '清除筛选', exact: true }).click();
  await expect(search).toHaveValue('合成关键词');
  await expect(list.getByRole('button', { name: '清除筛选' })).toHaveCount(0);
  await list.getByRole('button', { name: '清除搜索' }).click();
  await expect(search).toBeFocused();
  await expect(list.getByText('「合成文件夹」中还没有资料。')).toBeVisible();
  await list.getByRole('button', { name: '查看全部资料' }).click();
  await expect(list.getByText('资料库中还没有资料。')).toBeVisible();
  await expect(list.getByRole('button', { name: '清除筛选' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

async function openHistory(page: Page, viaMenu: boolean) {
  if (viaMenu) await (await assistantMenuItem(page, '历史对话')).click();
  else await (await assistantHeaderAction(page, '历史对话')).click();
  return page.getByRole('dialog', { name: '历史对话' });
}

for (const identity of ['work', 'study'] as const) {
  test(`${identity} 对话历史标出当前会话，切换后只标记新会话`, async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
    const now = new Date().toISOString();
    for (const title of ['样本甲', '样本乙']) {
      const session = await e2eDatabase.conversation.create({ data: { identityId: identity, createdAt: now, updatedAt: now } });
      await e2eDatabase.message.create({ data: { conversationId: session.id, role: 'user', content: title, createdAt: now } });
    }
    await page.goto('/#/chat');
    if (identity === 'study') {
      await (await assistantMenuItem(page, '学习助手')).click();
      await expect(page.getByTestId('ai-assistant').getByRole('heading', { name: '学习助手', exact: true }).first()).toBeVisible();
    }
    const viaMenu = Boolean(isMobile) || identity === 'study';
    for (const title of ['样本甲', '样本乙']) {
      let history = await openHistory(page, viaMenu);
      await history.getByRole('button', { name: new RegExp(title) }).click();
      await expect(history).toHaveCount(0);
      history = await openHistory(page, viaMenu);
      const current = history.locator('button[aria-current="page"]');
      await expect(current).toHaveCount(1);
      await expect(current).toContainText(title);
      await expect(current).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await page.keyboard.press('Escape');
    }
  });
}
