import { test, expect, type APIRequestContext, type Locator, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const composer = '例如：创建任务：整理 API 文档';

async function post(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(`${api}${path}`, { data });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}

async function expandChanges(card: Locator) {
  const toggle = card.getByRole('button', { name: /^全部修改/ });
  if (await toggle.count()) await toggle.click();
}

async function openChat(page: Page) {
  if (!(await page.getByPlaceholder(composer).isVisible())) await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
}

async function ask(page: Page, message: string) {
  await openChat(page);
  await page.getByPlaceholder(composer).fill(message);
  await page.getByRole('button', { name: '发送', exact: true }).click();
}

async function seedSchedule(request: APIRequestContext) {
  return post(request, '/api/tasks', {
    title: '安排样本',
    dueDate: '2026-10-15',
    scheduledStart: '2026-10-15T11:00',
    scheduledEnd: '2026-10-15T12:00',
  }) as Promise<{ id: string }>;
}

async function cardStyle(card: Locator) {
  return card.evaluate((el) => {
    const style = getComputedStyle(el);
    return { radius: style.borderRadius, padding: style.padding, border: style.borderTopWidth, background: style.backgroundImage, shadow: style.boxShadow, color: style.color };
  });
}

/** Diff rows: label above values on narrow cards, beside them from 480px; old → new stay on one line. */
async function expectDiffLayout(card: Locator) {
  await expandChanges(card);
  await expect.poll(async () => card.locator('[data-testid="review-changes"] .review-field[data-field="dueDate"]').first().evaluate((el) => {
    const host = el.closest('.task-batch-card');
    const label = el.querySelector('.review-field-label')?.getBoundingClientRect();
    const values = el.querySelector('.review-field-values')?.getBoundingClientRect();
    const before = el.querySelector('[data-side="before"]')?.getBoundingClientRect();
    const after = el.querySelector('[data-side="after"]')?.getBoundingClientRect();
    if (!host || !label || !values || !before || !after || before.height < 8 || after.height < 8) return 'pending';
    const style = getComputedStyle(host);
    const inner = host.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    if (Math.abs(after.y - before.y) >= 8 || after.x <= before.x) return `values wrap ${Math.round(inner)}`;
    if (inner >= 480) return values.x > label.x + 40 && Math.abs(values.y - label.y) < 8 ? 'ok' : `wide ${Math.round(inner)}`;
    return values.y > label.y + 8 && Math.abs(values.x - label.x) < 8 ? 'ok' : `narrow ${Math.round(inner)}`;
  })).toBe('ok');
  const dueDate = card.locator('[data-testid="review-changes"] .review-field[data-field="dueDate"]').first();
  await expect(dueDate.locator('[data-side="before"]')).toHaveText('2026-10-15');
  await expect(dueDate.locator('[data-side="after"]')).toHaveText('2026-10-16');
}

test.beforeEach(async ({ page, request }) => {
  await resetE2eDatabase();
  const saved = await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'e2e-key' } });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.addInitScript(() => {
    localStorage.setItem('dovun.theme', 'light');
    (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true;
  });
});
test.afterAll(() => e2eDatabase.$disconnect());

