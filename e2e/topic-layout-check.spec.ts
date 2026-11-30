import { test, expect, type APIRequestContext } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

async function data<T>(response: Awaited<ReturnType<APIRequestContext['get']>>) {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data as T;
}

test.beforeEach(resetE2eDatabase);
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

test('清单页只留标题、上下文、录入和任务', async ({ page, request }) => {
  const topic = await data<{ id: string; revision: number }>(await request.post(`${apiUrl}/api/topics`, { data: { name: '布局清单', goal: '把下一步放在最上面' } }));
  await request.post(`${apiUrl}/api/tasks`, { data: { topicId: topic.id, title: '先做这一条' } });
  const brief = await data<{ revision: number }>(await request.get(`${apiUrl}/api/v1/knowledge/brief?topicId=${topic.id}`));
  expect((await request.put(`${apiUrl}/api/v1/knowledge/brief`, { data: { topicId: topic.id, expectedVersion: brief.revision, manualNotes: '固定说明第一行\n固定说明第二行\n固定说明第三行' } })).ok()).toBe(true);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/board');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: '布局清单', exact: true })).toBeVisible();
  await expect(main.getByText('把下一步放在最上面', { exact: true })).toBeVisible();
  await expect(main.getByText('固定说明第一行', { exact: false })).toBeVisible();
  await expect(main.getByRole('button', { name: '工作上下文', exact: true })).toBeVisible();
  await expect(main.getByText('资料、记忆与当前简报')).toHaveCount(0);
  await expect(main.getByText('探索与成果')).toHaveCount(0);
  await expect(main.getByRole('button', { name: '新建任务', exact: true })).toHaveCount(0);
  await expect(main.getByRole('textbox', { name: '搜索任务', exact: true })).toHaveCount(0);
  const capture = main.getByRole('textbox', { name: '任务名称', exact: true });
  await expect(capture).toBeVisible();
  await capture.fill('从第一行录入');
  await capture.press('Enter');
  await expect(main.getByRole('button', { name: '从第一行录入', exact: true })).toBeVisible();

  await main.locator('.dovun-page-header').getByRole('button', { name: /^更多/ }).click();
  await expect(page.getByRole('textbox', { name: '搜索任务', exact: true })).toHaveCount(0);
  await page.getByRole('menuitemradio', { name: '未完成', exact: true }).click();
  await expect(main.getByText('未完成', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await main.getByRole('button', { name: '先做这一条', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();

  await main.getByRole('button', { name: '工作上下文', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工作上下文', exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(topic.id));
  await expect(page.getByTestId('context-toolbar').getByRole('button', { name: '所属清单：布局清单，切换清单' })).toBeVisible();

  await page.goto('/#/inbox');
  // The capture row is directly below the inbox header, so the header has no second 「新建任务」.
  await expect(page.getByRole('button', { name: '新建任务', exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '收集任务名称', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '搜索任务', exact: true })).toHaveCount(0);
  await page.goto('/#/today');
  await expect(page.getByRole('textbox', { name: '搜索任务', exact: true })).toHaveCount(0);
  await page.goto('/#/tags');
  await expect(page.getByRole('textbox', { name: '搜索任务', exact: true })).toHaveCount(0);
  await page.goto('/#/search');
  await expect(page.getByRole('textbox', { name: '搜索任务', exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto('/#/board');
  await expect(main.getByRole('heading', { name: '布局清单', exact: true })).toBeVisible();
  await expect(main.getByText('把下一步放在最上面', { exact: true })).toBeVisible();
  await expect(main.getByRole('textbox', { name: '任务名称', exact: true })).toBeVisible();
  await main.locator('.dovun-page-header').getByRole('button', { name: /^更多/ }).click();
  await expect(page.getByRole('textbox', { name: '搜索任务', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menuitemradio', { name: '未完成', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
});
