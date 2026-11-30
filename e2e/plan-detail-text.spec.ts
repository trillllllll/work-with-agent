import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

test.use({ timezoneId: 'Asia/Shanghai' });

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date('2026-10-16T13:00:00+08:00'));
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

/** 详情请求先于本地草稿读取返回：这是规划页曾出现空标题、空正文的时序。 */
async function delayDraftReads(page: Page, ms = 400) {
  await page.addInitScript((delay) => {
    const index = IDBObjectStore.prototype.index;
    IDBObjectStore.prototype.index = function (this: IDBObjectStore, name: string) {
      const target = index.call(this, name);
      if (this.name === 'drafts' && name === 'byScopeTask') {
        const getAll = target.getAll.bind(target);
        (target as unknown as { getAll: (...args: unknown[]) => IDBRequest }).getAll = (...args: unknown[]) => {
          const request = getAll(...args);
          let handler: ((this: IDBRequest, event: Event) => unknown) | null = null;
          Object.defineProperty(request, 'onsuccess', {
            configurable: true,
            get: () => handler,
            set: (fn) => {
              handler = fn;
              setTimeout(() => { fn?.call(request, new Event('success')); }, delay);
            },
          });
          return request;
        };
      }
      return target;
    };
  }, ms);
}

async function delayTaskDetail(page: Page, ms: number) {
  await page.route('**/api/tasks/*?includeArchived=true', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.continue();
  });
}

async function openFromPlanDay(page: Page, id: string, title: string) {  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  const block = page.locator(`[data-testid="task-block"][data-task-id="${id}"]`);
  await block.scrollIntoViewIfNeeded();
  await block.getByRole('button', { name: `打开任务：${title}`, exact: true }).click();
  await expect(page.getByTestId('task-detail-title-row')).toBeVisible();
}

const titleField = (page: Page) => page.getByLabel('任务标题', { exact: true });
const body = (page: Page) => page.locator('.dovun-detail-writing [contenteditable="true"]');