test('确认安排修改后留在原页面，刷新仍是已完成卡片', async ({ page, isMobile, request }) => {
  test.skip(Boolean(isMobile), '审批卡在桌面视口验收，窄屏另测');
  const task = await seedSchedule(request);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/inbox');
  await ask(page, '把安排改到2026-10-16');
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expandChanges(card);
  await expect(card.getByTestId('approval-impact')).toContainText('2026-10-16');
  await expect(card.getByTestId('approval-related')).toContainText('关联对象 0 项');
  await expect(card.getByRole('button', { name: '确认修改', exact: true })).toBeEnabled();
  // v2 page hierarchy: a pending decision card in the work assistant uses the .pvh-decision geometry.
  expect(await cardStyle(card)).toEqual({
    radius: '14px',
    padding: '16px 18px 14px',
    border: '1px',
    background: expect.stringContaining('linear-gradient'),
    shadow: 'none',
    color: 'rgb(41, 53, 53)',
  });
  await expectDiffLayout(card);
  await card.screenshot({ path: '/tmp/wwa-approval-light.png' });
  await page.goto('/#/proposals?scope=all');
  const wideCard = page.getByRole('main').getByTestId('approval-card');
  await expect(wideCard).toHaveCount(1);
  await expectDiffLayout(wideCard);
  await wideCard.screenshot({ path: '/tmp/wwa-approval-wide.png' });
  await page.goto('/#/inbox');
  await openChat(page);
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expandChanges(card);

  const urlBeforeApprove = page.url();
  await card.getByRole('button', { name: '确认修改', exact: true }).click();
  await expect(card).toHaveAttribute('data-state', 'executed');
  expect(page.url()).toBe(urlBeforeApprove);
  await expect(card.getByRole('button', { name: '确认修改', exact: true })).toHaveCount(0);
  await expect(card.getByRole('status')).toContainText('已修改');
  const chatHeader = page.getByTestId('ai-assistant').locator('.assistant-header');
  await expect(page.getByText('安排方案已放在确认卡里。')).toBeVisible();
  await expect(page.getByText('正在输出…')).toHaveCount(0);
  await expect(chatHeader.getByRole('status')).toHaveText('可用');
  await expect(chatHeader.getByText('处理中…')).toHaveCount(0);

  await page.reload();
  await openChat(page);
  await expect(page.getByTestId('approval-card')).toHaveCount(1);
  await expect(page.getByTestId('approval-card')).toHaveAttribute('data-state', 'executed');
  await expect(page.getByText('正在输出…')).toHaveCount(0);
  await expect(chatHeader.getByRole('status')).toHaveText('可用');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const stored = await e2eDatabase.task.findUniqueOrThrow({ where: { id: task.id } });
  expect(stored).toMatchObject({ dueDate: '2026-10-16', scheduledStart: '2026-10-16T11:00', scheduledEnd: '2026-10-16T12:00' });
});

test('深色审批卡使用约定颜色', async ({ page, isMobile, request }) => {
  test.skip(Boolean(isMobile), '深色审批卡在桌面视口验收');
  await seedSchedule(request);
  await page.addInitScript(() => { localStorage.setItem('dovun.theme', 'dark'); });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/inbox');
  await ask(page, '把安排改到2026-10-16');
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expandChanges(card);
  await expect(card.getByTestId('approval-impact')).toContainText('2026-10-16');
  const colors = await cardStyle(card);
  expect(colors.background).toContain('linear-gradient');
  expect(colors.shadow).toBe('none');
  expect(colors.color).toBe('rgb(244, 241, 234)');
  await card.screenshot({ path: '/tmp/wwa-approval-dark.png' });
});

test('窄屏字段名在上、原值与新值同行，主按钮独占一行', async ({ page, isMobile, request }) => {
  test.skip(Boolean(isMobile), '窄屏由视口尺寸覆盖，不重复移动项目');
  await seedSchedule(request);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/inbox');
  await ask(page, '把安排改到2026-10-16');
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expandChanges(card);
  await expect(card.getByTestId('approval-impact')).toContainText('2026-10-16');
  const confirm = card.getByRole('button', { name: '确认修改', exact: true });
  await confirm.scrollIntoViewIfNeeded();
  expect((await confirm.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expectDiffLayout(card);
  expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await card.screenshot({ path: '/tmp/wwa-approval-narrow.png' });
});

test('键盘从取消两次跳到确认修改', async ({ page, isMobile, request }) => {
  test.skip(Boolean(isMobile), '键盘焦点在桌面视口验收');
  await seedSchedule(request);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/inbox');
  await ask(page, '把安排改到2026-10-16');
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expandChanges(card);
  await card.getByRole('button', { name: '取消', exact: true }).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const confirm = card.getByRole('button', { name: '确认修改', exact: true });
  await expect(confirm).toBeFocused();
  expect(await confirm.evaluate((el) => { const s = getComputedStyle(el); return el.matches(':focus-visible') && ((s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || s.boxShadow.includes('0px 0px 0px 2px')); })).toBe(true);
  await page.keyboard.press('Enter');
  await expect(card).toHaveAttribute('data-state', 'executed');
});
