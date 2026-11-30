import { assistantHeaderAction } from './assistant-toolbar.js';
import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => { (window as any).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(() => e2eDatabase.$disconnect());

test('同一助手放大缩小保留输入、手动附件及页面，直接进入没有尺寸控件', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const original = Element.prototype.animate;
    (window as any).__assistantTransitions = 0;
    Element.prototype.animate = function (...args: any[]) {
      if (this instanceof HTMLElement && this.dataset.testid === 'ai-assistant') (window as any).__assistantTransitions += 1;
      return original.apply(this, args as any);
    };
  });
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  await assistant.getByLabel('向 AI 提问').fill('保留这段没有发送的草稿');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('dovun-open-assistant', { detail: { attachment: { id: 'reference-draft', title: '手动附加', kind: 'draft', text: '尚未保存', unsaved: true } } })));
  await (await assistantHeaderAction(page, '放大到独立页')).click();
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(assistant).toHaveAttribute('data-presentation', 'expanded');
  // 手机上助手如今从 3/4 底部抽屉放大到独立页，尺寸真的变了，过渡与桌面一样播放一次。
  expect(await page.evaluate(() => (window as any).__assistantTransitions)).toBe(1);
  await expect(assistant.getByLabel('向 AI 提问')).toHaveValue('保留这段没有发送的草稿');
  const attachments = assistant.locator('[data-composer-attachments]');
  await expect(attachments.getByText('手动附加 · 未保存草稿', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '打开 AI 助手', exact: true })).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await (await assistantHeaderAction(page, '缩小回原页面')).click();
  await expect(page).toHaveURL(/#\/plan$/);
  await expect(assistant).toHaveAttribute('data-presentation', 'side');
  expect(await page.evaluate(() => (window as any).__assistantTransitions)).toBe(1);
  await expect(assistant.getByLabel('向 AI 提问')).toHaveValue('保留这段没有发送的草稿');
  await expect(attachments.getByText('手动附加 · 未保存草稿', { exact: true })).toBeVisible();
  await page.goto('/#/chat');
  await expect(assistant).toHaveAttribute('data-presentation', 'direct');
  await expect(assistant.getByRole('button', { name: /放大|缩小|收起助手|返回/ })).toHaveCount(0);
  await page.keyboard.press('Control+Shift+L');
  await expect(assistant.getByLabel('向 AI 提问')).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  await page.screenshot({ path: `/tmp/wwa-assistant-direct-${test.info().project.name}.png`, fullPage: true });
});

test('助手放大缩小后回到原设置页，模型配置卡片保持', async ({ page }) => {
  const profile = { id: 'p1', name: '默认配置', baseUrl: 'https://example.invalid/saved', model: 'saved-model', contextWindow: null, apiKeyConfigured: true, apiKeyMasked: 'e2e...key' };
  await page.route('**/api/settings', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ json: { data: { baseUrl: profile.baseUrl, model: profile.model, apiKeyConfigured: true, apiKeyMasked: profile.apiKeyMasked, profiles: [profile], activeProfileId: profile.id }, error: null } });
  });
  await page.goto('/#/settings/model');
  const category = page.getByTestId('settings-category');
  await expect(category.getByText('https://example.invalid/saved').first()).toBeVisible();
  // 桌面是设置弹层头部的 AI 助手按钮，手机是工作区悬浮球
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click();
  await (await assistantHeaderAction(page, '放大到独立页')).click();
  await expect(page.getByTestId('assistant-page')).toBeVisible();
  await (await assistantHeaderAction(page, '缩小回原页面')).click();
  await expect(page).toHaveURL(/#\/settings\/model$/);
  // 手机上缩回后助手会以浮层重新打开，关掉它再验收设置页
  await (await assistantHeaderAction(page, /^(关闭聊天|返回当前页面)$/)).click({ timeout: 5_000 }).catch(() => undefined);
  await expect(category.getByText('https://example.invalid/saved').first()).toBeVisible();
});

