import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
import { mkdir } from 'node:fs/promises';

const api = process.env.E2E_API_URL!;
const evidence = '/tmp/dovun-context-usage-evidence';
async function openUsage(page: import('@playwright/test').Page) {
  await page.getByTestId('context-usage-trigger').click();
}
test.beforeEach(async ({ request, page }) => {
  await resetE2eDatabase();
  await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-context-no-usage', apiKey: 'test-key' } });
  await page.addInitScript(() => { if (!sessionStorage.getItem('context-test-init')) { localStorage.removeItem('dovun.conversationId'); sessionStorage.setItem('context-test-init', '1'); } (window as any).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(() => e2eDatabase.$disconnect());

test('real requests record context composition; floating controls work in both themes, narrow screens and after reload', async ({ page, request }, info) => {
  test.setTimeout(100_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await request.post(`${api}/api/tasks`, { data: { title: '整理产品资料，核对任务安排' } });
  await page.goto('/#/chat');
  const trigger = page.getByTestId('context-usage-trigger');
  await expect(trigger.getByTestId('context-usage-ring')).not.toHaveAttribute('data-percent', /./);
  await expect(trigger.getByTestId('context-usage-ring')).not.toContainText('%');
  await openUsage(page);
  await expect(page.getByTestId('context-usage-popover')).toContainText('发送前预估');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.getByRole('textbox', { name: '向 AI 提问' }).fill('上下文统计验收：查询我的任务，保持数据不变。');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByText('已读取隔离工作台的任务。保持原有数据，未进行修改。', { exact: true })).toBeVisible();
  await openUsage(page);
  await expect(page.getByTestId('context-usage-total')).toContainText('≈');
  await page.keyboard.press('Escape');
  const conversationId = await page.evaluate(() => localStorage.getItem('dovun.conversationId'));
  const snapshot = (await (await request.get(`${api}/api/conversations/${conversationId}/snapshot`)).json()).data;
  expect(snapshot.contextStats.categories.reduce((sum: number, c: any) => sum + c.tokens, 0)).toBe(snapshot.contextStats.estimatedInputTokens);
  expect(snapshot.contextStats.totals.requests).toBe(2);
  expect(snapshot.contextStats.totals.actualInputTokens).toBeNull();
  expect(snapshot.contextStats.totals.usageReceipts).toBe(0);
  expect(snapshot.contextStats.totals.toolActions).toBe(1);
  expect(snapshot.contextStats.totals.firstToolResultTokens).toBeGreaterThan(0);
  expect(snapshot.contextStats.categories.find((c: any) => c.id === 'toolResults').tokens).toBeGreaterThan(0);
  expect(snapshot.contextStats.tools.some((t: any) => t.name === 'propose_changes')).toBe(false);
  expect(snapshot.contextStats.baseline.toolTokens).toBeGreaterThan(snapshot.contextStats.categories.find((c: any) => c.id === 'tools').tokens * 2);
  const contextRun = await e2eDatabase.agentRun.findFirstOrThrow({ where: { conversationId: conversationId! } });
  const contextEvents = await e2eDatabase.agentRunEvent.findMany({ where: { runId: contextRun.id, type: 'context_stats' }, orderBy: { seq: 'asc' } });
  expect(contextEvents).toHaveLength(4);
  expect(new Set(contextEvents.map(event => JSON.parse(event.dataJson).contextStats.attemptId)).size).toBe(2);
  expect(contextEvents.filter(event => JSON.parse(event.dataJson).contextStats.phase === 'final')).toHaveLength(2);
  await mkdir(evidence, { recursive: true });
  for (const theme of ['light', 'dark']) for (const width of [1586, 1280, 1024, 390]) {
    await page.setViewportSize({ width, height: 992 });
    await page.evaluate(theme => { document.documentElement.className = theme; localStorage.setItem('dovun.theme', theme); }, theme);
    await openUsage(page);
    const popup = page.getByTestId('context-usage-popover');
    await expect(popup).toBeVisible();
    await expect(popup).toContainText('工具定义');
    await expect(popup).toContainText('未填写模型上下文上限');
    await expect(popup).toContainText('未返回');
    await expect(popup).toContainText('0/2 次有回执');
    await expect(popup).toContainText('工具动作');
    await expect(page.getByRole('dialog')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const bounds = (await popup.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(15); expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    if (info.project.name === 'chromium' && [1586, 390].includes(width)) await page.screenshot({ path: `${evidence}/context-${theme}-${width}.png`, animations: 'disabled' });
    await popup.locator('summary').click();
    await expect(popup.getByText('query_tasks', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  }
  await page.reload();
  await openUsage(page);
  await expect(page.getByTestId('context-usage-popover')).toContainText('第 2 次调用');
  await page.keyboard.press('Escape');
  // A configured window shows free space and the share of the limit before sending.
  await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-context-no-usage', contextWindow: 128000 } });
  const before = { messages: await e2eDatabase.message.count(), conversations: await e2eDatabase.conversation.count(), runs: await e2eDatabase.agentRun.count() };
  const preview = (await (await request.post(`${api}/api/chat/context-preview`, { data: { conversationId, message: '下一条草稿' } })).json()).data;
  expect(preview.kind).toBe('preview');
  // History plus the draft must be counted as conversation tokens.
  expect(preview.categories.find((c: any) => c.id === 'messages').tokens).toBeGreaterThan(20);
  expect(preview.contextWindow).toBe(128000);
  expect(preview.categories.reduce((sum: number, c: any) => sum + c.tokens, 0)).toBe(preview.estimatedInputTokens);
  expect({ messages: await e2eDatabase.message.count(), conversations: await e2eDatabase.conversation.count(), runs: await e2eDatabase.agentRun.count() }).toEqual(before);
  await page.reload();
  await page.getByRole('textbox', { name: '向 AI 提问' }).fill('下一条草稿');
  await expect(trigger.getByTestId('context-usage-ring')).toHaveAttribute('data-percent', /./);
  await expect(trigger.getByTestId('context-usage-ring')).toContainText('%');
  await openUsage(page);
  await expect(page.getByTestId('context-usage-total')).toContainText('/ 128,000');
  await page.keyboard.press('Escape');
  await openUsage(page);
  await expect(page.getByTestId('context-usage-free')).toContainText('剩余空间');
  await expect(page.getByTestId('context-usage-popover')).toContainText('占上限');
  await page.keyboard.press('Escape');
  await page.evaluate(() => localStorage.setItem('dovun.language', 'en'));
  await page.reload();
  await openUsage(page);
  await expect(page.getByTestId('context-usage-popover')).toContainText('Tool definitions');
  expect(errors).toEqual([]);
});

for (const previewReady of [true, false]) {
  test(`sending shows ${previewReady ? 'the matching submitted estimate' : 'an immediate rough estimate'} before delayed SSE`, async ({ page, request }) => {
    await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-context-no-usage', contextWindow: 128000 } });
    if (!previewReady) await page.route('**/api/chat/context-preview', route => route.abort());

    // Hold the actual send so an early run estimate can't hide a visual gap.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let chatRequests = 0;
    await page.route('**/api/chat', async route => { chatRequests++; const response = await route.fetch(); await gate; await route.fulfill({ response }); });
    await page.goto('/#/chat');
    const ring = page.getByTestId('context-usage-ring');
    const message = '上下文统计验收：查询我的任务，保持数据不变。';
    const draftPreview = previewReady ? page.waitForResponse(response =>
      response.url().endsWith('/api/chat/context-preview') && response.ok() &&
      response.request().postDataJSON().message === message,
    ) : null;
    await page.getByRole('textbox', { name: '向 AI 提问' }).fill(message);
    try {
      if (draftPreview) {
        await draftPreview;
        await expect(ring).toContainText('%');
      }
      const outgoing = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/chat');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await outgoing;
      expect(chatRequests).toBe(1);
      await expect(ring).not.toContainText('…');
      await expect(ring).toContainText('%');
      await openUsage(page);
      const popover = page.getByTestId('context-usage-popover');
      if (previewReady) {
        await expect(popover).toContainText('这是本次发送前的预估');
      } else {
        await expect(popover).toContainText('本次发送粗估');
        await expect(popover).toContainText('已加载对话与本次输入');
        await expect(popover).toContainText('不含系统说明、工具与附件');
        // A rough estimate knows the confirmed window, but free space and limit
        // warnings would overstate headroom; they return with the run's stats.
        await expect(popover).toContainText('占上限');
        await expect(popover).not.toContainText('剩余空间');
        await expect(popover).not.toContainText('已超过上限的 80%');
      }
    } finally { release(); }
    await page.keyboard.press('Escape');
    await expect(page.getByText('已读取隔离工作台的任务。保持原有数据，未进行修改。', { exact: true })).toBeVisible();
    await expect(ring).toContainText('%');
    await openUsage(page);
    await expect(page.getByTestId('context-usage-popover')).toContainText('最近请求');
    await expect(page.getByTestId('context-usage-popover')).not.toContainText('本次发送粗估');
    if (!previewReady) await expect(page.getByTestId('context-usage-popover')).toContainText('剩余空间');
  });
}

test('quick send shows estimated tokens without inventing an unknown model window', async ({ page, request }) => {
  await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-context-no-usage', contextWindow: null } });
  await page.route('**/api/chat/context-preview', route => route.abort());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/chat', async route => { await gate; await route.continue(); });
  await page.goto('/#/chat');
  const ring = page.getByTestId('context-usage-ring');
  await page.getByRole('textbox', { name: '向 AI 提问' }).fill('上下文统计验收：查询我的任务，保持数据不变。');
  try {
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(ring).not.toContainText('…');
    await expect(ring).not.toContainText('%');
    await expect(ring).not.toHaveAttribute('data-percent', /./);
    await expect(ring).toContainText(/[1-9][0-9]*/);
  } finally { release(); }
  await expect(page.getByText('已读取隔离工作台的任务。保持原有数据，未进行修改。', { exact: true })).toBeVisible();
});

test('study quick send never borrows the global model window', async ({ page, request }) => {
  // The global model reports a 128k window, but the server overrides the study identity
  // to another model with its own 200k window; the global value is not that model's denominator.
  await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-context-no-usage', contextWindow: 128000 } });
  await e2eDatabase.appSetting.update({ where: { id: 'default' }, data: { assistantIdentityJson: JSON.stringify({ study: { model: 'mock-context-study', contextWindow: 200000 } }) } });
  // No pre-send preview exists, so the rough estimate has no server-recorded window to reuse.
  await page.route('**/api/chat/context-preview', route => route.abort());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/chat', async route => { await gate; await route.continue(); });
  await page.goto('/#/chat');
  await page.getByTestId('assistant-more-actions').click();
  await page.getByRole('menuitem', { name: '学习助手', exact: true }).click();
  await expect(page.getByTestId('ai-assistant').getByRole('heading', { name: '学习助手', exact: true }).first()).toBeVisible();
  const ring = page.getByTestId('context-usage-ring');
  await page.getByRole('textbox', { name: '向 AI 提问' }).fill('学习身份快发验收：不借用全局窗口。');
  try {
    await page.getByRole('button', { name: '发送', exact: true }).click();
    // Rough tokens only: no percentage against the global 128k, which belongs to another model.
    await expect(ring).not.toContainText('…');
    await expect(ring).not.toContainText('%');
    await expect(ring).not.toHaveAttribute('data-percent', /./);
    await expect(ring).not.toHaveAttribute('data-window', /./);
    await expect(ring).toContainText(/[1-9][0-9]*/);
    await openUsage(page);
    const popover = page.getByTestId('context-usage-popover');
    await expect(popover).toContainText('本次发送粗估');
    await expect(popover).not.toContainText('128,000');
    await expect(popover).not.toContainText('剩余空间');
    await expect(popover).not.toContainText('占上限');
    await page.keyboard.press('Escape');
  } finally { release(); }
  // This run's recorded stats carry the study model's own window; percent and free space return with them.
  await expect(page.getByText('Mock 模型回复。', { exact: true })).toBeVisible();
  await expect(ring).toContainText('%');
  await expect(ring).toHaveAttribute('data-window', '200000');
  await openUsage(page);
  const popover = page.getByTestId('context-usage-popover');
  await expect(popover).toContainText('最近请求');
  await expect(popover).toContainText('/ 200,000');
  await expect(popover).toContainText('剩余空间');
  await expect(popover).not.toContainText('128,000');
  // Server-side proof the override took effect: the recorded window is the study model's, not the global one.
  const conversationId = await page.evaluate(() => localStorage.getItem('dovun.conversationId'));
  const snapshot = (await (await request.get(`${api}/api/conversations/${conversationId}/snapshot`)).json()).data;
  expect(snapshot.contextStats.contextWindow).toBe(200000);
});

test('a late old-model preview cannot replace the current send estimate', async ({ page, request }) => {
  await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-context-no-usage', contextWindow: 128000 } });
  const fakeKey = 'sk-kimi-synthetic-browser-fixture';
  const created = await request.post(`${api}/api/settings/profiles`, { data: { source: 'kimi-code', name: 'Current model', model: 'kimi-for-coding', baseUrl: 'https://api.kimi.ai/coding/v1', apiKey: fakeKey, contextWindow: 64000 } });
  const profileId = (await created.json()).data.profiles.find((profile: { source?: string }) => profile.source === 'kimi-code').id;
  let releasePreview!: () => void;
  const previewGate = new Promise<void>(resolve => { releasePreview = resolve; });
  let markPreviewSettled!: () => void;
  const previewSettled = new Promise<void>(resolve => { markPreviewSettled = resolve; });
  await page.route('**/api/chat/context-preview', async route => {
    if (route.request().postDataJSON().message === '旧模型草稿') {
      const response = await route.fetch();
      await previewGate;
      await route.fulfill({ response }).catch(() => {});
      markPreviewSettled();
    } else await route.continue();
  });
  let releaseChat!: () => void;
  const chatGate = new Promise<void>(resolve => { releaseChat = resolve; });
  let chatRequests = 0;
  await page.route('**/api/chat', async route => { chatRequests++; await chatGate; await route.continue(); });
  await page.goto('/#/chat');
  const ring = page.getByTestId('context-usage-ring');
  const oldPreview = page.waitForRequest(request => request.url().endsWith('/api/chat/context-preview') && request.postDataJSON().message === '旧模型草稿');
  await page.getByRole('textbox', { name: '向 AI 提问' }).fill('旧模型草稿');
  await oldPreview;
  await page.getByTestId('assistant-input-tools').click();
  await page.getByTestId('assistant-model-trigger').click();
  await page.getByRole('button', { name: /Kimi Code 会员套餐 · Current model/ }).click();
  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.getByRole('textbox', { name: '向 AI 提问' }).fill('当前模型的新草稿，立即发送。');
  const outgoing = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/chat');
  try {
    await page.getByRole('button', { name: '发送', exact: true }).click();
    expect((await outgoing).postDataJSON().subscriptionProfileId).toBe(profileId);
    await expect(ring).toHaveAttribute('data-window', '64000');
    await expect(ring).toContainText('%');
    await expect(ring).not.toContainText('…');
    await openUsage(page);
    await expect(page.getByTestId('context-usage-popover')).toContainText('本次发送粗估');
    await expect(page.getByTestId('context-usage-popover')).not.toContainText('剩余空间');
    const roughTotal = await page.getByTestId('context-usage-total').textContent();
    releasePreview();
    await previewSettled;
    await expect(page.getByTestId('context-usage-total')).toHaveText(roughTotal!);
    expect(chatRequests).toBe(1);
  } finally { releasePreview(); releaseChat(); }
  await page.keyboard.press('Escape');
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText('Synthetic subscription tool turn complete.');
});

test('asks for the pre-send estimate only while the assistant is visible', async ({ page }) => {
  let previews = 0;
  page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/chat/context-preview') previews++; });
  await page.goto('/#/today');
  await expect(page.getByTestId('context-usage-trigger')).toBeHidden();
  for (const hash of ['#/inbox', '#/plan', '#/today']) {
    await page.evaluate(next => { location.hash = next; }, hash);
    await page.waitForTimeout(1_200);
  }
  expect(previews).toBe(0);
  await page.evaluate(() => { location.hash = '#/chat'; });
  await expect(page.getByTestId('assistant-more-actions')).toBeVisible();
  await expect.poll(() => previews).toBeGreaterThan(0);
});

test('lazy loading still requires preview approval and keeps its state after confirmation', async ({ page, request }) => {
  await page.goto('/#/chat');
  await page.getByRole('textbox', { name: '向 AI 提问' }).fill('按需提案验收');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveAttribute('data-state', 'pending');
  expect(await e2eDatabase.task.count({ where: { title: '上下文按需加载审批验证' } })).toBe(0);
  await card.getByRole('button', { name: '确认修改', exact: true }).click();
  await expect(card).toHaveAttribute('data-state', 'executed');
  await expect(page.getByText('已收到审批后的真实执行回执。', { exact: true })).toBeVisible();
  expect(await e2eDatabase.task.count({ where: { title: '上下文按需加载审批验证' } })).toBe(1);
  const id = await page.evaluate(() => localStorage.getItem('dovun.conversationId'));
  const stats = (await (await request.get(`${api}/api/conversations/${id}/snapshot`)).json()).data.contextStats;
  expect(stats.loadedGroups).toContain('workspace_write');
  expect(stats.totals.requests).toBe(3);
});
