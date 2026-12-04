import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL!;

test.beforeEach(async ({ page, request }) => {
  await resetE2eDatabase();
  expect((await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'e2e-key' } })).ok()).toBe(true);
  await page.addInitScript(() => { localStorage.setItem('dovun.theme', 'light'); (window as any).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(() => e2eDatabase.$disconnect());

const heightOf = (page: Page) => page.getByLabel('向 AI 提问').evaluate(element => element.getBoundingClientRect().height);
const boxOf = async (page: Page, testId: string) => (await page.getByTestId(testId).boundingBox())!;
const openTools = (page: Page) => page.getByTestId('assistant-input-tools').click();

/** Visible circle painted by the submit button, excluding its 44px touch target. */
const submitDisc = (page: Page) => page.getByRole('button', { name: '发送', exact: true }).evaluate(element => {
  const style = getComputedStyle(element, '::before');
  return { width: parseFloat(style.width), height: parseFloat(style.height) };
});

test('手机输入条：⋯ 在左、圆环与发送同径、展开后控件都在底行', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  const input = panel.getByLabel('向 AI 提问');
  await expect(input).toBeVisible();
  await expect(panel.locator('[data-compact-composer]')).toHaveAttribute('data-arrangement', 'mobile');

  // Resting single row, left to right: tools, input, usage, send.
  const inputBox = (await input.boundingBox())!;
  const tools = await boxOf(page, 'assistant-input-tools');
  const usage = await boxOf(page, 'context-usage-trigger');
  const send = (await page.getByRole('button', { name: '发送', exact: true }).boundingBox())!;
  expect(tools.x + tools.width).toBeLessThanOrEqual(inputBox.x + 1);
  expect(inputBox.x + inputBox.width).toBeLessThanOrEqual(usage.x + 1);
  expect(usage.x + usage.width).toBeLessThanOrEqual(send.x + 1);
  expect(await heightOf(page)).toBeLessThanOrEqual(34);

  // The usage ring and the send disc are visually the same diameter; both keep 44px targets.
  const ring = (await page.getByTestId('context-usage-ring').boundingBox())!;
  const disc = await submitDisc(page);
  expect(Math.abs(ring.width - disc.width)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(ring.height - disc.height)).toBeLessThanOrEqual(0.5);
  expect(send.width).toBeGreaterThanOrEqual(44);
  expect(usage.width).toBeGreaterThanOrEqual(44);

  // At the narrowest supported width the row still fits and nothing is clipped.
  await page.setViewportSize({ width: 320, height: 720 });
  const composer = (await panel.locator('[data-compact-composer]').boundingBox())!;
  expect(composer.x).toBeGreaterThanOrEqual(0);
  expect(composer.x + composer.width).toBeLessThanOrEqual(321);
  expect(await page.getByRole('button', { name: '发送', exact: true }).isVisible()).toBe(true);
});

test('手机输入条：菜单收起/展开保留草稿，展开后上方只有输入区，生成设置仍可访问', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  const input = panel.getByLabel('向 AI 提问');
  const draft = '保留这段草稿，收起再展开。';
  await input.fill(draft);
  await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(58);

  // Collapse from the input tools sheet: the draft stays and the row returns to one line.
  await openTools(page);
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: '收起输入框' }).click();
  await expect.poll(() => heightOf(page)).toBeLessThanOrEqual(34);
  await expect(input).toHaveValue(draft);

  // Expand again from the same sheet; the generation settings remain reachable underneath.
  await openTools(page);
  await expect(page.getByRole('dialog').getByText('生成设置')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: '展开输入框' }).click();
  await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(58);
  await expect(input).toHaveValue(draft);

  // Every control sits on the bottom row, below the input; nothing overlaps the text area.
  const inputBox = (await input.boundingBox())!;
  const tools = await boxOf(page, 'assistant-input-tools');
  const usage = await boxOf(page, 'context-usage-trigger');
  const send = (await page.getByRole('button', { name: '发送', exact: true }).boundingBox())!;
  expect(tools.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height - 1);
  expect(usage.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height - 1);
  expect(send.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height - 1);
  expect(Math.abs(tools.y + tools.height / 2 - (send.y + send.height / 2))).toBeLessThanOrEqual(1);
  expect(tools.x).toBeLessThan(usage.x);
  expect(usage.x).toBeLessThan(send.x);

  // Both widths keep the bottom row fully inside the composer.
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const composer = (await panel.locator('[data-compact-composer]').boundingBox())!;
    const right = (await page.getByRole('button', { name: '发送', exact: true }).boundingBox())!;
    expect(right.x + right.width).toBeLessThanOrEqual(composer.x + composer.width + 1);
    expect(composer.x).toBeGreaterThanOrEqual(0);
  }
});

test('桌面输入条保持原有内联排列，菜单不出现展开/收起项', async ({ page }) => {
  await page.setViewportSize({ width: 1586, height: 992 });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  const input = panel.getByLabel('向 AI 提问');
  await expect(panel.locator('[data-compact-composer]')).toHaveAttribute('data-arrangement', 'inline');
  const inputBox = (await input.boundingBox())!;
  const tools = await boxOf(page, 'assistant-input-tools');
  expect(tools.x).toBeGreaterThanOrEqual(inputBox.x + inputBox.width - 1);

  await input.focus();
  await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(58);
  await input.fill('');
  await panel.locator('[data-chat-scroll]').click({ position: { x: 10, y: 100 } });
  await expect.poll(() => heightOf(page)).toBeLessThanOrEqual(34);

  await openTools(page);
  await expect(page.getByRole('dialog').getByText('生成设置')).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: '展开输入框' })).toHaveCount(0);
  await expect(page.getByRole('dialog').getByRole('button', { name: '收起输入框' })).toHaveCount(0);
});
