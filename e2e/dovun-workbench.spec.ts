import { assistantHeaderAction } from './assistant-toolbar.js';
import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => {
    localStorage.setItem('dovun.theme', 'light');
    (window as any).__REACT_GRAB_DISABLED__ = true;
  });
});
test.afterAll(() => e2eDatabase.$disconnect());

test('new installation starts Today, captures its first task without a hidden list, and works without a model', async ({ page, request, isMobile }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '今天', exact: true })).toBeVisible();
  if (!isMobile) {
    await expect(page.getByRole('button', { name: '打开 AI 助手', exact: true })).toBeVisible();
    const library = page.getByRole('button', { name: '资料库', exact: true });
    await expect(library).toBeHidden();
    await page.locator('.dovun-nav-disclosure').filter({ hasText: '积累' }).locator('summary').click();
    await expect(library).toBeVisible();
  }
  const created = page.waitForResponse(response => response.url().endsWith('/api/tasks') && response.request().method() === 'POST');
  // Today has no always-visible capture row; 「新建任务」 opens the same capture form in a dialog.
  await expect(page.getByRole('textbox', { name: '任务名称', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '新建任务', exact: true }).click();
  const capture = page.getByRole('dialog', { name: '新建今天的任务' }).getByRole('textbox', { name: '任务名称', exact: true });
  await expect(capture).toBeFocused();
  await capture.fill('我的第一项工作');
  await capture.press('Enter');
  const response = await created;
  expect(response.ok()).toBe(true);
  const task = (await response.json()).data;
  expect(task.topicId).toBeNull();
  expect(task.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  await expect(page.getByRole('dialog', { name: '新建今天的任务' })).toHaveCount(0);
  await expect(page.getByTestId(`task-row-${task.id}`)).toBeVisible();
  const navigation = (await (await request.get(api + '/api/settings/mobile-navigation')).json()).data;
  expect(navigation.visibleViews).toEqual(['today', 'plan', 'topics', 'library']);
});

test('shared rail preserves chat draft and keeps all header controls reachable after composer focus', async ({ page, request, isMobile }) => {
  test.skip(isMobile, 'shared desktop rail');
  await request.patch(api + '/api/settings', { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'e2e-key' } });
  await page.goto('/');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问', exact: true });
  await input.fill('未发送的原草稿');
  await (await assistantHeaderAction(page, '关闭聊天')).click();
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  await expect(input).toHaveValue('未发送的原草稿');
  const task = (await (await request.post(api + '/api/tasks', { data: { title: '右栏验收任务', topicId: null } })).json()).data;
  await page.evaluate(() => { location.hash = '/inbox'; });
  await page.getByTestId(`task-row-${task.id}`).click();
  await page.getByRole('tablist', { name: '工作侧栏' }).getByRole('tab', { name: 'AI 助手', exact: true }).click();
  const rail = page.locator('.dovun-work-rail');
  for (const width of [1280, 1440]) {
    await page.setViewportSize({ width, height: width === 1280 ? 720 : 900 });
    await input.focus();
    await expect(assistant).toHaveCount(1);
    const bounds = await rail.boundingBox();
    for (const label of ['关闭工作侧栏', '放大到独立页']) {
      const button = rail.getByRole('button', { name: label, exact: true });
      await expect(button).toBeVisible();
      const rect = await button.boundingBox();
      expect(rect!.y).toBeGreaterThanOrEqual(bounds!.y);
      expect(rect!.y + rect!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height);
      await expect(button).toBeInViewport();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test('detail tabs keep the same editor and unsaved text mounted', async ({ page, request }) => {
  await page.route('**/api/v1/knowledge/brief?*', route => route.fulfill({ json: { data: { content: '# 当前简报\n已加载的工作上下文', manualNotes: '' }, error: null } }));
  const task = (await (await request.post(api + '/api/tasks', { data: { title: '页签草稿', description: '原文', topicId: null } })).json()).data;
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).click();
  const tabs = page.getByRole('tablist', { name: '任务详情', exact: true });
  const details = tabs.getByRole('tab', { name: '任务详情', exact: true });
  const materials = tabs.getByRole('tab', { name: '相关资料', exact: true });
  const context = tabs.getByRole('tab', { name: '工作上下文', exact: true });
  const editor = page.getByRole('textbox', { name: '详情', exact: true });
  await editor.fill('保留切换前的正文');
  await editor.evaluate(node => { node.setAttribute('data-test-instance', 'retained'); });
  await materials.click();
  await expect(editor).toBeHidden();
  await materials.press('ArrowRight');
  await expect(context).toBeFocused();
  await expect(context).toHaveCSS('outline-style', 'solid');
  await expect(page.getByRole('heading', { name: '当前简报', level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole('tabpanel', { name: '工作上下文', exact: true }).getByRole('heading', { name: '当前简报', level: 3, exact: true })).toBeVisible();
  await context.press('Home');
  await expect(details).toBeFocused();
  await details.press('End');
  await expect(context).toBeFocused();
  await details.click();
  await expect(editor).toContainText('保留切换前的正文');
  await expect(editor).toHaveAttribute('data-test-instance', 'retained');
});
