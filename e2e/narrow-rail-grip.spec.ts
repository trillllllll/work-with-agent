import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import type { CDPSession } from '@playwright/test';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

test.beforeEach(async () => { await resetE2eDatabase(); });
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

async function seedTask(request: APIRequestContext, title: string) {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  return (await created.json()).data.id as string;
}

const sheet = (page: Page) => page.locator('.dovun-mobile-task-rail');
const sheetTop = (page: Page) => sheet(page).evaluate((node) => Math.round(node.getBoundingClientRect().top));
const viewportHeight = (page: Page) => page.evaluate(() => window.visualViewport?.height ?? window.innerHeight);
/** 手柄只有一个：按可访问名称数，且必须可见可操作。 */
const grip = (page: Page) => page.getByRole('button', { name: '展开抽屉', exact: true });
const railTabs = (page: Page) => page.getByRole('tablist', { name: '工作侧栏', exact: true });

/** 真实指针拖动：桌面窗口用鼠标，手机视口走 Chromium 触摸管线。 */
async function pointerDrag(page: Page, isMobile: boolean, from: { x: number; y: number }, toY: number) {
  const steps = 12;
  const yAt = (step: number) => from.y + (toY - from.y) * step / steps;
  let cdp: CDPSession | null = null;
  if (isMobile) {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] });
  } else {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
  }
  for (let step = 1; step <= steps; step += 1) {
    if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x, y: yAt(step) }] });
    else await page.mouse.move(from.x, yAt(step));
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(120);
  if (cdp) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
  } else await page.mouse.up();
}

test('窄窗口任务抽屉切到 AI 助手再切回：全程只有一个手柄，草稿、拖动与关闭不变', async ({ page, request, isMobile }) => {
  const id = await seedTask(request, '手柄核对任务');
  // 窄 Mac 窗口（<1024px）就是手机抽屉布局；手机项目沿用设备视口。
  if (!isMobile) await page.setViewportSize({ width: 900, height: 700 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${id}`).getByRole('button', { name: '手柄核对任务', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail).toBeVisible();
  const height = await viewportHeight(page);
  const halfTop = Math.round(height * 0.25);
  await expect.poll(async () => Math.abs(await sheetTop(page) - halfTop)).toBeLessThanOrEqual(1);

  // 任务页签：一个可见可访问的手柄；页签栏仍是拖动区。
  await expect(grip(page)).toHaveCount(1);
  await expect(grip(page)).toBeVisible();
  await expect(page.locator('.dovun-rail-header[data-task-sheet-drag]')).toHaveCount(1);

  const title = detail.getByLabel('任务标题', { exact: true });
  await title.fill('切页签前的标题');

  // 切到 AI 助手页签：仍只有一个手柄（旧代码在这里多出第二个）。
  await railTabs(page).getByRole('tab', { name: 'AI 助手', exact: true }).click();
  const assistantInput = page.getByTestId('ai-assistant').getByRole('textbox', { name: '向 AI 提问' });
  await expect(assistantInput).toBeVisible();
  await expect(grip(page)).toHaveCount(1);
  await expect(page.locator('.dovun-rail-header[data-task-sheet-drag]')).toHaveCount(1);
  await assistantInput.fill('AI 侧的草稿');

  // 切回任务页签：任务草稿还在，手柄还是一个。
  await railTabs(page).getByRole('tab', { name: '任务', exact: true }).click();
  await expect(title).toHaveValue('切页签前的标题');
  await expect(grip(page)).toHaveCount(1);

  // 再切到 AI 助手页签：助手草稿也保留，手柄仍是一个。
  await railTabs(page).getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await expect(assistantInput).toHaveValue('AI 侧的草稿');
  await expect(grip(page)).toHaveCount(1);

  // 手柄是按钮：键盘 Enter 在 3/4 与全屏之间切换。
  await grip(page).focus();
  await page.keyboard.press('Enter');
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'full');
  await expect(page.getByRole('button', { name: '收回抽屉', exact: true })).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');
  await expect.poll(async () => Math.abs(await sheetTop(page) - halfTop)).toBeLessThanOrEqual(1);

  // AI 页签活动时从手柄往下拖：只收回助手、回到任务页签，抽屉与任务草稿都还在。
  const gripBox = (await grip(page).boundingBox())!;
  await pointerDrag(page, isMobile, { x: gripBox.x + gripBox.width / 2, y: gripBox.y + gripBox.height / 2 }, Math.round(height * 0.9));
  await expect(railTabs(page).getByRole('tab', { name: '任务', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(title).toHaveValue('切页签前的标题');
  await expect(sheet(page)).toHaveAttribute('data-sheet-snap', 'half');
  await expect(assistantInput).toBeHidden();

  // X 仍走原来的未保存守卫：改完标题再关闭，整个侧栏（任务与聊天）一起收起，改动已保存。
  await title.fill('关闭前再改一版');
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await expect(detail).toBeHidden();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.getByTestId(`task-row-${id}`)).toContainText('关闭前再改一版');
});

test('独立 AI 助手抽屉仍只有一个手柄，可点击切档并关闭', async ({ page, isMobile }) => {
  if (!isMobile) await page.setViewportSize({ width: 900, height: 700 });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  await expect(assistant).toBeVisible();
  const chatSheet = page.locator('aside.dovun-mobile-sheet');
  await expect(chatSheet).toHaveAttribute('data-sheet-snap', 'half');
  await expect(grip(page)).toHaveCount(1);
  await expect(grip(page)).toBeVisible();
  // 手柄可点击：3/4 与全屏互切。
  await grip(page).click();
  await expect(chatSheet).toHaveAttribute('data-sheet-snap', 'full');
  await page.getByRole('button', { name: '收回抽屉', exact: true }).click();
  await expect(chatSheet).toHaveAttribute('data-sheet-snap', 'half');
  await assistant.getByRole('button', { name: '关闭聊天', exact: true }).click();
  await expect(chatSheet).toHaveCount(0);
});

test('宽桌面任务侧栏切到 AI 助手也没有抽屉手柄', async ({ page, request, isMobile }) => {
  test.skip(isMobile, '宽桌面布局在桌面视口验收');
  const id = await seedTask(request, '宽屏任务');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${id}`).getByRole('button', { name: '宽屏任务', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true })).toBeVisible();
  await expect(grip(page)).toHaveCount(0);
  await expect(page.locator('.dovun-rail-header[data-task-sheet-drag]')).toHaveCount(0);
  await railTabs(page).getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await expect(page.getByTestId('ai-assistant')).toBeVisible();
  await expect(grip(page)).toHaveCount(0);
  await expect(page.locator('.dovun-rail-header[data-task-sheet-drag]')).toHaveCount(0);
});
