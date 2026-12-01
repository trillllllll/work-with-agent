import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { resetE2eDatabase, e2eDatabase } from './database.js';
import { assistantMenuItem } from './assistant-toolbar.js';

// Page hierarchy v2 (reference page-visual-hierarchy-v2, variant "new") on the work assistant.
// Title and pending count come from the real conversation and approval; the approval flow is unchanged.
const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const message = '把安排改到2026-10-16';

async function seed(request: APIRequestContext) {
  const response = await request.post(`${api}/api/tasks`, { data: { title: '安排样本', dueDate: '2026-10-15', scheduledStart: '2026-10-15T11:00', scheduledEnd: '2026-10-15T12:00' } });
  expect(response.ok(), await response.text()).toBe(true);
}

async function ask(page: Page) {
  const box = page.getByRole('textbox', { name: '向 AI 提问' });
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(message);
  await page.getByRole('button', { name: '发送', exact: true }).click();
}

test.beforeEach(async ({ page, request }) => {
  await resetE2eDatabase();
  const saved = await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'e2e-key' } });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.addInitScript(() => { (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(() => e2eDatabase.$disconnect());

test('header shows the real conversation title, history sits in the header on desktop, pending hint locates the card', async ({ page, request, isMobile }) => {
  test.skip(Boolean(isMobile), 'desktop header; the phone case is below');
  await seed(request);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  // A new conversation keeps the identity title.
  await expect(panel.getByRole('heading', { level: 2, name: '工作助手', exact: true })).toBeVisible();
  const header = panel.locator('[data-chat-tools-region="header"]');
  await expect(header.getByRole('button', { name: '历史对话', exact: true })).toBeVisible();
  await panel.getByTestId('assistant-more-actions').click();
  await expect(page.getByRole('menuitem', { name: '历史对话', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await ask(page);
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveAttribute('data-state', 'pending');
  // The title is the conversation list title (the first user message), the same text the history list shows.
  await expect(panel.getByRole('heading', { level: 2, name: message, exact: true })).toBeVisible();
  await expect(panel.locator('.assistant-v2-title')).toHaveCSS('font-weight', '650');

  const hint = page.getByTestId('assistant-pending-decisions');
  await expect(hint).toHaveText('1 项待你决定 · 查看');
  await hint.getByRole('button', { name: '查看', exact: true }).click();
  await expect(card).toBeInViewport();

  // Same approval flow: the production confirm button, then the hint goes away.
  await card.getByRole('button', { name: '确认修改', exact: true }).click();
  await expect(card).toHaveAttribute('data-state', 'executed');
  await expect(hint).toHaveCount(0);
});

test('decision card: "需要你决定", one primary button, re-preview and the rest under "…"; the proposals page keeps its card', async ({ page, request, isMobile }) => {
  test.skip(Boolean(isMobile), 'card layout is the same on the phone; covered on desktop');
  await seed(request);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/chat');
  await ask(page);
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expect(card).toHaveAttribute('data-decision', 'true');
  await expect(card.getByText('需要你决定', { exact: true })).toBeVisible();
  await expect(card.locator('.task-batch-title')).toHaveCSS('font-size', '17px');
  const actions = card.locator('.review-decision-actions');
  // One filled button, first in the row; cancel beside it; adjust and re-preview are not loose buttons.
  await expect(actions.locator('.task-batch-primary')).toHaveCount(1);
  await expect(actions.locator('button').first()).toHaveText('确认修改');
  await expect(actions.getByRole('button', { name: '取消', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: '调整方案', exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: '技术详情', exact: true })).toHaveCount(0);

  // Technical details open from the menu.
  await actions.getByRole('button', { name: '更多提议操作', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: '调整方案', exact: true })).toBeVisible();
  await page.getByRole('menuitem', { name: '技术详情', exact: true }).click();
  await expect(card.locator('.task-batch-details')).toBeVisible();
  await expect(card.locator('.task-batch-details li').first()).toHaveText(/^预览 /);

  // Re-preview through the real endpoint: the old proposal is superseded by a new pending one.
  await actions.getByRole('button', { name: '更多提议操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '重新预览影响', exact: true }).click();
  await expect(page.locator('[data-testid="approval-card"][data-state="superseded"]')).toHaveCount(1);
  const fresh = page.locator('[data-testid="approval-card"][data-state="pending"]');
  await expect(fresh).toHaveCount(1);
  await expect(fresh.getByText('需要你决定', { exact: true })).toBeVisible();

  // Other surfaces keep the existing card: no badge, adjust stays a button.
  await page.goto('/#/proposals?scope=all');
  const main = page.getByRole('main');
  await expect(main.getByRole('button', { name: '调整方案', exact: true })).toBeVisible();
  await expect(main.getByText('需要你决定', { exact: true })).toHaveCount(0);
});

test('phone keeps History inside "…"', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/chat');
  const header = page.getByTestId('ai-assistant').locator('[data-chat-tools-region="header"]');
  await expect(header.getByRole('button', { name: '历史对话', exact: true })).toHaveCount(0);
  await expect(await assistantMenuItem(page, '历史对话')).toBeVisible();
});
