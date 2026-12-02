import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

test.beforeEach(async () => { await resetE2eDatabase(); });
test.afterAll(() => e2eDatabase.$disconnect());

test('English subscription save explains account-level Extra Usage', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('dovun.language', 'en'));
  await page.goto('/#/settings/model');
  await page.getByRole('button', { name: 'New profile' }).click();
  const editor = page.getByRole('dialog').last();
  await editor.getByLabel('API source').selectOption('kimi-code');
  await expect(editor.getByRole('button', { name: 'Save subscription' })).toHaveAccessibleDescription(
    'If Extra Usage is on, Kimi may use that balance after your included quota runs out. To use only your included quota, turn off Extra Usage in Kimi.',
  );
});

test('Settings API subscription profile and explicit assistant send', async ({ page, request }) => {
  const base = process.env.E2E_API_URL!;
  const fakeKey = 'sk-kimi-synthetic-browser-fixture';
  await page.goto('/#/settings/model');
  await page.getByRole('button', { name: '新建配置' }).click();
  const editor = page.getByRole('dialog').last();
  const billingNote = '套餐额度用完后，如果已在 Kimi 开启加油包，Kimi 可能继续从加油包余额扣费。只想用套餐额度，请在 Kimi 关闭加油包。';
  await expect(editor.getByText(billingNote, { exact: true })).toHaveCount(0);
  await editor.getByLabel('API 来源').selectOption('kimi-code');
  await expect(editor.getByText(billingNote, { exact: true })).toBeVisible();
  await expect(editor.getByRole('button', { name: '保存套餐配置' })).toHaveAccessibleDescription(billingNote);
  await editor.getByLabel('套餐服务地区').selectOption('https://api.kimi.com/coding/v1');
  await expect(editor.getByText('https://api.kimi.com/coding/v1', { exact: true })).toBeVisible();
  await expect(editor.getByLabel('Kimi Code Console 套餐 API Key')).toHaveValue('');
  await expect(editor.getByRole('button', { name: '获取模型列表' })).toHaveCount(0);
  await editor.getByRole('button', { name: '取消' }).click();

  // Provision a synthetic credential via the test API. The browser never receives it or types it.
  const saved = await request.post(base + '/api/settings/profiles', { data: { source: 'kimi-code', name: 'Browser fixture', model: 'kimi-for-coding', baseUrl: 'https://api.kimi.ai/coding/v1', apiKey: fakeKey } });
  expect(saved.status()).toBe(200);
  expect(await saved.text()).not.toContain(fakeKey);
  const id = (await saved.json()).data.profiles.find((p: { source?: string }) => p.source === 'kimi-code').id;

  await page.reload();
  await page.getByRole('article').filter({ hasText: 'Browser fixture' }).getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByLabel('配置名称').fill('Synthetic overseas');
  await expect(editor.getByLabel('Kimi Code Console 套餐 API Key')).toHaveValue('');
  await editor.getByRole('button', { name: '保存套餐配置' }).click();
  await expect(page.getByRole('heading', { name: 'Synthetic overseas' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('article').filter({ hasText: 'Synthetic overseas' })).toContainText('https://api.kimi.ai/coding/v1');
  await page.goto('/#/chat');
  await page.getByTestId('assistant-input-tools').click();
  const picker = page.getByTestId('assistant-model-trigger');
  await expect(picker).not.toContainText('Synthetic overseas');
  await picker.click();
  await page.getByRole('button', { name: /Kimi Code 会员套餐 · Synthetic overseas/ }).click();
  await expect(picker).toContainText('Synthetic overseas');
  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.getByLabel('向 AI 提问').fill('Synthetic fixture: read the clock.');
  const outgoing = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const sent = await outgoing;
  expect(sent.postDataJSON().subscriptionProfileId).toBe(id);
  expect(sent.postData()).not.toContain(fakeKey);
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText('Synthetic subscription tool turn complete.');
  await page.getByTestId('assistant-input-tools').click();
  await expect(picker).not.toContainText('Synthetic overseas');
  await expect(picker).toContainText('选择本次模型');
  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.getByLabel('向 AI 提问').fill('Synthetic follow-up draft.');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
});