test('迟到的模型设置刷新只更新卡片列表，不改动打开中的编辑草稿', async ({ page }) => {
  let hold = false, started = false;
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const profile = { id: 'p1', name: '默认配置', baseUrl: 'https://example.invalid/saved', model: 'saved-model', contextWindow: null, apiKeyConfigured: true, apiKeyMasked: 'e2e...key' };
  const settings = { baseUrl: profile.baseUrl, model: profile.model, apiKeyConfigured: true, apiKeyMasked: profile.apiKeyMasked, profiles: [profile], activeProfileId: profile.id };
  await page.route('**/api/settings', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const data = { ...settings, profiles: [{ ...profile, model: settings.model }] };
    if (hold) { started = true; await gate; }
    await route.fulfill({ json: { data, error: null } });
  });
  try {
    await page.goto('/#/settings/model');
    const category = page.getByTestId('settings-category');
    await category.getByRole('article').getByRole('button', { name: '编辑', exact: true }).click();
    const url = page.getByLabel('接口地址', { exact: true });
    const model = page.getByLabel('模型名称', { exact: true });
    const key = page.getByLabel('API Key', { exact: true });
    await expect(url).toHaveValue(profile.baseUrl);
    await expect(model).toHaveValue('saved-model');
    await url.fill('https://example.invalid/local-draft');
    await key.fill('local-unsaved-key');
    await url.evaluate(element => element.setAttribute('data-test-instance', 'retained'));
    hold = true;
    settings.model = 'refreshed-model';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => started).toBe(true);
    release();
    // 卡片列表吃到了迟到的刷新，弹层里的草稿保持原样
    await expect(category.getByText('refreshed-model').first()).toBeVisible();
    await expect(model).toHaveValue('saved-model');
    await expect(url).toHaveValue('https://example.invalid/local-draft');
    await expect(key).toHaveValue('local-unsaved-key');
    await expect(url).toHaveAttribute('data-test-instance', 'retained');
  } finally { release(); }
});

test('新建配置保存成功后关闭弹层并展示服务端结果，等待期间的新输入不回传', async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let stored: Record<string, unknown> = { baseUrl: '', model: '', apiKeyConfigured: false, apiKeyMasked: null, profiles: [], activeProfileId: '' };
  await page.route('**/api/settings/profiles', async route => {
    if (route.request().method() === 'POST') {
      const submitted = route.request().postDataJSON() as Record<string, unknown>;
      requests.push(submitted);
      if (requests.length === 1) await gate;
      const profile = { id: 'p1', name: submitted.name, baseUrl: String(submitted.baseUrl).replace(/\/$/, ''), model: submitted.model, contextWindow: null, apiKeyConfigured: true, apiKeyMasked: 'sub...key' };
      stored = { ...stored, baseUrl: profile.baseUrl, model: profile.model, apiKeyConfigured: true, apiKeyMasked: profile.apiKeyMasked, profiles: [profile], activeProfileId: 'p1' };
    }
    await route.fulfill({ json: { data: stored, error: null } });
  });
  try {
    await page.goto('/#/settings/model');
    const category = page.getByTestId('settings-category');
    await category.getByRole('button', { name: '新建配置' }).click();
    await page.getByLabel('配置名称').fill('Mock');
    const url = page.getByLabel('接口地址', { exact: true });
    const model = page.getByLabel('模型名称', { exact: true });
    const key = page.getByLabel('API Key', { exact: true });
    await url.fill('https://example.invalid/submitted/');
    await model.fill('submitted-model');
    await key.fill('submitted-key');
    await page.getByRole('button', { name: '测试连接并保存' }).click();
    await expect.poll(() => requests.length).toBe(1);
    // 等待回包期间的新输入只留在本地，请求体里没有 newer 草稿
    await model.fill('newer-model-draft');
    await key.fill('newer-key-draft');
    expect(requests[0]).toEqual({ name: 'Mock', baseUrl: 'https://example.invalid/submitted/', model: 'submitted-model', contextWindow: null, apiKey: 'submitted-key' });
    release();
    await expect(page.getByText('已保存，连接测试通过。')).toBeVisible();
    await expect(page.getByLabel('接口地址', { exact: true })).toHaveCount(0); // 弹层已关闭
    await expect(category.getByText('submitted-model').first()).toBeVisible(); // 卡片展示服务端结果
    await expect(category.getByText('newer-model-draft')).toHaveCount(0); // 未提交的新草稿随弹层丢弃
  } finally { release(); }
});