async function draftRows(page: Page) {
  return page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((resolve, reject) => { const request = indexedDB.open('dovun-task-editor'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const rows: Array<{ taskId?: string; draft?: { title?: string }; base?: { revision?: number } }> = await new Promise((resolve, reject) => { const request = db.transaction('drafts', 'readonly').objectStore('drafts').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    db.close();
    return rows.map((row) => ({ taskId: row.taskId ?? '', title: row.draft?.title ?? '', baseRevision: row.base?.revision ?? 0 }));
  });
}

/** 等本地草稿确实建立后再断言界面：否则会在空记录落盘前读到尚未污染的正确标题。 */
async function awaitDraftRecorded(page: Page, taskId: string) {
  await expect.poll(async () => (await draftRows(page)).some((row) => row.taskId === taskId)).toBe(true);
}

test('服务端详情先到：规划日视图打开的标题和正文都不是空白', async ({ page }) => {
  await delayDraftReads(page);
  await e2eDatabase.task.create({ data: { id: 'plan-api-first', title: '规划任务甲', description: '规划任务甲的正文', scheduledStart: '2026-10-16T14:00', scheduledEnd: '2026-10-16T15:00', dueDate: '2026-10-16' } });
  await openFromPlanDay(page, 'plan-api-first', '规划任务甲');
  await awaitDraftRecorded(page, 'plan-api-first');
  await expect(titleField(page)).toHaveValue('规划任务甲');
  await expect(body(page)).toContainText('规划任务甲的正文');
  await expect(page.getByRole('button', { name: '安排时间', exact: true })).toContainText('14:00');
  // 空草稿不能落盘：本地记录必须已经有真实标题。
  const draft = (await draftRows(page)).find((row) => row.taskId === 'plan-api-first');
  expect(draft?.title).toBe('规划任务甲');
  expect(draft?.baseRevision).toBe(1);
});

test('本地草稿先到：延迟任务详情请求时同样显示正确文字', async ({ page }) => {
  await delayTaskDetail(page, 150);
  await e2eDatabase.task.create({ data: { id: 'plan-draft-first', title: '规划任务乙', description: '规划任务乙的正文', scheduledStart: '2026-10-16T15:00', scheduledEnd: '2026-10-16T16:00', dueDate: '2026-10-16' } });
  await openFromPlanDay(page, 'plan-draft-first', '规划任务乙');
  await expect(titleField(page)).toHaveValue('规划任务乙');
  await expect(body(page)).toContainText('规划任务乙的正文');
});

test('可信文字未到：标题和正文不接受输入，加载完成后恢复，元数据仍可操作', async ({ page }) => {
  await delayTaskDetail(page, 1500);
  await e2eDatabase.task.create({ data: { id: 'loading-window', title: '加载任务', description: '加载正文', scheduledStart: '2026-10-16T18:00', scheduledEnd: '2026-10-16T19:00', dueDate: '2026-10-16' } });
  await openFromPlanDay(page, 'loading-window', '加载任务');
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  const loading = detail.getByText('正在加载任务文字…', { exact: true });
  await expect(loading).toBeVisible();
  await expect(page.getByLabel('任务标题', { exact: true })).toHaveCount(0);
  await expect(page.locator('.dovun-detail-writing [contenteditable="true"]')).toHaveCount(0);
  // 元数据行仍可操作，不因文字未到被禁用。
  const schedule = page.getByRole('button', { name: '安排时间', exact: true });
  await expect(schedule).toBeVisible();
  await expect(schedule).toBeEnabled();
  // 加载态尝试输入：没有可编辑控件，也不会出现本地输入。
  await loading.click();
  await page.keyboard.type('本地输入');
  await expect(page.getByLabel('任务标题', { exact: true })).toHaveCount(0);
  await expect(loading).toBeVisible();
  // 可信文字到达后恢复编辑，服务端文字完整。
  await expect(titleField(page)).toHaveValue('加载任务');
  await expect(body(page)).toContainText('加载正文');
  const server = await e2eDatabase.task.findUnique({ where: { id: 'loading-window' } });
  expect(server?.title).toBe('加载任务');
  expect(server?.description).toBe('加载正文');
  expect(server?.revision).toBe(1);
});

test('加载窗口内输入后立即关闭：不排队文本，重开仍是服务端文字', async ({ page }) => {
  await delayTaskDetail(page, 2000);
  await e2eDatabase.task.create({ data: { id: 'loading-close', title: '加载关闭', description: '关闭正文', scheduledStart: '2026-10-16T20:00', scheduledEnd: '2026-10-16T21:00', dueDate: '2026-10-16' } });
  await openFromPlanDay(page, 'loading-close', '加载关闭');
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  const loading = detail.getByText('正在加载任务文字…', { exact: true });
  await expect(loading).toBeVisible();
  await loading.click();
  await page.keyboard.type('临时输入');
  await page.goto('/#/inbox');
  await expect(page.getByTestId('task-detail-title-row')).toHaveCount(0);
  // 等被中断的请求结束，再重开；期间不能有排队文本写回。
  await page.waitForTimeout(2200);
  await openFromPlanDay(page, 'loading-close', '加载关闭');
  await expect(titleField(page)).toHaveValue('加载关闭');
  await expect(body(page)).toContainText('关闭正文');
  const server = await e2eDatabase.task.findUnique({ where: { id: 'loading-close' } });
  expect(server?.title).toBe('加载关闭');
  expect(server?.description).toBe('关闭正文');
  expect(server?.revision).toBe(1);
});

test('关闭重开与切换 A/B：各自文字正确，不串写', async ({ page }) => {
  await delayDraftReads(page);
  await e2eDatabase.task.createMany({ data: [
    { id: 'switch-a', title: '切换任务甲', description: '甲的正文', scheduledStart: '2026-10-16T09:00', scheduledEnd: '2026-10-16T10:00', dueDate: '2026-10-16' },
    { id: 'switch-b', title: '切换任务乙', description: '乙的正文', scheduledStart: '2026-10-16T11:00', scheduledEnd: '2026-10-16T12:00', dueDate: '2026-10-16' },
  ] });
  await openFromPlanDay(page, 'switch-a', '切换任务甲');
  await awaitDraftRecorded(page, 'switch-a');
  await expect(titleField(page)).toHaveValue('切换任务甲');
  await page.goto('/#/today');
  await expect(page.getByTestId('task-detail-title-row')).toHaveCount(0);

  await openFromPlanDay(page, 'switch-a', '切换任务甲');
  await expect(titleField(page)).toHaveValue('切换任务甲');
  await expect(body(page)).toContainText('甲的正文');

  const second = page.locator('[data-testid="task-block"][data-task-id="switch-b"]');
  await second.scrollIntoViewIfNeeded();
  await second.getByRole('button', { name: '打开任务：切换任务乙', exact: true }).click();
  await expect(page.getByTestId('task-detail-title-row')).toBeVisible();
  await awaitDraftRecorded(page, 'switch-b');
  await expect(titleField(page)).toHaveValue('切换任务乙');
  await expect(body(page)).toContainText('乙的正文');
  await expect(body(page)).not.toContainText('甲的正文');
  const rows = await draftRows(page);
  // 干净的草稿离开详情后会被清理；仍存在的记录不能串成另一条任务的文字。
  for (const row of rows) {
    if (row.taskId === 'switch-b') expect(row.title).toBe('切换任务乙');
    if (row.taskId === 'switch-a') expect(row.title).toBe('切换任务甲');
  }
});

test('旧窗口未保存草稿保留：重载后从规划打开仍是本地文字', async ({ page }) => {
  await delayDraftReads(page);
  // 阻断写回：离开详情会尝试后台保存，这里保留“未保存”状态到重开之后。
  await page.route('**/api/tasks/unsaved-draft*', async (route) => {
    if (route.request().method() === 'PATCH') { await route.abort('failed'); return; }
    await route.continue();
  });
  await e2eDatabase.task.create({ data: { id: 'unsaved-draft', title: '服务器旧标题', description: '服务器旧正文', scheduledStart: '2026-10-16T17:00', scheduledEnd: '2026-10-16T18:00', dueDate: '2026-10-16' } });
  await page.goto('/#/today');
  await page.getByTestId('task-row-unsaved-draft').click();
  await expect(titleField(page)).toHaveValue('服务器旧标题');
  await titleField(page).fill('本地未保存标题');
  // 离开详情会先落本地草稿；随后重载清空查询缓存，模拟一次应用重启。
  await page.goto('/#/inbox');
  await expect(page.getByTestId('task-detail-title-row')).toHaveCount(0);
  await awaitDraftRecorded(page, 'unsaved-draft');
  expect((await draftRows(page)).find((row) => row.taskId === 'unsaved-draft')?.title).toBe('本地未保存标题');
  // 未保存的本地草稿没有偷偷写回服务器。
  expect((await e2eDatabase.task.findUnique({ where: { id: 'unsaved-draft' } }))?.title).toBe('服务器旧标题');
  await page.reload();
  // 模拟离线：单项详情请求失败时，已恢复的本地草稿仍必须可编辑。
  await page.route('**/api/tasks/unsaved-draft*', (route) => route.abort('failed'));

  await openFromPlanDay(page, 'unsaved-draft', '服务器旧标题');
  await expect(titleField(page)).toHaveValue('本地未保存标题');
  await expect(body(page)).toContainText('服务器旧正文');
  expect((await e2eDatabase.task.findUnique({ where: { id: 'unsaved-draft' } }))?.title).toBe('服务器旧标题');
});
