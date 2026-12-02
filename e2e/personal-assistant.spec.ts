import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';
import { PERSONAL_READ } from '../server/src/node-agent/personal-read.js';

const api = process.env.E2E_API_URL!;

test.beforeEach(async ({ request }) => {
  await resetE2eDatabase();
  const response = await request.patch(api + '/api/settings', {
    data: {
      baseUrl: 'http://127.0.0.1:' + (process.env.E2E_MOCK_PORT ?? '4010') + '/v1',
      model: 'mock-model',
      apiKey: 'e2e-key',
    },
  });
  expect(response.ok()).toBe(true);
});

async function enter(page: Page) {
  await page.goto('/#/today');
  const entry = page.getByRole('button', { name: '个人助手', exact: true });
  if ((page.viewportSize()?.width ?? 1200) < 1024)
    await page.getByRole('button', { name: '主导航', exact: true }).first().click();
  await entry.click();
  await expect(page.getByTestId('personal-assistant')).toBeVisible();
}

async function sendTurn(page: Page, question: string) {
  const panel = page.getByTestId('personal-assistant');
  const composer = panel.getByLabel('向 AI 提问');
  await composer.fill(question);
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  const [response] = await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === '/api/personal/send'
      && res.request().method() === 'POST' && res.request().postDataJSON().question === question),
    composer.press('Enter'),
  ]);
  expect(response.ok()).toBe(true);
  const { data } = await response.json();
  expect(data).toMatchObject({ question, seq: expect.any(Number) });
  // The same question can be asked several times. Keep checking the accepted turn
  // even when another request or an asynchronous device receipt arrives later.
  const turn = panel.locator(`.assistant-turn[data-seq="${data.seq}"]`);
  await expect(turn.locator('[data-role="user"]')).toHaveText(question);
  return turn;
}

test('从桌面与手机主导航进入同一条个人时间线', async ({ page, browser, baseURL }) => {
  const text = '合成原话 ' + randomUUID();
  await enter(page);
  const panel = page.getByTestId('personal-assistant');
  await panel.getByLabel('向 AI 提问').fill(text);
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await expect(panel.getByText(text, { exact: true })).toBeVisible();
  await expect(panel.getByText('Mock 模型回复。', { exact: true })).toBeVisible();
  const other = await browser.newContext({
    baseURL,
    locale: 'zh-CN',
    viewport: { width: (page.viewportSize()?.width ?? 1200) < 1024 ? 1280 : 390, height: 844 },
    storageState: { cookies: await page.context().cookies(), origins: [] },
  });
  try {
    const next = await other.newPage();
    await enter(next);
    const same = next.getByTestId('personal-assistant');
    await expect(same.getByText(text, { exact: true })).toBeVisible();
    await expect(same.getByText('Mock 模型回复。', { exact: true })).toBeVisible();
    await expect(same.getByRole('button', { name: /新建会话|切换会话/ })).toHaveCount(0);
    await same.getByRole('button', { name: '查原话' }).click();
    const dialog = next.getByRole('dialog');
    await dialog.getByLabel('关键词').fill(text);
    await dialog.getByRole('button', { name: '查找', exact: true }).click();
    await dialog.getByRole('button', { name: new RegExp(text) }).click();
    await expect(next.getByRole('dialog')).toContainText(text);
  } finally {
    await other.close();
  }
});

test('自然引用当前记忆和历史原话，支持打开来源', async ({ page, request }) => {
  const content = '读书笔记每次只留一张摘录卡';
  const response = await request.post(api + '/api/personal/facts', {
    data: { requestKey: randomUUID(), action: 'remember', content, audiences: [] },
  });
  expect(response.ok()).toBe(true);
  await enter(page);
  const recalled = await sendTurn(page, '做读书笔记时每次留几张摘录卡？');
  await expect(recalled.locator('[data-role="assistant"] p').first()).toContainText(content);
  await expect(recalled.getByRole('button', { name: /查看来源 1/ })).toBeVisible();
  await expect(recalled.getByRole('button', { name: /查看来源 99/ })).toHaveCount(0);
  await recalled.getByRole('button', { name: /查看来源 1/ }).click();
  const preview = page.getByRole('dialog', { name: '参考来源' });
  await expect(preview.getByRole('paragraph').filter({ hasText: content })).toHaveText(content);
  await preview.getByRole('button', { name: '关闭来源' }).click();
  await expect(preview).toHaveCount(0);
  const original = '周末先读《湖边的邮局》第二章';
  await expect((await sendTurn(page, original)).getByText('Mock 模型回复。')).toBeVisible();
  const historical = await sendTurn(page, '上次聊到哪了？');
  await expect(historical.locator('[data-role="assistant"] p').first()).toContainText('上次聊到周末阅读计划');
  await historical.getByRole('button', { name: /查看来源 1/ }).click();
  await expect(preview).toContainText(original);
  await expect(preview).toContainText('Mock 模型回复。');
});

