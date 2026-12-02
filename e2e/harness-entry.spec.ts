import { devices, type CDPSession } from '@playwright/test';
import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const updated = {
  archived: '2026-11-27T03:00:00.000Z',
  recent: '2026-11-27T02:00:00.000Z',
  offline: '2026-11-27T01:00:00.000Z',
  older: '2026-11-26T02:00:00.000Z',
};
const harnesses = [{ id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude Code' }];
const nodes = [{
  id: 'node-mac', name: '验收 Mac', online: true, supportsHarness: true, harnessLibrary: true, harnessWorkspace: true,
  harnessOrganization: false, harnesses: ['codex', 'claude'], zcodeCreate: false, canBrowse: false,
}];
const directories = [
  { id: 'location-dovun', nodeId: 'node-mac', path: '/synthetic/Dovun', projectName: 'Dovun', computerName: '验收 Mac' },
  { id: 'location-docs', nodeId: 'node-mac', path: '/synthetic/Docs', projectName: '文档站', computerName: '验收 Mac' },
];

type FixtureSession = {
  id: string; nodeId: string; nodeName: string; online: boolean; projectName: string; threadId: string; epoch: number;
  status: string; error: string | null; startCommandId: string; harness: string; locationId: string; title: string;
  activity: 'approval' | 'running' | null; updatedAt: string; archived?: boolean; historyAvailable: boolean;
  settingsAvailable: boolean; workspaceAvailable: boolean; messageOriginAvailable: boolean; pinned?: boolean; reply?: string;
};
function fixtureSessions(offlineMostRecent = false): FixtureSession[] {
  const base = {
    nodeId: 'node-mac', nodeName: '验收 Mac', epoch: 1, status: 'ready', error: null, activity: null,
    archived: false, historyAvailable: false, settingsAvailable: false, workspaceAvailable: false, messageOriginAvailable: true,
  };
  return [
    { ...base, id: 'session-archived', online: true, projectName: 'Dovun', threadId: 'thread-archived', startCommandId: 'start-archived',
      harness: 'codex', locationId: 'location-dovun', title: '不应打开的归档会话', updatedAt: updated.archived, archived: true },
    { ...base, id: 'session-claude', online: true, projectName: 'Dovun', threadId: 'thread-claude', startCommandId: 'start-claude',
      harness: 'claude', locationId: 'location-dovun', title: '最近的 Claude 会话', updatedAt: offlineMostRecent ? updated.older : updated.recent },
    { ...base, id: 'session-offline', online: false, projectName: 'Dovun', threadId: 'thread-offline', startCommandId: 'start-offline',
      harness: 'codex', locationId: 'location-dovun', title: '离线只读历史', updatedAt: offlineMostRecent ? updated.recent : updated.offline },
    { ...base, id: 'session-codex', online: true, projectName: '文档站', threadId: 'thread-codex', startCommandId: 'start-codex',
      harness: 'codex', locationId: 'location-docs', title: '较早的 Codex 会话', updatedAt: updated.older },
  ];
}
function detail(session: FixtureSession) {
  return {
    ...session, current: true,
    snapshot: {
      type: 'snapshot', threadId: session.threadId, epoch: session.epoch, seq: 0,
      view: {
        messages: [
          { id: 'message-user-' + session.id, turnId: 'turn-' + session.id, role: 'user', text: '历史锚点：' + session.title, order: 1 },
          { id: 'message-assistant-' + session.id, turnId: 'turn-' + session.id, role: 'assistant', text: session.reply ?? '同一 Harness 会话的虚构历史', order: 2 },
        ],
        turn: null, approvals: [], error: null,
      },
    },
  };
}
async function mockHarness(page: Page, options: { offlineMostRecent?: boolean; listError?: boolean; sessions?: FixtureSession[] } = {}) {
  // 传入的数组按引用读取：测试里改动其中的会话，下一次列表轮询就会返回新内容。
  const sessions = options.sessions ?? fixtureSessions(Boolean(options.offlineMostRecent));
  await page.route(/\/api\/v1\/harness-sessions(?:\?.*)?$/, route => {
    if (options.listError) return route.fulfill({ status: 503, json: { data: null, error: '合成列表不可用' } });
    const url = new URL(route.request().url());
    const harness = url.searchParams.get('harness');
    const project = url.searchParams.get('locationId');
    const archived = url.searchParams.get('archived') === '1';
    const rows = sessions.filter(session => (!harness || session.harness === harness) && (!project || session.locationId === project) && Boolean(session.archived) === archived);
    if (url.searchParams.get('order') === 'recent') rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return route.fulfill({ json: { data: { harnesses, nodes, directories, projectPins: [], sessions: rows, nextCursor: null } } });
  });
  await page.route(/\/api\/v1\/harness-sessions\/[^/?]+(?:\?.*)?$/, route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop()!);
    const session = sessions.find(item => item.id === id);
    if (!session) return route.fulfill({ status: 404, json: { data: null, error: '未知合成会话' } });
    return route.fulfill({ json: { data: detail(session) } });
  });
  await page.route(/\/api\/v1\/harness-sessions\/[^/]+\/events(?:\?.*)?$/, route => route.abort());
  await page.route(/\/api\/v1\/harness-sessions\/native\/index(?:\?.*)?$/, route => route.fulfill({ json: { data: { nextCursor: null } } }));
  await page.route(/\/api\/projects(?:\?.*)?$/, route => route.fulfill({ json: { data: [] } }));
}

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', '入口测试自行覆盖 390px 与桌面视口。');
  await resetE2eDatabase();
  await page.addInitScript(() => { (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

test('desktop sidebar footer resumes the last Harness session and reuses the real start dialog', async ({ page }, testInfo) => {
  await mockHarness(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/#/today');
  // 固定在侧栏底部，与 AI 助手并排；不需要先展开「AI 协作」。
  const entry = page.locator('.sidebar-footer').getByTestId('sidebar-harness-sessions');
  await expect(entry).toBeVisible();
  await page.getByTestId('sidebar-harness-recent').click();
  await expect(page.getByRole('menu')).toHaveAttribute('data-side', 'right');
  await expect(page.getByRole('menuitem', { name: /最近的 Claude 会话/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('sidebar-harness-sessions')).toHaveCount(1);
  // 没有打开记录时，一次点击直接进入最近更新且未归档的会话。
  await entry.click();
  await expect(page).toHaveURL(/#\/runs\?tab=sessions&sessionId=session-claude&harness=claude&project=location-dovun$/);
  await expect(entry).toHaveAttribute('aria-current', 'page');
  const chat = page.getByRole('region', { name: '会话详情' });
  await expect(chat.getByText('历史锚点：最近的 Claude 会话', { exact: true })).toBeVisible();
  // 宽窗：会话列表和对话并排，列表里选中的是同一个会话 ID。
  await expect(page.getByTestId('harness-workspace')).toHaveAttribute('data-layout', 'split');
  await expect(page.locator('.harness-list-pane')).toBeVisible();
  await expect(chat).toHaveAttribute('data-session-id', 'session-claude');
  await expect(page.locator('[data-session-id="session-claude"] .harness-session-row-open')).toHaveAttribute('aria-current', 'page');
  // 回到别的页面后，⌘⇧H 回到上次打开的会话。
  await page.goto('/#/today');
  await page.keyboard.press('ControlOrMeta+Shift+H');
  await expect(page).toHaveURL(/sessionId=session-claude/);
  // 标题菜单可以换会话，也可以整页打开列表。
  await chat.getByTestId('harness-title-switcher').click();
  await expect(page.getByRole('menuitem').filter({ hasText: '最近的 Claude 会话' })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('menuitem').filter({ hasText: '不应打开的归档会话' })).toHaveCount(0);
  await page.getByRole('menuitem', { name: '前往会话列表' }).click();
  // 并排时列表已在旁边：保留打开的会话，列表滚到当前行。
  await expect(page).toHaveURL(/sessionId=session-claude/);
  await expect(page.locator('[data-session-id="session-claude"] .harness-session-row-open')).toBeInViewport();
  const collaboration = page.locator('.sidebar-nav details').filter({ has: page.locator('summary').filter({ hasText: 'AI 协作' }) });
  await expect(collaboration).not.toHaveAttribute('open');
  await collaboration.locator('summary').click();
  await expect(page.getByRole('button', { name: 'AI 执行', exact: true })).not.toHaveAttribute('aria-current', 'page');
  await page.goto('/#/runs?tab=sessions');
  await page.getByRole('combobox', { name: 'Harness', exact: true }).selectOption('claude');
  const row = page.locator('[data-session-id="session-claude"] .harness-session-row-open');
  await expect(row).toContainText('最近的 Claude 会话');
  await expect(row).toContainText('Claude Code · Dovun · 验收 Mac');
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建会话' });
  await expect(dialog).toContainText('选择要运行 Claude Code 的项目和电脑');
  const project = dialog.getByRole('radio', { name: /Dovun.*验收 Mac/ });
  await expect(project).toBeVisible();
  await project.click();
  await expect(dialog.getByRole('button', { name: '开启 Claude Code 会话' })).toBeEnabled();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('desktop-harness-entry.png'), fullPage: true });
});

test('390px More page opens the Harness chooser and continues the latest permitted unarchived session across Harnesses', async ({ page }, testInfo) => {
  await mockHarness(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const recentRequest = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === '/api/v1/harness-sessions' && url.searchParams.get('order') === 'recent';
  });
  await page.goto('/#/more');
  await recentRequest;
  const main = page.getByTestId('more-harness-sessions');
  const recent = page.getByTestId('more-harness-recent');
  await expect(main).toBeVisible();
  await expect(recent).toBeVisible();
  await expect(recent).toHaveAttribute('data-session-id', 'session-claude');
  await expect(recent).toContainText('最近的 Claude 会话 · Claude Code · Dovun · 验收 Mac');
  expect(await recent.evaluate(element => element.getBoundingClientRect().bottom)).toBeLessThan(844);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('phone-390-harness-entry.png'), fullPage: true });
  await main.click();
  await expect(page.getByRole('heading', { name: '选择 Harness' })).toBeVisible();
  await expect(page).toHaveURL(/#\/runs\?tab=sessions$/);
  await page.goto('/#/more');
  await recent.click();
  await expect(page).toHaveURL(/#\/runs\?tab=sessions&sessionId=session-claude&harness=claude&project=location-dovun$/);
  const chat = page.getByRole('region', { name: '会话详情' });
  await expect(chat.getByText('历史锚点：最近的 Claude 会话', { exact: true })).toBeVisible();
  await expect(chat.locator('header')).toContainText('Claude Code · Dovun · 验收 Mac');
  await expect(chat.locator('header')).not.toContainText('不应打开的归档会话');
  await page.reload();
  await expect(chat.getByText('历史锚点：最近的 Claude 会话', { exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/more$/);
  await expect(recent).toHaveAttribute('data-session-id', 'session-claude');
  await page.goForward();
  await expect(chat.getByText('历史锚点：最近的 Claude 会话', { exact: true })).toBeVisible();
});

test('offline recent session opens only itself and never enables sending', async ({ page }) => {
  await mockHarness(page, { offlineMostRecent: true });
  const mutations: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.url().includes('/api/v1/harness-sessions') && ['POST', 'PATCH', 'DELETE'].includes(request.method()) &&
      (path.endsWith('/commands') || path.endsWith('/native/open') || path.endsWith('/harness-sessions'))) mutations.push(request.url());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/more');
  const recent = page.getByTestId('more-harness-recent');
  await expect(recent).toHaveAttribute('data-session-id', 'session-offline');
  await expect(recent).toContainText('查看最近会话');
  await expect(recent).toContainText('电脑离线');
  await recent.click();
  await expect(page).toHaveURL(/sessionId=session-offline/);
  const chat = page.getByRole('region', { name: '会话详情' });
  await expect(chat.getByText('历史锚点：离线只读历史', { exact: true })).toBeVisible();
  await expect(chat.locator('header [role=status]')).toHaveText('电脑离线');
  const composer = chat.getByRole('textbox', { name: '输入消息' });
  await composer.fill('离线状态不应发送');
  await expect(chat.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  expect(mutations).toEqual([]);
});

test('old session deep links and recent-list failure fallback remain compatible', async ({ page }) => {
  await mockHarness(page);
  await page.goto('/#/runs?tab=handoffs');
  await expect(page.getByRole('heading', { name: 'AI 执行', exact: true })).toBeVisible();
  await page.goto('/#/runs?tab=sessions&sessionId=session-claude&harness=claude&project=location-dovun');
  await expect(page.getByRole('region', { name: '会话详情' }).getByText('历史锚点：最近的 Claude 会话', { exact: true })).toBeVisible();
  await mockHarness(page, { listError: true });
  await page.goto('/#/more');
  const recent = page.getByTestId('more-harness-recent');
  await expect(recent).toContainText('暂时无法读取最近会话');
  expect(await recent.getAttribute('data-session-id')).toBeNull();
  await recent.click();
  await expect(page).toHaveURL(/#\/runs\?tab=sessions$/);
});

test('recent-list refresh failure cannot open an old cached session', async ({ page }) => {
  const state = { listError: false };
  await mockHarness(page, state);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/more');
  const recent = page.getByTestId('more-harness-recent');
  await expect(recent).toHaveAttribute('data-session-id', 'session-claude');
  state.listError = true;
  await expect(recent).toContainText('暂时无法读取最近会话', { timeout: 20_000 });
  await expect(recent).not.toHaveAttribute('data-session-id');
  await recent.click();
  await expect(page.getByRole('heading', { name: '选择 Harness' })).toBeVisible();
  await expect(page).toHaveURL(/#\/runs\?tab=sessions$/);
});

test('desktop split list keeps one session ID, freezes order while hovered and narrow back keeps list state', async ({ page }, testInfo) => {
  const base = fixtureSessions()[3];
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 27, 12, minutes)).toISOString();
  const sessions: FixtureSession[] = [
    { ...base, id: 'split-a', threadId: 'thread-split-a', startCommandId: 'start-split-a', title: '甲：最近活动', updatedAt: at(50) },
    { ...base, id: 'split-b', threadId: 'thread-split-b', startCommandId: 'start-split-b', title: '乙：待确认', updatedAt: at(40), activity: 'approval' },
    { ...base, id: 'split-c', threadId: 'thread-split-c', startCommandId: 'start-split-c', title: '丙：旧置顶', updatedAt: at(30), pinned: true },
    ...Array.from({ length: 30 }, (_, i) => ({ ...base, id: 'split-f' + i, threadId: 'thread-split-f' + i, startCommandId: 'start-split-f' + i,
      title: '合成会话 ' + i, updatedAt: at(29 - i) })),
  ];
  await mockHarness(page, { sessions });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/#/runs?tab=sessions&harness=codex');
  const workspace = page.getByTestId('harness-workspace');
  await expect(workspace).toHaveAttribute('data-layout', 'split');
  await page.getByRole('button', { name: '最近更新', exact: true }).click();
  const rows = page.locator('.harness-session-row');
  const ids = () => rows.evaluateAll((items) => items.slice(0, 3).map((item) => item.getAttribute('data-session-id')));
  // 最近活动只按活动时间倒序；置顶只是行上的标记，不提前。
  await expect.poll(ids).toEqual(['split-a', 'split-b', 'split-c']);
  await expect(page.locator('[data-session-id="split-c"]').getByRole('img', { name: '已置顶' })).toBeVisible();
  await expect(page.locator('[data-session-id="split-b"]')).toContainText('待确认');
  // 待确认入口只筛选已加载的行。
  const approvals = page.getByTestId('harness-approvals-filter');
  await expect(approvals).toContainText('1 条会话待确认');
  await approvals.click();
  await expect(rows).toHaveCount(1);
  await approvals.click();
  await expect(rows).toHaveCount(33);

  // 打开一行：对话在右侧，列表行和对话是同一个 ID。
  await page.locator('[data-session-id="split-a"] .harness-session-row-open').click();
  await expect(page).toHaveURL(/sessionId=split-a/);
  const chat = page.getByRole('region', { name: '会话详情' });
  await expect(chat).toHaveAttribute('data-session-id', 'split-a');
  await expect(page.locator('[data-session-id="split-a"] .harness-session-row-open')).toHaveAttribute('aria-current', 'page');
  await expect(chat.getByRole('button', { name: '返回会话列表' })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('harness-split-1280.png') });

  // 悬停冻结：内容更新但不换位置；离开后按新顺序排列。焦点先离开列表。
  await chat.getByRole('textbox', { name: '输入消息' }).focus();
  await page.locator('[data-session-id="split-b"]').hover();
  await expect(page.getByTestId('harness-list-scroll').locator('[data-frozen]')).toHaveCount(1);
  sessions[2] = { ...sessions[2], title: '丙：刚刚完成', updatedAt: at(59) };
  await expect(page.locator('[data-session-id="split-c"]')).toContainText('丙：刚刚完成', { timeout: 15_000 });
  await expect(page.getByTestId('harness-list-scroll').locator('[data-frozen]')).toHaveCount(1);
  expect(await ids()).toEqual(['split-a', 'split-b', 'split-c']);
  await chat.hover();
  await expect.poll(ids).toEqual(['split-c', 'split-a', 'split-b']);

  // 收起与展开列表。
  await page.getByRole('button', { name: '收起会话列表' }).click();
  await expect(page.locator('.harness-list-pane')).toBeHidden();
  await chat.getByRole('button', { name: '展开会话列表' }).click();
  await expect(page.locator('.harness-list-pane')).toBeVisible();

  // 在列表中部打开一行，再切到窄窗：单列、左上返回；返回后滚动、选中和视图都还在。
  const scroll = page.getByTestId('harness-list-scroll');
  await scroll.evaluate((element) => { element.scrollTop = 400; });
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(400);
  const middle = page.locator('[data-session-id="split-f6"] .harness-session-row-open');
  await expect(middle).toBeInViewport();
  await middle.click();
  await expect(chat).toHaveAttribute('data-session-id', 'split-f6');
  await page.setViewportSize({ width: 720, height: 900 });
  await expect(workspace).toHaveAttribute('data-layout', 'single');
  await expect(page.locator('.harness-list-pane')).toBeHidden();
  await chat.getByRole('button', { name: '返回会话列表' }).click();
  await expect(page).not.toHaveURL(/sessionId=/);
  await expect(page.locator('.harness-list-pane')).toBeVisible();
  expect(Math.abs(await scroll.evaluate((element) => element.scrollTop) - 400)).toBeLessThanOrEqual(2);
  await expect(middle).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: '最近更新', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(720);
  await page.screenshot({ path: testInfo.outputPath('harness-single-720.png') });
});

test('recent API and list keep activity order and separate cursors across view switches', async ({ request, page }) => {
  const root = process.env.E2E_API_URL;
  if (!root) throw new Error('Missing isolated E2E API URL');
  const prefix = 'harness-entry-recent-e2e-';
  const older = '2026-11-26T01:00:00.000Z';
  const newer = '2026-11-27T01:00:00.000Z';
  const base = { nodeId: prefix + 'node', locationId: prefix + 'location', projectName: 'Synthetic Dovun', createdAt: older, title: 'Synthetic', status: 'ready' };
  const rows = Array.from({ length: 100 }, (_, i) => ({
    ...base, id: prefix + i, title: 'Pinned ' + i, startCommandId: prefix + 'start-' + i, pinnedAt: older, nativePinOrder: i, updatedAt: older,
  }));
  try {
    await e2eDatabase.harnessSession.createMany({ data: [
      ...rows,
      { ...base, id: prefix + 'codex', startCommandId: prefix + 'start-codex', title: 'Recently active Codex', updatedAt: '2026-11-27T00:00:00.000Z' },
      { ...base, id: prefix + 'latest', startCommandId: prefix + 'start-latest', harness: 'claude', updatedAt: newer },
      { ...base, id: prefix + 'archived', startCommandId: prefix + 'start-archived', updatedAt: newer, archivedAt: newer },
    ] });
    const ordinary = await request.get(root + '/api/v1/harness-sessions');
    const recent = await request.get(root + '/api/v1/harness-sessions?order=recent');
    expect(ordinary.ok()).toBeTruthy();
    expect(recent.ok()).toBeTruthy();
    const ordinaryRows = (await ordinary.json()).data.sessions;
    const recentRows = (await recent.json()).data.sessions;
    expect(ordinaryRows[0].id).toBe(prefix + 0);
    expect(ordinaryRows.some((row: { id: string }) => row.id === prefix + 'latest')).toBe(false);
    expect(recentRows[0].id).toBe(prefix + 'latest');
    expect(recentRows.some((row: { id: string }) => row.id === prefix + 'archived')).toBe(false);

    const pageRequests = new Set<string>();
    page.on('request', req => {
      const { pathname, searchParams } = new URL(req.url());
      const cursor = searchParams.get('cursor');
      if (pathname === '/api/v1/harness-sessions' && cursor) {
        pageRequests.add([searchParams.get('harness'), searchParams.get('order') ?? 'default', cursor].join('/'));
      }
    });
    for (const width of [1280, 390]) {
      await page.goto('about:blank');
      pageRequests.clear();
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/#/runs?tab=sessions');
      if (width === 390) await page.getByRole('button', { name: 'Codex', exact: true }).click();
      const sessionRows = page.locator('.harness-session-group .workspace-row');
      const more = page.getByRole('button', { name: '加载更多会话' });
      const projectView = page.getByRole('button', { name: '按项目', exact: true });
      const recentView = page.getByRole('button', { name: '最近更新', exact: true });
      await expect(sessionRows).toHaveCount(100);
      await expect(sessionRows.first()).toContainText('Pinned 0');
      if (width === 1280) {
        await page.getByTestId('sidebar-harness-recent').click();
        const menuRows = page.getByRole('menuitem').and(page.locator('[data-session-id]'));
        await expect(menuRows.first()).toHaveAttribute('data-session-id', prefix + 'latest');
        await expect(menuRows.nth(1)).toHaveAttribute('data-session-id', prefix + 'codex');
        await expect(menuRows.nth(2)).toHaveAttribute('data-session-id', prefix + '0');
        await page.keyboard.press('Escape');
      }
      await recentView.click();
      await expect(sessionRows.first()).toContainText('Recently active Codex');
      await more.click();
      await expect(sessionRows).toHaveCount(101);
      await expect(sessionRows.last()).toContainText('Pinned 99');
      await projectView.click();
      await expect(sessionRows).toHaveCount(100);
      await expect(sessionRows.first()).toContainText('Pinned 0');
      await more.click();
      await expect(sessionRows).toHaveCount(101);
      await expect(sessionRows.last()).toContainText('Recently active Codex');
      await recentView.click();
      await expect(sessionRows).toHaveCount(101);
      await expect(sessionRows.first()).toContainText('Recently active Codex');
      await expect(more).toHaveCount(0);
      expect(pageRequests).toEqual(new Set(['codex/recent/' + prefix + '98', 'codex/default/' + prefix + '99']));
    }
  } finally {
    await e2eDatabase.harnessSession.deleteMany({ where: { id: { startsWith: prefix } } });
  }
});

test('native first-page organization refreshes while the loaded pages keep their cursor and scroll position', async ({ page }) => {
  await mockHarness(page);
  await page.clock.install();
  const base = fixtureSessions()[3];
  const rows = Array.from({ length: 60 }, (_, index) => ({ ...base, id: 'native-row-' + index,
    threadId: 'native-thread-' + index, title: 'Indexed conversation ' + index, pinned: index < 2,
    pinOrder: index < 2 ? index : undefined,
    updatedAt: new Date(Date.UTC(2026, 10, 27, 12, 59 - index)).toISOString(),
    organization: { group: { id: 'prior', name: '原生分组', order: 1 } },
  }));
  let indexed = 0, changed = false;
  const cursors: Array<string | null> = [];
  await page.route(/\/api\/v1\/harness-sessions\?.*harness=codex/, route => route.fulfill({ json: {
    data: { harnesses, nodes: [{ ...nodes[0], harnessOrganization: true }], directories, projectPins: [],
      sessions: rows.slice(0, indexed), nextCursor: null },
  } }));
  await page.route('**/api/v1/harness-sessions/native/index', route => {
    const { cursor } = route.request().postDataJSON() as { cursor: string | null };
    cursors.push(cursor);
    if (!cursor) {
      indexed = Math.max(indexed, 20);
      if (changed) {
        rows[0].pinOrder = 1;
        rows[1].pinOrder = 0;
        rows[0].organization.group = { id: 'moved', name: '更新后的分组', order: 0 };
      }
    } else if (cursor === 'first-page-cursor') indexed = Math.max(indexed, 40);
    else if (cursor === 'second-page-cursor') indexed = 60;
    return route.fulfill({ json: { data: { nextCursor: cursor === null ? changed ? 'changed-first-cursor' : 'first-page-cursor'
      : cursor === 'first-page-cursor' ? 'second-page-cursor' : null } } });
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/#/runs?tab=sessions&harness=codex');
  await page.getByRole('button', { name: '分组', exact: true }).click();
  const sessionRows = page.locator('.harness-session-row');
  await expect(sessionRows).toHaveCount(20);
  const more = page.getByRole('button', { name: '加载更多本机历史' });
  await more.click();
  await expect(sessionRows).toHaveCount(40);
  expect(cursors.filter(Boolean)).toEqual(['first-page-cursor']);
  const scroll = page.getByTestId('harness-list-scroll');
  const anchor = sessionRows.and(page.locator('[data-session-id="native-row-25"]'));
  const position = async () => (await anchor.boundingBox())!.y - (await scroll.boundingBox())!.y;
  await anchor.scrollIntoViewIfNeeded();
  await expect(anchor).toBeInViewport();
  const before = await position();
  await page.mouse.move(15, 15);
  changed = true;
  await page.clock.fastForward(31_000);
  const moved = page.locator('.harness-session-group').filter({ has: page.getByRole('heading', { name: /^更新后的分组/ }) });
  await expect(moved.locator('[data-session-id="native-row-0"]')).toBeVisible();
  await expect(sessionRows).toHaveCount(40);
  await expect(anchor).toBeInViewport();
  expect(Math.abs(await position() - before)).toBeLessThanOrEqual(2);
  expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(cursors.filter(Boolean)).toEqual(['first-page-cursor']);
  await more.click();
  expect(cursors.filter(Boolean)).toEqual(['first-page-cursor', 'second-page-cursor']);
  await expect(sessionRows).toHaveCount(60);
  await page.getByRole('button', { name: '按项目', exact: true }).click();
  await expect(sessionRows.first()).toHaveAttribute('data-session-id', 'native-row-1');
  await expect(sessionRows.nth(1)).toHaveAttribute('data-session-id', 'native-row-0');
});

type Point = { x: number; y: number };
async function touchDrag(cdp: CDPSession, from: Point, to: Point, mid?: () => Promise<void>, cancel = false) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...from, id: 1 }] });
  for (let i = 1; i <= 12; i++) {
    const x = from.x + (to.x - from.x) * i / 12, y = from.y + (to.y - from.y) * i / 12;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] });
    if (i === 4) await mid?.();
  }
  await cdp.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
}