test('任务编辑器放大缩小时保留同一个节点和草稿', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const task = (await (await request.post(`${api}/api/tasks`, { data: { title: '编辑中的任务' } })).json()).data;
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '编辑中的任务', exact: true }).click();
  const title = page.getByLabel('任务标题', { exact: true });
  await title.fill('保留编辑草稿');
  await title.evaluate((element) => (element as any).__retainedMarker = 'original');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  await (await assistantHeaderAction(page, '放大到独立页')).click();
  await expect(title).toBeHidden();
  await (await assistantHeaderAction(page, '缩小回原页面')).click();
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await expect(title).toHaveValue('保留编辑草稿');
  expect(await title.evaluate((element) => (element as any).__retainedMarker)).toBe('original');
});


test('知识页新建的文档在放大缩小后保留标题、未确认保存的正文和路由', async ({ page }) => {
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  await page.route('**/api/v1/library/resources', async route => {
    if (route.request().method() !== 'POST' || held) return route.continue();
    held = true;
    await gate;
    await route.continue();
  });
  try {
    await page.goto('/#/knowledge/materials?topicId=inbox');
    await page.getByRole('button', { name: '新建文档', exact: true }).click();
    const title = page.getByRole('textbox', { name: '文档标题', exact: true });
    await expect(title).toBeFocused();
    await page.keyboard.type('未提交材料标题');
    const body = page.getByRole('textbox', { name: '文档正文', exact: true });
    const text = '放大助手前写下的正文，含中文、标点和 emoji 📝。';
    await body.fill(text);
    await body.evaluate(element => element.setAttribute('data-regression-instance', 'original'));
    await expect.poll(() => held).toBe(true);
    // The create request is still held: server reloads cannot stand in for retaining this editor.
    await expect(page).toHaveURL(/#\/library\?resource=/);
    const route = page.url();
    await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
    await (await assistantHeaderAction(page, '放大到独立页')).click();
    await (await assistantHeaderAction(page, '缩小回原页面')).click();
    await expect(page).toHaveURL(route);
    await (await assistantHeaderAction(page, /^(关闭聊天|返回当前页面)$/)).click();
    await expect(title).toHaveValue('未提交材料标题');
    await expect(body).toHaveText(text);
    await expect(body).toHaveAttribute('data-regression-instance', 'original');
    release();
    await expect(page.getByTestId('document-save-state')).toHaveText('已保存到 Dovun');
    await page.reload();
    await expect(title).toHaveValue('未提交材料标题');
    await expect(body).toHaveText(text);
  } finally { release(); }
});

test('规划日期、模式和时间网格滚动在放大缩小后保持', async ({ page }) => {
  await page.goto('/#/plan');
  await page.locator('[data-plan-mode=day]').click();
  await page.getByRole('button', { name: '下一段', exact: true }).click();
  await page.getByRole('button', { name: '下一段', exact: true }).click();
  const scroller = page.getByTestId('timeline-scroll');
  await scroller.evaluate((node) => { node.scrollTop = 350; (node as any).__preserved = true; });
  const day = await page.getByTestId('time-band-day').first().getAttribute('data-date');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  await (await assistantHeaderAction(page, '放大到独立页')).click();
  await (await assistantHeaderAction(page, '缩小回原页面')).click();
  await (await assistantHeaderAction(page, /^(关闭聊天|返回当前页面)$/)).click();
  await expect(page.locator('[data-plan-mode=day]')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.getByTestId('time-band-day').first().getAttribute('data-date')).toBe(day);
  expect(await scroller.evaluate((node) => ({ top: node.scrollTop, retained: (node as any).__preserved }))).toEqual({ top: 350, retained: true });
});

test('Brave 设置保存后只回显遮罩，可刷新并清除', async ({ page }) => {
  await page.goto('/#/settings/model');
  const section = page.getByRole('region', { name: '图片搜索设置' });
  const field = section.getByLabel('Brave 图片搜索 API Key');
  await field.fill('e2e-brave-credential-9876');
  await section.getByRole('button', { name: '保存图片搜索密钥' }).click();
  await expect(field).toHaveValue(''); await expect(section).toContainText('当前密钥：••••9876');
  await page.reload();
  await expect(section).toContainText('当前密钥：••••9876'); await expect(field).toHaveValue('');
  expect(await section.textContent()).not.toContain('e2e-brave-credential');
  await section.getByRole('button', { name: '清除图片搜索密钥' }).click();
  await expect(section).toContainText('未配置时，助手会明确说明图片搜索不可用');
  await expect(section.getByRole('button', { name: '清除图片搜索密钥' })).toHaveCount(0);
});