async function pair(request: APIRequestContext, computer: string, path: string, line: string) {
  const paired = await request.post(api + '/api/nodes', { data: { name: computer } });
  expect(paired.ok()).toBe(true);
  const { data } = await paired.json();
  const headers = { Authorization: 'Node ' + data.token, 'X-Dovun-Personal-Read': PERSONAL_READ };
  const location = await db.personalProjectDirectory.create({
    data: { nodeId: data.node.id, timelineId: line, path, name: 'Fixture' },
  });
  const pulse = async () => {
    const response = await request.post(api + '/api/v1/node/lease', {
      headers,
      data: { capabilities: { protocol: 1, personalRead: PERSONAL_READ, allowedRoots: [path] }, max: 0 },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).data.personalRead as string | undefined;
  };
  expect(await pulse()).toBeUndefined();
  return { headers, pulse, location };
}

test('选择设备后只出现一张单次审批卡，回执回到这一轮', async ({ page, request }) => {
  const { data: { timelineId } } = await (await request.get(api + '/api/personal')).json();
  const desk = await pair(request, '合成工作机', '/fixture/desk', timelineId);
  const laptop = await pair(request, '合成笔记本', '/fixture/laptop', timelineId);
  await enter(page);
  const panel = page.getByTestId('personal-assistant');
  const branch = '查 Fixture 当前分支';
  const cancelled = await sendTurn(page, branch);
  const chooser = page.getByRole('dialog', { name: '选择查询设备' });
  const approval = panel.getByRole('region', { name: '需要你决定' });
  await expect(chooser).toBeVisible();
  await expect(approval).toHaveCount(0);
  await expect(chooser.getByRole('button', { name: '继续', exact: true })).toBeDisabled();
  expect(await laptop.pulse()).toBeUndefined();
  await chooser.press('Escape');
  await expect(chooser).toHaveCount(0);
  await expect(cancelled).toContainText('已取消选择');

  const read = await sendTurn(page, branch);
  const option = chooser.getByRole('radio', { name: /合成笔记本/ });
  await option.focus();
  await option.press('Space');
  await expect(option).toBeChecked();
  await chooser.getByRole('button', { name: '继续', exact: true }).press('Enter');
  await expect(chooser).toHaveCount(0);
  await expect(approval).toHaveCount(1);
  await expect(read).toContainText('/fixture/laptop');
  const readApproval = read.getByRole('region', { name: '需要你决定' });
  const approvalId = await readApproval.getAttribute('data-approval-id');
  expect(approvalId).toBeTruthy();
  expect(await desk.pulse()).toBeUndefined();
  expect(await laptop.pulse()).toBeUndefined();
  const approve = readApproval.getByRole('button', { name: '批准执行' });
  await expect(approve).toBeEnabled();
  await approve.press('Enter');
  await expect(approval).toHaveCount(0);
  const chatting = await sendTurn(page, '等待期间继续聊点别的');
  await expect(chatting.getByText('Mock 模型回复。')).toBeVisible();
  expect(await desk.pulse()).toBeUndefined();
  const id = await laptop.pulse();
  expect(id).toBe(approvalId);
  const url = api + '/api/v1/node/personal-reads/' + id;
  const begin = await request.post(url + '/begin', { headers: laptop.headers, data: {} });
  expect((await begin.json()).data).toEqual({ id, root: laptop.location.path, selection: { kind: 'branch' } });
  const reported = await request.post(url + '/result', { headers: laptop.headers, data: { value: 'fixture-branch' } });
  expect(reported.ok()).toBe(true);
  await expect(read.getByTestId('personal-read-receipt')).toHaveText('fixture-branch');
  await expect(panel.getByTestId('personal-read-receipt')).toHaveCount(1);
  const disclosure = read.getByTestId('assistant-sources').locator('summary');
  await expect(disclosure).toHaveText('1 个参考来源');
  await disclosure.click();
  await read.getByRole('button', { name: /电脑读取回执/ }).click();
  const preview = page.getByRole('dialog', { name: '参考来源' });
  await expect(preview).toContainText('fixture-branch');
  await preview.getByRole('button', { name: '关闭来源' }).click();

  await db.agentNode.update({ where: { id: desk.location.nodeId }, data: { lastSeenAt: '2000-01-01' } });
  const rejected = await sendTurn(page, branch);
  await expect(approval).toHaveCount(1);
  await expect(chooser).toHaveCount(0);
  await rejected.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(rejected).toContainText('已拒绝本次读取');
  expect(await laptop.pulse()).toBeUndefined();

  await db.agentNode.update({ where: { id: laptop.location.nodeId }, data: { lastSeenAt: '2000-01-01' } });
  await expect(await sendTurn(page, branch)).toContainText('离线');
  await expect(approval).toHaveCount(0);
  await expect(chooser).toHaveCount(0);

  await panel.getByTestId('personal-tools').press('Enter');
  const tools = page.getByRole('dialog', { name: '输入工具' });
  await expect(tools.getByRole('button', { name: '长期记忆' })).toBeVisible();
  await tools.press('Escape');
  if ((page.viewportSize()?.width ?? 1200) >= 1024) await expect(panel.getByTestId('personal-tools')).toBeFocused();
});
test.afterAll(() => db.$disconnect());
