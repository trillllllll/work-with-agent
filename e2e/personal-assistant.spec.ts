import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';

async function enter(page: Page) {
  await page.goto('/#/today');
  const entry = page.getByRole('button', { name: '个人助手', exact: true });
  if ((page.viewportSize()?.width ?? 1200) < 1024)
    await page.getByRole('button', { name: '主导航', exact: true }).first().click();
  await entry.click();
  await expect(page.getByTestId('personal-assistant')).toBeVisible();
}

test('从桌面与手机主导航进入同一条个人时间线', async ({ page, browser, request, baseURL }) => {
  await resetE2eDatabase();
  const api = process.env.E2E_API_URL!;
  expect(
    (
      await request.patch(api + '/api/settings', {
        data: {
          baseUrl: 'http://127.0.0.1:' + (process.env.E2E_MOCK_PORT ?? '4010') + '/v1',
          model: 'mock-model',
          apiKey: 'e2e-key',
        },
      })
    ).ok(),
  ).toBe(true);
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
test.afterAll(() => db.$disconnect());