test.describe('Android Harness navigation', () => {
  test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 1, userAgent: devices['Pixel 7'].userAgent });
  for (const width of [320, 390]) {
    test(`${width}px sidebar recent menu stays open and selects a session`, async ({ page }, testInfo) => {
      await mockHarness(page);
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' });
      await page.goto('/#/today');
      const nav = page.getByRole('button', { name: '主导航', exact: true });
      const drawer = page.locator('.assistant-navigation-sheet[data-side=left]');
      const arrow = drawer.getByTestId('sidebar-harness-recent');
      const menu = page.getByRole('menu');
      await nav.tap();
      const tapTargets = await page.evaluateHandle(() => {
        const targets: string[] = [];
        for (const type of ['pointerdown', 'pointerup', 'click']) {
          document.addEventListener(type, event => {
            const el = event.target instanceof Element ? event.target.closest('[data-testid],[data-slot]') : null;
            targets.push(type + ' ' + (el?.getAttribute('data-testid') ?? el?.getAttribute('data-slot') ?? 'other'));
          }, { capture: true, once: true });
        }
        return targets;
      });
      await arrow.tap();
      await expect(menu).toBeVisible();
      // The old backdrop click unmounted both layers after the 340 ms close animation.
      await page.waitForTimeout(550);
      const sequence = (await tapTargets.jsonValue()).join(' → ');
      console.info(`[${width}px sidebar recent] ${sequence}`);
      await testInfo.attach('arrow-tap-targets', { body: sequence, contentType: 'text/plain' });
      await expect(drawer).toBeInViewport({ ratio: 0.99 });
      await expect(arrow).toHaveAttribute('aria-expanded', 'true');
      const bounds = await menu.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(844);
      await expect(page).toHaveURL(/#\/today$/);
      await page.screenshot({ path: testInfo.outputPath('sidebar-recent.png') });
      await menu.getByRole('menuitem', { name: /最近的 Claude 会话/ }).tap();
      await expect(page).toHaveURL(/sessionId=session-claude&harness=claude&project=location-dovun$/);
      await expect(page.getByRole('region', { name: '会话详情' }).getByText('历史锚点：最近的 Claude 会话', { exact: true })).toBeVisible();
      await expect(drawer).toHaveCount(0);

      await page.goto('/#/today');
      await nav.tap();
      await arrow.tap();
      await expect(menu).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(arrow).toBeFocused();
      await page.touchscreen.tap(width - 28, 400);
      await expect(drawer).toHaveCount(0);
      await expect(page).toHaveURL(/#\/today$/);
    });
  }

  for (const width of [320, 390]) for (const theme of ['light', 'dark'] as const) {
    test(`${width}px ${theme} — scoped drawers, native scrolling and history`, async ({ page }, testInfo) => {
      test.setTimeout(65_000);
      const sessions = fixtureSessions();
      const paragraphs = Array.from({ length: 50 }, (_, i) => '合成段落 ' + i + '，用于滚动这条历史。');
      sessions[2].reply = [...paragraphs, '```text\n' + 'sample-field '.repeat(30) + '\n```', ...paragraphs].join('\n\n');
      const writes: string[] = [];
      page.on('request', req => {
        const path = new URL(req.url()).pathname;
        if (path.startsWith('/api/v1/harness-sessions') && req.method() !== 'GET' && !path.endsWith('/native/index')) writes.push(req.method() + ' ' + path);
      });
      await mockHarness(page, { sessions });
      await page.setViewportSize({ width, height: 780 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference' });
      await page.goto('/#/more');
      await expect(page.locator('html')).toHaveClass(new RegExp('(?:^| )' + theme + '(?: |$)'));
      await page.getByTestId('more-harness-sessions').click();
      const chooser = page.getByRole('heading', { name: '选择 Harness', exact: true });
      await expect(chooser).toBeVisible();
      const cdp = await page.context().newCDPSession(page);
      const left = page.locator('.assistant-navigation-sheet[data-side=left]');
      const right = page.getByRole('dialog').and(page.locator('.assistant-navigation-sheet[data-side=right]'));
      const drawers = page.locator('.assistant-navigation-sheet');
      const chat = page.locator('.harness-thread');
      const trigger = chat.getByRole('button', { name: '当前 Harness 的会话' });
      const row = (id: string) => page.locator('.harness-session-row[data-session-id="' + id + '"] .harness-session-row-open');
      const swipe = (a: number, b: number, mid?: () => Promise<void>, cancel = false) =>
        touchDrag(cdp, { x: a, y: 295 }, { x: b, y: 295 }, mid, cancel);
      const start = 40, end = width - 40;
      async function partial(side: 'left' | 'right') {
        const sheet = side === 'left' ? left : right;
        await expect(drawers).toHaveCount(1);
        await expect(sheet).toHaveAttribute('data-dragging', '');
        const b = (await sheet.boundingBox())!;
        const hidden = side === 'left' ? -b.x : b.x + b.width - width;
        expect(hidden).toBeGreaterThan(8);
        expect(hidden).toBeLessThan(b.width - 8);
      }
      async function opened(side: 'left' | 'right') {
        await expect(drawers).toHaveCount(1);
        await expect.poll(async () => {
          const b = await (side === 'left' ? left : right).boundingBox();
          return b ? Math.abs(side === 'left' ? b.x : b.x + b.width - width) : Infinity;
        }).toBeLessThan(2);
      }
      await swipe(end, start);
      await expect(drawers).toHaveCount(0);
      await page.getByRole('button', { name: 'Codex', exact: true }).tap();
      await expect(page.getByRole('heading', { name: 'Codex', exact: true })).toBeVisible();
      await swipe(end, start);
      await expect(drawers).toHaveCount(0);
      await row('session-codex').tap();
      await expect(trigger).toBeEnabled();
      await expect(chat.locator('header')).toHaveCount(1);
      for (const control of [trigger, chat.getByRole('button', { name: '主导航' })]) {
        const bounds = (await control.boundingBox())!;
        expect(bounds.width).toBeGreaterThanOrEqual(44);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
      }
      for (const [a, b] of [[4, end], [width - 4, start]]) {
        await swipe(a, b);
        await expect(drawers).toHaveCount(0);
      }
      const input = chat.getByRole('textbox', { name: '输入消息' });
      await input.fill('合成草稿');
      const field = (await input.boundingBox())!;
      await touchDrag(cdp, { x: field.x + field.width * .75, y: field.y + field.height / 2 },
        { x: field.x + field.width * .25, y: field.y + field.height / 2 });
      await expect(drawers).toHaveCount(0);
      await expect(input).toHaveValue('合成草稿');
      await input.blur();
      const text = chat.getByText('同一 Harness 会话的虚构历史', { exact: true });
      await text.evaluate(el => { getSelection()!.setBaseAndExtent(el, 0, el, el.childNodes.length); });
      expect(await page.evaluate(() => getSelection()?.toString())).toContain('虚构历史');
      await swipe(end, start);
      await expect(drawers).toHaveCount(0);
      await page.evaluate(() => getSelection()?.removeAllRanges());
      await swipe(end, start, () => partial('right'), true);
      await expect(drawers).toHaveCount(0);
      await swipe(start, end, () => partial('left'));
      await opened('left');
      await left.locator('.assistant-navigation-close').tap();
      await expect(drawers).toHaveCount(0);
      await swipe(end, start, () => partial('right'));
      await opened('right');
      await expect(right).toHaveAccessibleName('当前 Harness 的会话');
      await expect(right.locator('.harness-session-row')).toHaveCount(2);
      await expect(right.getByText('最近的 Claude 会话')).toHaveCount(0);
      await expect(row('session-codex')).toHaveAttribute('aria-current', 'page');
      // Drag the open panel toward its own edge. It can dismiss, never handing off to global navigation.
      await swipe(start + 36, end, async () => { await expect(left).toHaveCount(0); });
      await expect(drawers).toHaveCount(0);
      await trigger.tap();
      await opened('right');
      await page.screenshot({ path: testInfo.outputPath('context-' + width + '-' + theme + '.png') });
      await row('session-offline').tap();
      await expect(drawers).toHaveCount(0);
      await expect(chat).toHaveAttribute('data-session-id', 'session-offline');
      await expect(page).toHaveURL(/harness=codex/);
      const hash = new URL(page.url()).hash;
      await trigger.tap();
      await opened('right');
      await right.getByRole('button', { name: '选择 Harness' }).tap();
      await right.getByRole('button', { name: 'Claude Code', exact: true }).tap();
      await expect(right.locator('.harness-session-row')).toHaveCount(1);
      await right.getByRole('button', { name: '关闭会话列表' }).tap();
      await expect(drawers).toHaveCount(0);
      expect(new URL(page.url()).hash).toBe(hash);
      await expect(trigger).toBeFocused();

      // Let the *native* vertical pan finish before starting a second touch stream.
      const scroller = chat.locator('[data-chat-scroll]');
      const code = scroller.locator('pre').filter({ hasText: 'sample-field' });
      await expect(code).toHaveCount(1);
      await scroller.evaluate(el => { el.scrollTop = 0; });
      await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBe(0);
      const bounds = (await scroller.boundingBox())!;
      const y = Math.round(bounds.y + bounds.height * 0.66);
      const pan = await scroller.evaluateHandle(el => {
        const state = { moved: false, ended: false };
        const onScroll = () => { if (el.scrollTop > 20) state.moved = true; };
        const onEnd = () => {
          if (!state.moved) return;
          state.ended = true;
          el.removeEventListener('scroll', onScroll);
          el.removeEventListener('scrollend', onEnd);
        };
        el.addEventListener('scroll', onScroll);
        el.addEventListener('scrollend', onEnd);
        return state;
      });
      await touchDrag(cdp, { x: width / 2, y }, { x: width / 2, y: y - 130 });
      await expect.poll(() => pan.evaluate(s => s.ended)).toBe(true);
      expect(await scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(20);
      await expect(drawers).toHaveCount(0);
      await code.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const sample = await code.evaluate(el => {
        const b = el.getBoundingClientRect(), parent = el.closest('[data-chat-scroll]')!.getBoundingClientRect();
        const y = (Math.max(0, b.top, parent.top) + Math.min(innerHeight, b.bottom, parent.bottom)) / 2;
        // The Markdown renderer places a copy button over the upper right of each block.
        const a = Math.min(innerWidth - 30, b.right - 54), z = Math.max(30, b.left + 12);
        return { from: { x: a, y }, to: { x: z, y }, hits: el.contains(document.elementFromPoint(a, y)),
          scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, viewport: b.toJSON(), parent: parent.toJSON() };
      });
      expect(sample.hits, JSON.stringify(sample)).toBe(true);
      expect(sample.scrollWidth).toBeGreaterThan(sample.clientWidth);
      expect(sample.from.x - sample.to.x).toBeGreaterThan(60);
      expect(await code.evaluate(el => el.scrollLeft)).toBe(0);
      await touchDrag(cdp, sample.from, sample.to);
      await expect.poll(() => code.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
      await expect(drawers).toHaveCount(0);

      await trigger.tap();
      await opened('right');
      await expect(right.getByRole('heading', { name: 'Codex', exact: true })).toBeVisible();
      await right.getByRole('button', { name: '选择 Harness' }).tap();
      await right.getByRole('button', { name: 'Claude Code', exact: true }).tap();
      await row('session-claude').tap();
      await expect(drawers).toHaveCount(0);
      await expect(page).toHaveURL(/harness=claude/);
      await expect(chat).toHaveAttribute('data-session-id', 'session-claude');
      await page.goBack();
      await expect(page.getByRole('heading', { name: 'Codex', exact: true })).toBeVisible();
      await page.goForward();
      await expect(chat).toHaveAttribute('data-session-id', 'session-claude');

      // Older links don't always have a provider. Even a stale hint must yield to the detail.
      for (const suffix of ['', '&harness=codex&project=location-docs']) {
        await page.goto('/#/runs?tab=sessions&sessionId=session-claude' + suffix);
        await trigger.tap();
        await opened('right');
        await expect(right.getByRole('heading', { name: 'Claude Code', exact: true })).toBeVisible();
        await expect(right.locator('.harness-session-row')).toHaveCount(1);
        await expect(row('session-claude')).toHaveAttribute('aria-current', 'page');
        await page.keyboard.press('Escape');
        await expect(drawers).toHaveCount(0);
      }
      await chat.getByRole('button', { name: '主导航' }).tap();
      await opened('left');
      await left.getByTestId('sidebar-harness-sessions').tap();
      await expect(chooser).toBeVisible();
      await expect(drawers).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await cdp.send('Input.synthesizePinchGesture', {
        x: width / 2, y: 260, scaleFactor: 1.4, relativeSpeed: 500, gestureSourceType: 'touch',
      });
      await expect.poll(() => page.evaluate(() => visualViewport?.scale ?? 1)).toBeGreaterThan(1);
      await expect(drawers).toHaveCount(0);
      expect(writes).toEqual([]);
    });
  }
});
