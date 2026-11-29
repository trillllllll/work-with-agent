import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const dueDate = '2026-09-24';

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => { (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

async function openDatedTask(page: Page, taskId: string) {
  const row = page.getByTestId(`task-row-${taskId}`);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '窄窗日期', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail).toBeVisible();
  return { row, detail };
}

test('窄窗口任务侧栏可关闭返回列表，日期仍显示', async ({ page, request }) => {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: '窄窗日期', dueDate } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()).data;

  for (const width of [578, 700, 1200]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/#/inbox');
    const { row, detail } = await openDatedTask(page, task.id);
    if (width < 1024) {
      // 窄窗下详情是底部抽屉，先露出 3/4，背后的列表仍在。
      await expect(page.locator('.dovun-mobile-task-rail')).toHaveAttribute('data-sheet-snap', 'half');
      await expect(row).toBeInViewport();
      const box = await detail.boundingBox();
      expect(Math.abs((box?.width ?? 0) - width)).toBeLessThanOrEqual(1);
      await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
      await expect(detail).toBeHidden();
      await expect(row).toBeVisible();
    }
    const metrics = await row.evaluate((node) => {
      const time = node.querySelector('time');
      const main = node.closest('main');
      const timeStyle = time ? getComputedStyle(time) : null;
      return {
        rowWidth: node.getBoundingClientRect().width,
        mainWidth: main?.getBoundingClientRect().width ?? 0,
        dateShown: Boolean(time && timeStyle && timeStyle.display !== 'none' && timeStyle.visibility !== 'hidden'),
        dateText: time?.textContent ?? '',
        scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(metrics.dateShown, `${width}px 应显示安排日期`).toBe(true);
    expect(metrics.dateText).toBe('9/24');
    await expect(row.locator('time')).toHaveAttribute('dateTime', dueDate);
    expect(metrics.rowWidth, `${width}px 任务行宽度`).toBeGreaterThan(240);
    expect(metrics.mainWidth, `${width}px 列表栏宽度`).toBeGreaterThan(width >= 1024 ? 360 : 240);
    expect(metrics.scrollOverflow).toBeLessThanOrEqual(1);
    if (width >= 1024) {
      await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
      await expect(detail).toBeHidden();
    }
  }
});

test('缩放跨过 1024px 时，正在输入的标题和详情还在', async ({ page, request }) => {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: '原来的标题', description: '原来的详情' } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()).data as { id: string };
  const saved = async () => {
    const response = await request.get(`${apiUrl}/api/tasks/${task.id}`);
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).data as { title: string; description: string };
  };
  const detail = () => page.getByRole('dialog', { name: '任务详情', exact: true });
  const showAt = async (width: number) => {
    await page.setViewportSize({ width, height: 800 });
    await expect(detail()).toBeVisible();
    await expect(page.getByRole('dialog', { name: '保存未完成的编辑？' })).toHaveCount(0);
    if (width < 1024) await expect.poll(async () => Math.abs(((await detail().boundingBox())?.width ?? 0) - width)).toBeLessThanOrEqual(1);
    else await expect.poll(async () => (await detail().boundingBox())?.x ?? 0).toBeGreaterThan(700);
    return detail();
  };

  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '原来的标题', exact: true }).click();
  await detail().getByLabel('任务标题', { exact: true }).fill('还没保存的标题');
  for (const width of [800, 1200]) {
    const pane = await showAt(width);
    await expect(pane.getByLabel('任务标题', { exact: true })).toHaveValue('还没保存的标题');
    await expect(pane.getByLabel('任务标题', { exact: true })).toBeFocused();
    await expect(pane.getByLabel('详情', { exact: true })).toContainText('原来的详情');
  }

  await detail().getByLabel('详情', { exact: true }).fill('还没保存的详情');
  for (const width of [800, 1200]) {
    const pane = await showAt(width);
    await expect(pane.getByLabel('任务标题', { exact: true })).toHaveValue('还没保存的标题');
    await expect(pane.getByLabel('详情', { exact: true })).toHaveAttribute('data-value', '还没保存的详情');
    await expect(pane.getByLabel('详情', { exact: true })).toContainText('还没保存的详情');
  }
  expect(await page.evaluate(() => ({
    overflow: document.body.style.overflow,
    pointerEvents: document.body.style.pointerEvents,
    scrollLocked: document.body.hasAttribute('data-scroll-locked'),
  }))).toEqual({ overflow: '', pointerEvents: '', scrollLocked: false });

  // 自动保存完成后，刷新仍能用新标题找到这一行；宽度切换不询问离开。
  await expect.poll(async () => (await saved()).title).toBe('还没保存的标题');
  await page.setViewportSize({ width: 800, height: 800 });
  await page.reload();
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '还没保存的标题', exact: true }).click();
  await detail().getByLabel('详情', { exact: true }).fill('从窄屏接着写');
  for (const width of [1200, 800]) {
    const pane = await showAt(width);
    await expect(pane.getByLabel('详情', { exact: true })).toHaveAttribute('data-value', '从窄屏接着写');
    await expect(pane.getByLabel('详情', { exact: true })).toContainText('从窄屏接着写');
  }
  await expect(page.getByRole('dialog', { name: '保存未完成的编辑？' })).toHaveCount(0);
});
