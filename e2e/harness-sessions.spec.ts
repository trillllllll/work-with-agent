import { createCanvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import { test, expect, devices, type APIResponse, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { HarnessHistoryPage, HarnessSnapshot } from '../server/src/node-agent/harness-protocol.js';
import { readRecords, writeSession } from '../server/test/dsh-fixtures.mjs';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// node:sqlite 只能带 node: 前缀加载，静态 import 会让 Playwright 的 load hook 在加载 spec 时报错；改为运行时从内置模块取。
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

const listUrl = '/#/runs?tab=sessions';
const apiUrl = '/api/v1/harness-sessions';

function conversationRow(page: Page, title: string) {
  return page.locator('button.harness-session-row-open').filter({ has: page.getByText(title, { exact: true }) });
}

function harnessFixtureEnvironment(root: string) {
  const missing = join(root, 'uninstalled-harness');
  return {
    ...process.env,
    DOVUN_CODEX_BIN: missing, DOVUN_CLAUDE_BIN: missing, DOVUN_ZCODE_BIN: missing,
    OPENCODE_BIN: missing, DOVUN_GROK_BIN: missing, DOVUN_DSH_BIN: missing, DOVUN_KIMI_BIN: missing,
  };
}

async function data<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data as T;
}

test('opens a project ZCode history on a phone and continues its original session', async ({ browser, page, request, baseURL, extraHTTPHeaders }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'The test opens a phone viewport itself.');
  test.setTimeout(65_000);
  await resetE2eDatabase();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-zcode-browser-')));
  const context = await browser.newContext({ ...devices['iPhone 13'], baseURL, extraHTTPHeaders, locale: 'zh-CN',
    storageState: await page.context().storageState() });
  let agent: ChildProcess | undefined;
  let nodeId: string | undefined;
  try {
    const project = join(root, 'zcode-project');
    const other = join(root, 'zcode-other-project');
    await Promise.all([mkdir(project), mkdir(other)]);
    const threadId = 'sess_zcode_mac_original';
    const otherId = 'sess_zcode_other';
    const archivedId = 'sess_zcode_archived';
    const store = join(root, 'zcode-store.json');
    const finishTool = join(root, 'finish-zcode-tool');
    const state = join(root, 'zcode-guard.db');
    const db = new DatabaseSync(state);
    db.exec('CREATE TABLE session_runtime_presence (session_id TEXT, process_id INTEGER)');
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, permission TEXT, time_deleted INTEGER)');
    db.prepare('INSERT INTO session (id) VALUES (?)').run(threadId);
    db.close();
    const indexDir = join(root, '.zcode/v2');
    await mkdir(indexDir, { recursive: true });
    const desktopIndex = new DatabaseSync(join(indexDir, 'tasks-index.sqlite'));
    try {
      desktopIndex.exec(`CREATE TABLE tasks (workspace_key TEXT, workspace_path TEXT, task_id TEXT, host_id TEXT DEFAULT 'local',
        workspace_identity TEXT, pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, cli_deleted INTEGER DEFAULT 0,
        sort_order INTEGER, cli_updated_at INTEGER, updated_at INTEGER DEFAULT 1);
        CREATE TABLE task_groups (group_id TEXT, title TEXT);
        CREATE TABLE task_group_members (group_id TEXT, workspace_key TEXT, task_id TEXT, sort_order INTEGER, added_at INTEGER);
        CREATE TABLE task_group_view_node_orders (node_type TEXT, node_key TEXT, sort_order INTEGER);
        CREATE TABLE projects (project_id TEXT, host_id TEXT, pinned INTEGER, deleted INTEGER, position INTEGER);
        CREATE TABLE project_roots (project_id TEXT, root_path TEXT, position INTEGER);
        INSERT INTO task_groups VALUES ('desktop-group', '桌面原生分组');
        INSERT INTO task_group_view_node_orders VALUES ('group','desktop-group',0);
        INSERT INTO projects VALUES ('pinned-project','local',1,0,0)`);
      desktopIndex.prepare('INSERT INTO project_roots VALUES (?,?,0)').run('pinned-project', other);
      const task = desktopIndex.prepare('INSERT INTO tasks (workspace_key, workspace_path, task_id, pinned, archived, sort_order) VALUES (?, ?, ?, ?, ?, ?)');
      task.run(project, project, threadId, 1, 0, 0);
      task.run(other, other, otherId, 0, 0, 1);
      task.run(project, project, archivedId, 0, 1, 2);
      const member = desktopIndex.prepare('INSERT INTO task_group_members VALUES (?,?,?,?,0)');
      member.run('desktop-group', project, threadId, 0);
      member.run('desktop-group', other, otherId, 1);
    } finally { desktopIndex.close(); }
    await writeFile(store, JSON.stringify([project, other, project].map((cwd, index) => ({
      sessionId: [threadId, otherId, archivedId][index],
      workspace: { workspacePath: cwd, workspaceKey: cwd }, updatedAt: Date.now(),
      title: ['Mac 上的原 ZCode 对话', '另一个项目的 ZCode 对话', 'Mac 上的归档 ZCode 对话'][index],
      ...(index === 0 ? { config: { provider: 'account:old-coding-plan', model: 'GLM-5.4', thought: '', mode: 'build', planEnabled: false } } : {}),
      rows: Array.from({ length: 44 }, (_, i) => [
        ...(!index && i === 43 ? [{ kind: 'turnHeader', turnId: 'turn-history-' + i, state: 'failed' }] : []),
        { kind: 'userInput', turnId: 'turn-history-' + i, entityId: 'input-history-' + i, text: 'ZCode 历史消息 ' + i },
        ...(!index && i === 0 ? Array.from({ length: 60 }, (_, tool) => ({
          kind: 'toolCall', turnId: 'turn-history-0', entityId: 'history-tool-' + tool, toolName: 'Bash', status: 'success',
          input: { command: 'printf history-' + tool }, output: { text: 'ZCode 历史输出 ' + tool },
        })) : []),
      ]).flat().map((row, position) => ({ ...row, rowId: position + 1 })),
    }))));
    const node = await data<{ node: { id: string }; token: string }>(await request.post('/api/nodes', { data: { name: 'ZCode 测试 Mac' } }));
    nodeId = node.node.id;
    agent = spawn(process.execPath, ['--import', 'tsx', resolve('server/src/node-agent/index.ts'), '--server', process.env.E2E_API_URL!,
      '--roots', root, '--data', join(root, 'node')], { stdio: 'ignore', env: {
      ...harnessFixtureEnvironment(root), DOVUN_NODE_TOKEN: node.token, DOVUN_CODEX_BIN: resolve('server/test/stub-harness-codex.mjs'),
      DOVUN_ZCODE_BIN: resolve('server/test/stub-harness-zcode.mjs'), ZCODE_SESSION_DB_PATH: state, HARNESS_TEST_ZCODE_STORE: store,
      HARNESS_TEST_ZCODE_TOOL_FINISH: finishTool, ZCODE_DATA_BASE_DIR: root,
    } });
    const phone = await context.newPage();
    await phone.goto(listUrl);
    const choice = phone.getByRole('button', { name: 'ZCode', exact: true });
    await expect(choice).toBeVisible({ timeout: 18_000 });
    await choice.tap();
    const original = conversationRow(phone, 'Mac 上的原 ZCode 对话');
    const archived = conversationRow(phone, 'Mac 上的归档 ZCode 对话');
    await expect(original).toBeVisible({ timeout: 15_000 });
    await expect(phone.getByRole('heading', { name: /^zcode-project/ })).toBeVisible();
    await expect(phone.locator('.harness-session-group').first().getByRole('heading', { name: /^已置顶项目 zcode-other-project/ })).toBeVisible();
    await expect(archived).toHaveCount(0);
    await phone.getByRole('button', { name: '分组', exact: true }).tap();
    const nativeGroup = phone.locator('.harness-session-group').filter({ has: phone.getByRole('heading', { name: /^桌面原生分组/ }) });
    await expect(nativeGroup.locator(original)).toBeVisible();
    await expect(nativeGroup.locator(conversationRow(phone, '另一个项目的 ZCode 对话'))).toBeVisible();
    await phone.getByRole('button', { name: '归档', exact: true }).tap();
    await expect(archived).toBeVisible();
    await phone.getByRole('button', { name: '按项目', exact: true }).tap();
    await original.tap();
    const chat = phone.getByRole('region', { name: '会话详情' });
    const timeline = chat.getByRole('list', { name: '会话消息', exact: true });
    await expect(chat.locator('header [role=status]')).toHaveText('已连接', { timeout: 15_000 });
    await expect(timeline.getByText('ZCode 当前轮执行失败', { exact: true })).toBeVisible();
    await expect(chat.getByRole('button', { name: '会话设置' })).toContainText('GLM-5.4');
    await chat.getByRole('button', { name: '会话设置' }).tap();
    const settings = phone.getByRole('dialog', { name: '会话设置' });
    await expect(settings.getByText('当前模型 GLM-5.4 在 Mac 上暂不可用。')).toBeVisible();
    await expect(settings.getByRole('radiogroup', { name: '模型', exact: true }).getByRole('radio')).toHaveText([
      'Fixture ZCode A', 'Fixture ZCode B',
    ]);
    await expect(settings.getByRole('button', { name: '刷新模型列表' })).toBeEnabled();
    await settings.getByRole('radio', { name: 'Fixture ZCode B' }).tap();
    await expect(settings.getByRole('radio', { name: 'Fixture ZCode B' })).toBeChecked();
    const effort = settings.getByRole('radiogroup', { name: '思考档位' });
    await expect(effort.getByRole('radio', { name: '高', exact: true })).toBeChecked();
    await effort.getByRole('radio', { name: '低', exact: true }).tap();
    await expect(effort.getByRole('radio', { name: '低', exact: true })).toBeChecked();
    const id = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId');
    const settingsPath = apiUrl + '/' + id;
    const { threadId: settingsThread, snapshot: settingsSnapshot } = await data<{ threadId: string; snapshot: HarnessSnapshot }>(
      await request.get(settingsPath + '?settings=1&modelSelection=1&permissions=1&advancedPermissions=1'));
    expect(settingsThread).toBe(threadId);
    expect(settingsSnapshot.view.settings?.effort).toBe('low');
    const revision = settingsSnapshot.view.settings!.revision;
    const configure = { operation: 'configure', commandId: 'fixture-invalid-effort', expectedEpoch: settingsSnapshot.epoch,
      expectedSettingsRevision: revision, changes: { effort: 'not-offered' } };
    const stale = await request.post(settingsPath + '/commands', { data: { ...configure, expectedSettingsRevision: revision + 1 } });
    expect(stale.status()).toBe(409);
    expect((await stale.json()).code).toBe('HARNESS_SETTINGS_STALE');
    const rejected = await data<{ commandId: string }>(await request.post(settingsPath + '/commands', { data: configure }));
    await expect.poll(async () => data(await request.get(settingsPath + '/commands/' + rejected.commandId)))
      .toMatchObject({ status: 'rejected', error: '这个模型不支持所选思考档位' });
    await settings.getByRole('radio', { name: /^自主模式/ }).tap();
    await expect(settings.getByRole('radio', { name: /^自主模式/ })).toBeChecked();
    await phone.keyboard.press('Escape');
    await expect(timeline.getByText('ZCode 历史消息 43', { exact: true })).toBeVisible();
    const oldest = timeline.getByText('ZCode 历史消息 0', { exact: true });
    const more = chat.getByRole('button', { name: '加载更早的消息' });
    // WebKit can load the older page while scrolling the button into view.
    await expect.poll(async () => {
      if (await oldest.count()) return true;
      if (await more.count()) await more.click({ timeout: 1_000 }).catch(() => undefined);
      return (await oldest.count()) > 0;
    }, { timeout: 18_000 }).toBe(true);
    const oldProcess = chat.locator('[data-harness-turn="turn-history-0"] [data-harness-process]');
    await expect(oldProcess.locator('[data-harness-tool]')).toHaveCount(60);
    await oldProcess.locator(':scope > summary').tap();
    const oldTool = oldProcess.locator('[data-harness-tool="history-tool-0"]');
    await oldTool.locator('summary').tap();
    await expect(oldTool.getByLabel('命令输出')).toHaveText('ZCode 历史输出 0');
    await phone.reload();
    await expect(oldProcess).toHaveAttribute('open', '');
    await expect(oldTool.getByLabel('命令输出')).toHaveText('ZCode 历史输出 0');
    await expect(oldTool.locator('summary')).toBeInViewport();
    const composer = chat.getByRole('textbox', { name: '输入消息' });
    await expect(composer).toHaveAttribute('placeholder', '发消息给 ZCode');
    const sendRoute = (url: URL) => url.pathname === settingsPath + '/commands' && url.searchParams.get('advancedPermissions') === '1';
    await phone.route(sendRoute, (route) => route.fulfill({ status: 409, json: { data: null, error: 'Fixture rejected send' } }));
    await composer.fill('保留发送失败的草稿');
    await chat.getByRole('button', { name: '发送', exact: true }).tap();
    await chat.getByRole('button', { name: '恢复到输入框' }).tap();
    await expect(composer).toHaveValue('保留发送失败的草稿');
    await phone.unroute(sendRoute);
    let unblock!: () => void;
    const delayed = new Promise<void>((resolve) => { unblock = resolve; });
    await phone.route(sendRoute, async (route) => { await delayed; await route.continue(); });
    await composer.fill('从手机接着聊');
    await chat.getByRole('button', { name: '发送', exact: true }).tap();
    try {
      await expect(composer).toHaveValue('');
      await expect(chat.locator('[data-harness-outgoing]')).toContainText('待 Mac 接收');
      await expect(timeline.getByText('从手机接着聊', { exact: true })).toHaveCount(1);
    } finally { unblock(); }
    const liveTurn = timeline.locator('[data-harness-turn]').filter({ has: phone.getByText('从手机接着聊', { exact: true }) });
    await expect(liveTurn.getByLabel('命令输出')).toHaveText('正在执行命令');
    await phone.unroute(sendRoute);
    await expect(timeline.getByText('从手机接着聊', { exact: true })).toHaveCount(1);
    await expect(liveTurn.locator('[data-tool-status]')).toHaveText('执行中');
    await expect(composer).toHaveAttribute('placeholder', '发消息给 ZCode');
    await writeFile(finishTool, '');
    const answer = timeline.getByText('ZCode remembers ZCode 历史消息 0 · 从手机接着聊', { exact: true });
    await expect(answer).toBeVisible({ timeout: 12_000 });
    await expect(chat.getByRole('status').filter({ hasText: /^ZCode 已受理$/ })).toBeVisible();
    const detail = async () => data<{ threadId: string; snapshot: HarnessSnapshot | null }>(await request.get(apiUrl + '/' + id + '?timeline=1'));
    expect((await detail()).threadId).toBe(threadId);
    expect(JSON.parse(await readFile(store, 'utf8')).find((session: { sessionId: string }) => session.sessionId === threadId))
      .toMatchObject({ config: { model: 'model-b', thought: 'low' }, lastTurnThought: 'low' });
    await expect.poll(async () => (await detail()).snapshot?.view.turn?.id).toMatch(/^stored-/);
    await phone.reload();
    await expect(chat).toHaveAttribute('data-session-id', id!);
    await expect(answer).toHaveCount(1);
    await expect(chat.getByRole('button', { name: '会话设置' })).toContainText('Fixture ZCode B');
    const completedProcess = liveTurn.locator('[data-harness-process]');
    await completedProcess.locator(':scope > summary').tap();
    await expect(completedProcess.locator('[data-harness-tool]')).toHaveCount(1);
    await completedProcess.locator('[data-harness-tool] summary').tap();
    await expect(completedProcess.getByLabel('命令输出')).toHaveText('命令执行完成');
    await expect(completedProcess.locator('[data-tool-status]')).toHaveText('已完成');
    await phone.goto(listUrl + '&harness=zcode');
    await phone.getByRole('button', { name: '新建会话', exact: true }).tap();
    const newSession = phone.getByRole('dialog', { name: '新建会话' });
    await newSession.getByRole('radio', { name: /zcode-project/ }).tap();
    await newSession.getByRole('button', { name: '开启 ZCode 会话' }).tap();
    await expect(phone).toHaveURL(/sessionId=/);
    const newId = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId');
    expect(newId).not.toBe(id);
    await expect.poll(async () => (await data<{ threadId: string }>(await request.get(apiUrl + '/' + newId))).threadId).toMatch(/^sess_created_/);
    expect((await detail()).threadId).toBe(threadId);
  } finally {
    if (agent && agent.exitCode === null && agent.signalCode === null) {
      const exited = once(agent, 'exit');
      agent.kill('SIGTERM');
      await exited;
    }
    if (nodeId) {
      await e2eDatabase.harnessSession.deleteMany({ where: { nodeId } });
      await e2eDatabase.harnessDirectory.deleteMany({ where: { nodeId } });
    }
    await context.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('opens a project OpenCode history on a phone and continues its original session', async ({ browser, page, request, baseURL, extraHTTPHeaders }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'The test opens a phone viewport itself.');
  test.setTimeout(60_000);
  await resetE2eDatabase();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-opencode-browser-')));
  const context = await browser.newContext({ ...devices['iPhone 13'], baseURL, extraHTTPHeaders, locale: 'zh-CN',
    storageState: await page.context().storageState() });
  let agent: ChildProcess | undefined;
  let service: ChildProcess | undefined;
  let nodeId: string | undefined;
  try {
    const project = join(root, 'opencode-project');
    await mkdir(project);
    const threadId = 'ses_opencode_mac_original';
    const store = join(root, 'opencode-store.json');
    const catalog = join(root, 'catalog');
    await writeFile(catalog, 'empty');
    await writeFile(store, JSON.stringify({ counters: { session: 1 }, sessions: [{
      id: threadId, title: 'Mac 上的原 OpenCode 对话', agent: 'build', outcome: 'succeeded', running: false,
      location: { directory: project }, permissions: [],
      time: { created: 1, updated: 2 }, messages: [
        { id: 'user-original', type: 'user', text: '原 OpenCode 历史消息', time: { created: 1 } },
        { id: 'assistant-original', type: 'assistant', content: [
          { type: 'reasoning', text: '先思考历史问题' },
          { type: 'text', text: '原 OpenCode 历史回复' },
        ], time: { created: 2 } },
        { id: 'idle-original', type: 'idle', outcome: 'succeeded', time: { created: 2 } },
      ] }] }));
    service = spawn(process.execPath, [resolve('server/test/stub-opencode-service.mjs'), '--port=0'], {
      env: { ...process.env, HARNESS_TEST_OPENCODE_STORE: store, HARNESS_TEST_OPENCODE_ASK: '1', HARNESS_TEST_OPENCODE_NO_MODEL: '1',
        HARNESS_TEST_OPENCODE_CATALOG: catalog, HARNESS_TEST_OPENCODE_REASONING: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise<number>((resolve) => {
      service!.stdout!.on('data', (chunk) => {
        const match = /"port":(\d+)/.exec(String(chunk));
        if (match) resolve(Number(match[1]));
      });
    });
    const startedOnMac = await fetch(`http://127.0.0.1:${port}/api/session/${threadId}/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'msg_native-running', text: 'Mac 已经发出的问题' }),
    });
    expect(startedOnMac.ok).toBe(true);
    const node = await data<{ node: { id: string }; token: string }>(await request.post('/api/nodes', { data: { name: 'OpenCode 测试 Mac' } }));
    nodeId = node.node.id;
    agent = spawn(process.execPath, ['--import', 'tsx', resolve('server/src/node-agent/index.ts'), '--server', process.env.E2E_API_URL!,
      '--roots', root, '--data', join(root, 'node')], { stdio: 'ignore', env: {
      ...harnessFixtureEnvironment(root), DOVUN_NODE_TOKEN: node.token,
      OPENCODE_SERVICE_URL: `http://127.0.0.1:${port}`, OPENCODE_BIN: resolve('server/test/stub-opencode-service.mjs'),
    } });
    const phone = await context.newPage();
    await phone.goto(listUrl);
    await phone.getByRole('button', { name: 'OpenCode', exact: true }).tap();
    await expect(phone.getByRole('heading', { name: 'OpenCode', exact: true })).toBeVisible();
    const original = phone.getByRole('button', { name: /^Mac 上的原 OpenCode 对话(?:\s|$)/ });
    await expect(original).toBeVisible({ timeout: 18_000 });
    await original.tap();
    const chat = phone.getByRole('region', { name: '会话详情' });
    // Mac 上那一轮正等着审批：头部状态显示可点的「待确认」，而不是「已连接」。
    await expect(chat.locator('header').getByRole('button', { name: '待确认', exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(chat.getByText('原 OpenCode 历史回复', { exact: true })).toBeVisible();
    await expect(chat.getByText('Mac 已经发出的问题', { exact: true })).toBeVisible();
    const projectAllow = chat.getByRole('button', { name: '本项目内允许匹配操作', exact: true });
    await expect(projectAllow).toBeVisible();
    await expect(chat.getByRole('button', { name: '本会话内允许', exact: true })).toHaveCount(0);
    await expect(chat.locator('header.assistant-header')).toHaveCount(1);
    await expect(chat.getByRole('button', { name: '会话设置' })).toContainText('跟随本机默认');
    const openSessionId = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId')!;
    await expect.poll(async () => (await e2eDatabase.harnessCommand.findMany({
      where: { sessionId: openSessionId, status: 'accepted' },
    })).some((command) => {
      const payload = JSON.parse(command.payload);
      return payload.operation === 'configure' && payload.nativeConfirmed === true && Object.keys(payload.changes).length === 0;
    })).toBe(true);
    await expect(chat.getByRole('button', { name: '会话设置' })).toBeEnabled();
    // Change the Mac catalog between entry and panel open: opening must fetch again.
    await writeFile(catalog, 'error');
    await chat.getByRole('button', { name: '会话设置' }).tap();
    const settings = phone.getByRole('dialog', { name: '会话设置' });
    await expect(settings.getByText(/工具权限由 Mac 上的 OpenCode 项目规则决定/)).toBeVisible();
    await expect(settings.getByText('只读', { exact: true })).toHaveCount(0);
    await expect(settings.getByText('暂时读不到 Mac 上的模型列表。')).toBeVisible();
    await expect(settings.getByRole('button', { name: '保存设置' })).toBeDisabled();
    await writeFile(catalog, 'ready');
    await settings.getByRole('button', { name: '刷新会话设置' }).tap();
    const plain = settings.getByRole('radio', { name: 'Stub Plain', exact: true });
    const model = settings.getByRole('radio', { name: 'Stub Model', exact: true });
    const saveSettings = settings.getByRole('button', { name: '保存设置' });
    await expect(plain).toBeEnabled();
    await expect(plain).not.toBeChecked();
    await expect(model).not.toBeChecked();
    await model.tap();
    await settings.getByRole('radio', { name: '高', exact: true }).tap();
    await expect(model).toBeChecked();
    const originalSession = async () => JSON.parse(await readFile(store, 'utf8')).sessions.find((row: { id: string }) => row.id === threadId);
    expect((await originalSession()).model).toBeUndefined();
    // When a native save fails, keep both draft values and the original committed state.
    await writeFile(catalog, 'reject-save');
    await saveSettings.tap();
    await expect(settings.getByText(/OpenCode 未确认模型设置/)).toBeVisible();
    await expect(model).toBeChecked();
    await expect(settings.getByRole('radio', { name: '高', exact: true })).toBeChecked();
    expect((await originalSession()).model).toBeUndefined();
    await expect(settings.getByText('已保存会话设置', { exact: true })).toHaveCount(0);
    await writeFile(catalog, 'ready');
    await saveSettings.tap();
    await expect(settings.getByText('已保存会话设置', { exact: true })).toBeVisible();
    expect((await originalSession()).model).toEqual({ providerID: 'opencode', id: 'stub-model', variant: 'high' });
    await phone.keyboard.press('Escape');
    await expect(settings).toBeHidden();

    // External Mac update shows up just by reopening; editing the new draft is not a save.
    const changedOnMac = await fetch(`http://127.0.0.1:${port}/api/session/${threadId}/model`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: { id: 'stub-model', providerID: 'opencode', variant: 'low' } }),
    });
    expect(changedOnMac.ok).toBe(true);
    await chat.getByRole('button', { name: '会话设置' }).tap();
    await expect(settings.getByRole('radio', { name: '低', exact: true })).toBeChecked();
    await expect(plain).toBeEnabled();
    await plain.tap();
    await expect(settings.getByRole('radio', { name: '默认档位', exact: true })).toBeChecked();
    await saveSettings.tap();
    await expect(settings.getByText('已保存会话设置', { exact: true })).toBeVisible();
    expect((await originalSession()).model).toEqual({ providerID: 'opencode', id: 'stub-plain' });
    await phone.keyboard.press('Escape');
    await chat.getByRole('button', { name: '会话设置' }).tap();
    await expect(plain).toBeChecked();
    await expect(model).toBeEnabled();
    await model.tap();
    await settings.getByRole('radio', { name: '高', exact: true }).tap();
    // Leave the draft unsaved; the next queued prompt must use the committed plain model.
    await phone.keyboard.press('Escape');
    await expect(settings).toBeHidden();
    const composer = chat.getByRole('textbox', { name: '输入消息' });
    await composer.fill('从手机接着聊');
    await chat.getByRole('button', { name: '排到下一轮', exact: true }).tap();
    await expect(chat.getByText('从手机接着聊', { exact: true }).first()).toBeVisible();
    await projectAllow.tap();
    await expect(chat.getByText('OpenCode stub 记得 从手机接着聊', { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(chat.getByText('OpenCode stub 记得 从手机接着聊', { exact: true })).toHaveCount(1);
    await expect(chat.getByText('从手机接着聊', { exact: true })).toHaveCount(1);
    expect(JSON.parse(await readFile(store, 'utf8')).sessions.find((row: { id: string }) => row.id === threadId).model)
      .toEqual({ providerID: 'opencode', id: 'stub-plain' });
    expect((await originalSession()).messages.filter((item: { type: string }) => item.type === 'assistant').at(-1).model)
      .toEqual({ providerID: 'opencode', id: 'stub-plain' });
    const id = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId');
    expect((await data<{ threadId: string }>(await request.get(apiUrl + '/' + id))).threadId).toBe(threadId);
    await composer.fill('模拟 OpenCode 执行失败');
    await chat.getByRole('button', { name: '发送', exact: true }).tap();
    const failedTurn = chat.locator('[data-harness-turn]').filter({ hasText: '模拟 OpenCode 执行失败' });
    await expect(failedTurn.getByText('OpenCode 当前轮执行失败', { exact: true })).toBeVisible({ timeout: 12_000 });
    await phone.reload();
    await expect(chat.getByText('OpenCode stub 记得 从手机接着聊', { exact: true })).toHaveCount(1);
    await expect(failedTurn.getByText('OpenCode 当前轮执行失败', { exact: true })).toBeVisible();
    await phone.goto(listUrl + '&harness=opencode');
    await phone.getByRole('button', { name: '新建会话', exact: true }).tap();
    const newSession = phone.getByRole('dialog', { name: '新建会话' });
    await newSession.getByRole('radio', { name: /opencode-project/ }).tap();
    await newSession.getByRole('button', { name: '开启 OpenCode 会话' }).tap();
    await expect(phone).toHaveURL(/sessionId=/);
    const newId = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId');
    expect(newId).not.toBe(id);
    await expect.poll(async () => (await data<{ threadId: string }>(await request.get(apiUrl + '/' + newId))).threadId).toMatch(/^ses_test_/);
    await expect(chat.getByRole('button', { name: '会话设置' })).toContainText('跟随本机默认', { timeout: 12_000 });
    await chat.getByRole('button', { name: '会话设置' }).tap();
    await expect(settings.getByRole('radio', { name: 'Stub Plain', exact: true })).toBeEnabled();
  } finally {
    for (const child of [agent, service]) {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
    }
    if (nodeId) {
      await e2eDatabase.harnessSession.deleteMany({ where: { nodeId } });
      await e2eDatabase.harnessDirectory.deleteMany({ where: { nodeId } });
    }
    await context.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('opens a project DSH history on a phone and continues its original session', async ({ browser, page, request, baseURL, extraHTTPHeaders }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'The test opens a phone viewport itself.');
  test.setTimeout(60_000);
  await resetE2eDatabase();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-dsh-browser-')));
  const context = await browser.newContext({ ...devices['iPhone 13'], baseURL, extraHTTPHeaders, locale: 'zh-CN',
    storageState: await page.context().storageState() });
  let agent: ChildProcess | undefined;
  let nodeId: string | undefined;
  try {
    const project = join(root, 'dsh-project');
    await mkdir(project);
    const threadId = 'session-dsh_mac_original';
    const home = join(root, 'dsh-home');
    const saveGate = join(root, 'save-gate');
    const catalogGate = join(root, 'catalog-gate');
    const catalogFile = join(root, 'model-rows.json');
    const option = (provider: string, id: string, label: string, efforts = ['low', 'high'], defaultEffort = 'high') => ({
      value: JSON.stringify([provider, id]), label, provider: provider === 'stub' ? 'Stub' : 'First Group', efforts, defaultEffort,
    });
    const firstGroup = Array.from({ length: 16 }, (_, index) => option('first', String(index), 'First Model ' + index));
    const stubGroup = Array.from({ length: 16 }, (_, index) => option('stub', String(index), 'Stub Model ' + index));
    const modelRows = [...firstGroup, option('first', 'shared', 'Shared Route'), option('stub', 'stub-model', 'Stub Model'),
      option('stub', 'shared', 'Shared Route'), ...stubGroup, option('stub', 'stub-lite', 'Stub Lite', ['low', 'high'], 'low')];
    const modelNames = modelRows.map(({ label, provider }) => label === 'Shared Route' ? label + ' (' + provider + ')' : label);
    await writeFile(catalogFile, JSON.stringify(modelRows));
    // A conversation the DSH desktop app wrote earlier, in its own on-disk layout.
    const nativeDirectory = writeSession(home, { cwd: project, id: threadId, title: 'Mac 上的原 DSH 对话', lastPromptAt: Date.now(), records: [
      { type: 'session', version: 4, id: threadId, createdAt: Date.now(), cwd: project, isSeeded: false, delegationDepth: 0 },
      { type: 'user/message', data: { content: [{ type: 'text', text: '原 DSH 历史消息' }], source: { kind: 'user' }, role: 'user', id: 'user-original' } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'assistant-original', role: 'assistant', content: [{ type: 'text', text: '原 DSH 历史回复' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ] });
    const otherThread = 'session-dsh_other';
    writeSession(home, { cwd: project, id: otherThread, title: '另一条 DSH 对话', lastPromptAt: Date.now() - 1, records: [
      { type: 'session', version: 4, id: otherThread, createdAt: Date.now(), cwd: project, isSeeded: false, delegationDepth: 0 },
    ] });
    const node = await data<{ node: { id: string }; token: string }>(await request.post('/api/nodes', { data: { name: 'DSH 测试 Mac' } }));
    nodeId = node.node.id;
    agent = spawn(process.execPath, ['--import', 'tsx', resolve('server/src/node-agent/index.ts'), '--server', process.env.E2E_API_URL!,
      '--roots', root, '--data', join(root, 'node')], { stdio: 'ignore', env: {
      ...harnessFixtureEnvironment(root), DOVUN_NODE_TOKEN: node.token,
      DOVUN_DSH_BIN: resolve('server/test/stub-dsh-acp.mjs'), DSH_HOME: home, HARNESS_TEST_DSH_STORE: join(root, 'dsh-store.json'),
      HARNESS_TEST_DSH_PROMPT_FAILURE: 'reject', HARNESS_TEST_DSH_SAVE_GATE: saveGate,
      HARNESS_TEST_DSH_CATALOG: catalogGate, HARNESS_TEST_DSH_MODEL_ROWS: catalogFile,
    } });
    const phone = await context.newPage();
    await phone.goto(listUrl);
    await phone.getByRole('button', { name: 'DSH', exact: true }).tap();
    const original = conversationRow(phone, 'Mac 上的原 DSH 对话');
    await expect(original).toBeVisible({ timeout: 18_000 });
    await original.tap();
    const chat = phone.getByRole('region', { name: '会话详情' });
    await expect(chat.locator('header [role=status]')).toHaveText('已连接', { timeout: 15_000 });
    const timeline = chat.getByRole('list', { name: '会话消息', exact: true });
    await expect(timeline.getByText('原 DSH 历史回复', { exact: true })).toBeVisible();
    const settingsButton = chat.getByRole('button', { name: '会话设置' });
    await settingsButton.tap();
    const settings = phone.getByRole('dialog', { name: '会话设置', exact: true });
    const modelList = settings.getByRole('radiogroup', { name: '模型', exact: true });
    const refreshSettings = settings.getByRole('button', { name: '刷新会话设置' });
    const currentModel = modelList.getByRole('radio', { name: 'Stub Model', exact: true });
    const lite = settings.getByRole('radio', { name: 'Stub Lite', exact: true });
    const saveSettings = settings.getByRole('button', { name: '保存设置' });
    const scrollTop = () => modelList.evaluate((group) => group.parentElement!.parentElement!.scrollTop);
    const expectModelInList = async (row: ReturnType<Page['getByRole']>) => {
      await expect.poll(() => row.evaluate((item) => {
        const scroller = item.closest('[role=radiogroup]')!.parentElement!.parentElement!;
        const list = scroller.getBoundingClientRect();
        const bounds = item.getBoundingClientRect();
        return bounds.top >= list.top - 1 && bounds.bottom <= list.bottom + 1;
      })).toBe(true);
    };
    await expect(settings.getByText('本机暂未返回可用模型。')).toBeVisible();
    await expect(modelList).toHaveCount(0);
    await expect(refreshSettings).toBeEnabled();
    await writeFile(catalogGate, 'ready');
    await refreshSettings.tap();
    await expect(lite).toBeEnabled();
    await expect(modelList.getByRole('radio')).toHaveText(modelNames);
    await expect(currentModel).toBeChecked();
    await expectModelInList(currentModel);
    expect(await scrollTop()).toBeGreaterThan(0);
    await expect(currentModel).not.toBeFocused();
    await modelList.evaluate((group) => { group.parentElement!.parentElement!.scrollTop = 0; });
    await refreshSettings.tap();
    await expect(lite).toBeEnabled();
    expect(await scrollTop()).toBe(0);
    await lite.tap();
    expect(readRecords(nativeDirectory).filter((row) => row.type === 'model/selection')).toHaveLength(0);
    await writeFile(saveGate, 'model');
    await saveSettings.tap();
    await expect(settings.getByText('DSH 未接受所选模型，请刷新会话设置后重试', { exact: true })).toBeVisible();
    await expect(lite).toBeChecked();
    await expect(settings.getByText('已保存会话设置', { exact: true })).toHaveCount(0);
    expect(readRecords(nativeDirectory).filter((row) => row.type === 'model/selection')).toHaveLength(0);
    await rm(saveGate);
    await saveSettings.tap();
    await expect(settings.getByText('已保存会话设置', { exact: true })).toBeVisible();
    expect(readRecords(nativeDirectory).filter((row) => row.type === 'model/selection').at(-1)).toMatchObject({ data: { model: 'stub-lite' } });
    expect(readRecords(nativeDirectory).filter((row) => row.type === 'user/message')).toHaveLength(1);
    await phone.reload();
    await expect(settingsButton).toContainText('Stub Lite');
    const originalUrl = phone.url();
    await phone.goto(listUrl + '&harness=dsh');
    await conversationRow(phone, '另一条 DSH 对话').tap();
    await expect(settingsButton).toContainText('Stub Model');
    await phone.goto(originalUrl);
    await expect(settingsButton).toContainText('Stub Lite');
    await settingsButton.tap();
    await expect(lite).toBeEnabled();
    await expect(modelList.getByRole('radio')).toHaveText(modelNames);
    await expect(lite).toBeChecked();
    await expectModelInList(lite);
    await expect(lite).not.toBeFocused();
    await phone.keyboard.press('Escape');
    await expect(settings).toBeHidden();
    // 用量入口复用 AI 助手的上下文环：名称是「查看上下文统计 · 当前值」，未报告用量时为「—」。
    const contextUsage = chat.getByRole('button', { name: /^查看上下文统计 · / });
    await expect(contextUsage).toHaveAccessibleName('查看上下文统计 · —');
    await expect(contextUsage).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(contextUsage.getByTestId('context-usage-ring')).toBeVisible();
    await contextUsage.tap();
    const usage = phone.getByRole('dialog', { name: '上下文', exact: true });
    await expect(usage.getByRole('status')).toHaveText('等待本机会话报告用量');
    await expect(usage.getByText('压缩上下文')).toHaveCount(0);
    await phone.keyboard.press('Escape');
    await expect(contextUsage).toBeFocused();
    const composer = chat.getByRole('textbox', { name: '输入消息' });
    await expect(composer).toHaveAttribute('placeholder', '发消息给 DSH');
    await composer.fill('fixture prompt failure');
    await chat.getByRole('button', { name: '发送', exact: true }).tap();
    await expect(chat.locator('[data-harness-outgoing]')).toContainText('操作已拒绝');
    await expect(chat.getByText('DSH 已受理', { exact: true })).toHaveCount(0);
    await chat.getByRole('button', { name: '恢复到输入框' }).tap();
    await expect(composer).toHaveValue('fixture prompt failure');
    await composer.fill('从手机接着聊');
    await chat.getByRole('button', { name: '发送', exact: true }).tap();
    const prompt = timeline.getByText('从手机接着聊', { exact: true });
    const answer = timeline.getByText('DSH stub 记得 从手机接着聊', { exact: true });
    await expect(answer).toBeVisible({ timeout: 12_000 });
    await expect(contextUsage).toHaveAccessibleName('查看上下文统计 · 占模型窗口约 0%');
    await expect(contextUsage.getByTestId('context-usage-ring')).toHaveAttribute('data-window', '1000000');
    await contextUsage.tap();
    await expect(usage.getByRole('status')).toHaveText('1,200 / 1,000,000 token');
    await phone.keyboard.press('Escape');
    await expect(contextUsage).toBeFocused();
    await expect(prompt).toHaveCount(1);
    const id = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId');
    expect((await data<{ threadId: string }>(await request.get(apiUrl + '/' + id))).threadId).toBe(threadId);
    await composer.fill('从手机接着聊');
    await chat.getByRole('button', { name: '发送', exact: true }).tap();
    await expect(answer).toHaveCount(2);
    await expect(prompt).toHaveCount(2);
    await expect(chat.locator('header [role=status]')).toHaveText('已连接');
    const nativeIds: string[] = readRecords(nativeDirectory)
      .filter((record: { type: string }) => record.type === 'user/message')
      .map((record) => String(record.data.id));
    expect(nativeIds).toEqual(['user-original', expect.stringMatching(/^user_/), expect.stringMatching(/^user_/)]);
    expect(new Set(nativeIds).size).toBe(3);
    expect(readRecords(nativeDirectory).filter((row) => row.type === 'request/header')).toEqual([
      expect.objectContaining({ data: { header: { provider: 'stub', model: 'stub-lite', reasoningEffort: 'high' } } }),
      expect.objectContaining({ data: { header: { provider: 'stub', model: 'stub-lite', reasoningEffort: 'high' } } }),
    ]);
    await composer.fill('fixture model failure native');
    await chat.getByRole('button', { name: '发送', exact: true }).tap();
    const reason = 'DSH 当前轮执行失败 · HTTP 503 · model_not_found · no available channel under group default · 模型服务出错 (SERVER)';
    await expect(timeline.getByText(reason, { exact: true })).toBeVisible();
    const live = await data<{ threadId: string; snapshot: HarnessSnapshot }>(await request.get(apiUrl + '/' + id + '?timeline=1'));
    expect(live.threadId).toBe(threadId);
    const historyPath = apiUrl + '/' + id + '/history';
    const [historyResponse] = await Promise.all([
      phone.waitForResponse((response) => new URL(response.url()).pathname === historyPath
        && response.request().method() === 'POST' && response.ok()),
      phone.reload(),
    ]);
    const history: HarnessHistoryPage = (await historyResponse.json()).data;
    await expect(chat).toHaveAttribute('data-session-id', id!);
    await expect(timeline.getByText('原 DSH 历史回复', { exact: true })).toBeVisible();
    await expect(prompt).toHaveCount(2);
    await expect(answer).toHaveCount(2);
    await expect(timeline.getByText(reason, { exact: true })).toBeVisible();
    expect(history.view.turns?.at(-1)).toMatchObject({ status: 'failed', error: reason });
    expect(JSON.stringify(history)).not.toMatch(/fixture-secret|fixture-stack/);
    await expect(timeline.getByText('fixture prompt failure', { exact: true })).toHaveCount(0);
    for (const turnId of nativeIds.slice(1)) {
      const liveRows = live.snapshot.view.messages.filter((item) => item.turnId === turnId);
      expect(liveRows).toMatchObject([{ id: turnId, role: 'user' }, { role: 'assistant', streaming: false }]);
      const storedRows = history.view.messages.filter((item) => item.turnId === turnId);
      expect(storedRows.map((item) => item.id)).toEqual(liveRows.map((item) => item.id));
      const rendered = timeline.locator(`[data-harness-turn="${turnId}"]`);
      await expect(rendered.getByText('从手机接着聊', { exact: true })).toHaveCount(1);
      await expect(rendered.getByText('DSH stub 记得 从手机接着聊', { exact: true })).toHaveCount(1);
    }
    await phone.goto(listUrl + '&harness=dsh');
    await phone.getByRole('button', { name: '新建会话', exact: true }).tap();
    const newSession = phone.getByRole('dialog', { name: '新建会话' });
    await newSession.getByRole('radio', { name: /dsh-project/ }).tap();
    await newSession.getByRole('button', { name: '开启 DSH 会话' }).tap();
    await expect(phone).toHaveURL(/sessionId=/);
    const newId = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId');
    expect(newId).not.toBe(id);
    const newThread = async () => (await data<{ threadId: string }>(await request.get(apiUrl + '/' + newId))).threadId;
    await expect.poll(newThread).toMatch(/^session-[0-9a-f-]{36}$/);
    expect(await newThread()).not.toBe(threadId);
    expect((await data<{ threadId: string }>(await request.get(apiUrl + '/' + id))).threadId).toBe(threadId);
  } finally {
    if (agent && agent.exitCode === null && agent.signalCode === null) {
      const exited = once(agent, 'exit');
      agent.kill('SIGTERM');
      await exited;
    }
    if (nodeId) {
      await e2eDatabase.harnessSession.deleteMany({ where: { nodeId } });
      await e2eDatabase.harnessDirectory.deleteMany({ where: { nodeId } });
    }
    await context.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('opens Kimi Code history, approves a native tool, and continues on a phone', async ({ browser, page, request, baseURL, extraHTTPHeaders }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'The test opens a phone viewport itself.');
  test.setTimeout(65_000);
  await resetE2eDatabase();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-kimi-browser-')));
  const context = await browser.newContext({ ...devices['iPhone 13'], baseURL, extraHTTPHeaders, locale: 'zh-CN',
    storageState: await page.context().storageState() });
  let agent: ChildProcess | undefined;
  let nodeId: string | undefined;
  try {
    const project = join(root, 'kimi-project');
    await mkdir(project);
    const threadId = 'session-kimi-original';
    const store = join(root, 'kimi-store.json');
    await writeFile(store, JSON.stringify({ sessions: { [threadId]: {
      id: threadId, cwd: project, title: 'Mac 上的原 Kimi 对话', updatedAt: new Date().toISOString(),
      model: 'kimi-code/k3.1-pro', thinking: 'high', mode: 'default', running: false,
      turns: [{ user: [{ type: 'text', text: '原 Kimi 历史消息' }], items: [{ type: 'answer', text: '原 Kimi 历史回复' }] }],
    } } }));
    const node = await data<{ node: { id: string }; token: string }>(await request.post('/api/nodes', { data: { name: 'Kimi 测试 Mac' } }));
    nodeId = node.node.id;
    agent = spawn(process.execPath, ['--import', 'tsx', resolve('server/src/node-agent/index.ts'), '--server', process.env.E2E_API_URL!,
      '--roots', root, '--data', join(root, 'node')], { stdio: 'ignore', env: {
      ...harnessFixtureEnvironment(root), DOVUN_NODE_TOKEN: node.token,
      DOVUN_KIMI_BIN: resolve('server/test/stub-kimi-acp.mjs'), KIMI_CODE_HOME: join(root, 'kimi-home'),
      HARNESS_TEST_KIMI_STORE: store, HARNESS_TEST_KIMI_ASK: '1',
    } });
    const phone = await context.newPage();
    await phone.goto(listUrl);
    await phone.getByRole('button', { name: 'Kimi Code', exact: true }).tap();
    const original = conversationRow(phone, 'Mac 上的原 Kimi 对话');
    await expect(original).toBeVisible({ timeout: 18_000 });
    await original.tap();
    const chat = phone.getByRole('region', { name: '会话详情' });
    await expect(chat.locator('header [role=status]')).toHaveText('已连接', { timeout: 15_000 });
    await expect(chat.getByText('原 Kimi 历史回复', { exact: true })).toBeVisible();
    // 用量入口复用 AI 助手的上下文环：名称是「查看上下文统计 · 当前值」，未报告用量时为「—」。
    const contextUsage = chat.getByRole('button', { name: /^查看上下文统计 · / });
    await expect(contextUsage).toHaveAccessibleName('查看上下文统计 · —');
    await expect(contextUsage).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(contextUsage.getByTestId('context-usage-ring')).toBeVisible();
    await contextUsage.tap();
    const usage = phone.getByRole('dialog', { name: '上下文', exact: true });
    await expect(usage.getByRole('status')).toHaveText('等待本机会话报告用量');
    await expect(usage.getByText('压缩上下文')).toHaveCount(0);
    await phone.keyboard.press('Escape');
    await expect(contextUsage).toBeFocused();
    const composer = chat.getByRole('textbox', { name: '输入消息' });
    await expect(composer).toHaveAttribute('placeholder', '发消息给 Kimi Code');
    await composer.fill('从手机接着聊');
    await chat.getByRole('button', { name: '发送', exact: true }).tap();
    const approval = chat.getByRole('region', { name: 'Kimi Code 请求执行命令' });
    await expect(approval).toBeVisible({ timeout: 12_000 });
    await expect(approval.getByRole('button', { name: '本会话内允许' })).toBeVisible();
    await approval.getByRole('button', { name: '允许一次', exact: true }).tap();
    await expect(chat.getByText('Kimi stub 记得 从手机接着聊', { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(contextUsage).toHaveAccessibleName('查看上下文统计 · 占模型窗口约 0%');
    await expect(contextUsage.getByTestId('context-usage-ring')).toHaveAttribute('data-window', '1048576');
    await contextUsage.tap();
    await expect(usage.getByRole('status')).toHaveText('1,200 / 1,048,576 token');
    await phone.keyboard.press('Escape');
    await expect(contextUsage).toBeFocused();
    await expect(chat.getByText('从手机接着聊', { exact: true })).toHaveCount(1);
    const id = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId');
    expect((await data<{ threadId: string }>(await request.get(apiUrl + '/' + id))).threadId).toBe(threadId);
    await chat.getByRole('button', { name: '会话设置' }).focus();
    await phone.keyboard.press('Enter');
    const settings = phone.getByRole('dialog', { name: '会话设置' });
    await settings.getByRole('radio', { name: 'K2.8 Preview', exact: true }).tap();
    await settings.getByRole('radio', { name: /^自动审批/ }).tap();
    await phone.keyboard.press('Escape');
    await chat.getByRole('button', { name: '会话设置' }).focus();
    await phone.keyboard.press('Enter');
    await expect(settings.getByRole('radio', { name: 'K2.8 Preview', exact: true })).toBeChecked();
    await expect(settings.getByRole('radio', { name: /^自动审批/ })).toBeChecked();
    await phone.keyboard.press('Escape');
    await phone.reload();
    await expect(chat.locator('header [role=status]')).toHaveText('已连接', { timeout: 15_000 });
    await expect(chat.getByText('Kimi stub 记得 从手机接着聊', { exact: true })).toHaveCount(1);
    await expect(chat.getByRole('button', { name: '会话设置' })).toContainText('K2.8 Preview');
    await phone.goto(listUrl + '&harness=kimi');
    await phone.getByRole('button', { name: '新建会话', exact: true }).tap();
    const newSession = phone.getByRole('dialog', { name: '新建会话' });
    await newSession.getByRole('radio', { name: /kimi-project/ }).tap();
    await newSession.getByRole('button', { name: '开启 Kimi Code 会话' }).tap();
    await expect(phone).toHaveURL(/sessionId=/);
    const newId = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId');
    expect(newId).not.toBe(id);
    await expect.poll(async () => (await data<{ threadId: string }>(await request.get(apiUrl + '/' + newId))).threadId).toMatch(/^session_/);
  } finally {
    if (agent && agent.exitCode === null && agent.signalCode === null) {
      const exited = once(agent, 'exit');
      agent.kill('SIGTERM');
      await exited;
    }
    if (nodeId) {
      await e2eDatabase.harnessSession.deleteMany({ where: { nodeId } });
      await e2eDatabase.harnessDirectory.deleteMany({ where: { nodeId } });
    }
    await context.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('desktop and phone open and control the same Harness session', async ({ browser, page, request, baseURL, extraHTTPHeaders }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'The test opens desktop and mobile viewports in the same browser project.');
  test.setTimeout(120_000);
  await resetE2eDatabase();
  const folder = await mkdtemp(join(tmpdir(), 'dovun-harness-browser-'));
  const phoneContext = await browser.newContext({
    ...devices['iPhone 13'], baseURL, extraHTTPHeaders, locale: 'zh-CN',
    storageState: await page.context().storageState(),
  });
  let agent: ChildProcess | undefined;
  let nodeId: string | undefined;
  try {
    const workspace = join(folder, 'workspace');
    const repo = join(workspace, 'repo');
    await mkdir(repo, { recursive: true });
    execFileSync('git', ['init', '--quiet', repo]);
    const root = await realpath(workspace);
    const sibling = join(await realpath(folder), '另一组项目,共享目录');
    const customPath = join(sibling, '手机自选项目');
    await mkdir(customPath, { recursive: true });
    const node = await data<{ node: { id: string }; token: string }>(await request.post('/api/nodes', { data: { name: '测试电脑' } }));
    nodeId = node.node.id;
    const project = await data<{ id: string }>(await request.post('/api/projects', { data: { name: '会话测试项目', defaultParallel: 1 } }));
    const registeredPath = await realpath(repo);
    const registered = await data<{ location: { id: string } }>(await request.post('/api/projects/' + project.id + '/locations', { data: { nodeId: node.node.id, path: registeredPath } }));
    const nodeDir = join(folder, 'desktop', 'node');
    await mkdir(nodeDir, { recursive: true });
    const configFile = join(nodeDir, 'config.json');
    async function shareFolders(roots: string[]) {
      await writeFile(configFile + '.tmp', JSON.stringify({ server: process.env.E2E_API_URL!, token: node.token, roots, maxConcurrent: 1 }), { mode: 0o600 });
      await rename(configFile + '.tmp', configFile);
    }
    await shareFolders([root]);
    agent = spawn(process.execPath, ['--import', 'tsx', resolve('server/src/node-agent/index.ts'), '--data', nodeDir], {
      stdio: 'ignore',
      env: {
        ...harnessFixtureEnvironment(folder), DOVUN_NODE_MANAGED: 'desktop',
        DOVUN_CODEX_BIN: resolve('server/test/stub-harness-codex.mjs'),
        HARNESS_TEST_CALLS: join(folder, 'calls'), HARNESS_TEST_HISTORY: join(folder, 'history.json'),
      },
    });
    const poll = async <T,>(check: () => Promise<T>, expected: T) => {
      await expect.poll(check, { timeout: 15_000 }).toEqual(expected);
    };
    await poll(async () => {
      const saved = await data<{ locations: Array<{ status: string }> }>(await request.get('/api/projects/' + project.id));
      return saved.locations[0].status;
    }, 'verified');

    const phone = await phoneContext.newPage();
    await phone.goto(listUrl);
    await phone.getByRole('button', { name: 'Codex', exact: true }).tap();
    await expect(phone.getByRole('heading', { name: 'Codex', exact: true })).toBeVisible();
    await phone.getByRole('button', { name: '新建会话' }).tap();
    const phoneDialog = phone.getByRole('dialog', { name: '新建会话' });
    const phoneProject = phoneDialog.getByRole('radio', { name: /会话测试项目.*测试电脑/ });
    await expect(phoneProject).toBeVisible();
    await expect(phoneDialog.locator('select, [role=combobox]')).toHaveCount(0);
    await expect(phoneDialog.getByRole('button', { name: '开启 Codex 会话' })).toBeDisabled();
    await phoneProject.tap();
    await expect(phoneProject).toBeChecked();
    await expect(phoneDialog.getByRole('button', { name: '开启 Codex 会话' })).toBeEnabled();
    await phone.screenshot({ path: testInfo.outputPath('phone-projects.png'), scale: 'css', animations: 'disabled' });
    await phoneDialog.getByRole('button', { name: '取消' }).tap();
    await expect(phoneDialog).toBeHidden();

    await phone.locator('.harness-list-header').getByRole('button', { name: /^更多/ }).tap();
    await phone.getByRole('menuitem', { name: '选择项目', exact: true }).tap();
    const projectPicker = phone.getByRole('dialog');
    await projectPicker.getByRole('button', { name: '测试电脑', exact: true }).tap();
    const pathInput = projectPicker.getByRole('textbox', { name: '电脑上的目录' });
    await expect(projectPicker.getByRole('button', { name: /^workspace/ })).toBeVisible({ timeout: 12_000 });
    await pathInput.fill(customPath);
    await projectPicker.getByRole('button', { name: '前往' }).tap();
    await expect(projectPicker.getByRole('alert')).toContainText('路径不在这台电脑允许的目录内', { timeout: 12_000 });
    await expect(projectPicker.getByRole('button', { name: '添加此目录' })).toBeDisabled();
    await shareFolders([root, sibling]);
    await projectPicker.getByRole('button', { name: '选择项目' }).tap();
    await projectPicker.getByRole('button', { name: '测试电脑', exact: true }).tap();
    await projectPicker.getByRole('button', { name: /^另一组项目,共享目录/ }).tap({ timeout: 12_000 });
    await projectPicker.getByRole('button', { name: '手机自选项目', exact: true }).tap();
    await expect(pathInput).toHaveValue(customPath);
    await phone.screenshot({ path: testInfo.outputPath('phone-folders.png'), scale: 'css', animations: 'disabled' });
    const trust = phone.getByRole('dialog', { name: '信任并添加项目？' });
    await projectPicker.getByRole('button', { name: '添加此目录' }).tap();
    await expect(trust).toContainText(customPath);
    expect(await e2eDatabase.harnessDirectory.count({ where: { nodeId, path: customPath } })).toBe(0);
    await trust.getByRole('button', { name: '取消' }).tap();
    await expect(trust).toBeHidden();
    await expect(pathInput).toHaveValue(customPath);
    await projectPicker.getByRole('button', { name: '添加此目录' }).tap();
    await trust.getByRole('button', { name: '信任并添加', exact: true }).tap();
    await expect(projectPicker).toBeHidden();
    await expect(phone.locator('.harness-list-header').getByRole('button', { name: /^更多/ })).toHaveAccessibleName(/手机自选项目/);
    await phone.reload();
    await expect(phone.getByText('「手机自选项目」还没有 Codex 会话。')).toBeVisible();
    const savedId = new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('project');
    for (const [path, expected] of [[customPath, savedId], [registeredPath, registered.location.id]]) {
      const chosen = await data<{ id: string }>(await request.post(apiUrl + '/directories/select', { data: { nodeId, path } }));
      expect(chosen.id).toBe(expected);
    }

    await page.goto(listUrl);
    const harness = page.getByRole('combobox', { name: 'Harness', exact: true });
    await expect(harness.locator('option')).toHaveCount(1);
    await expect(harness).toHaveValue('codex');
    await page.getByRole('button', { name: '新建会话' }).click();
    const dialog = page.getByRole('dialog', { name: '新建会话' });
    const location = dialog.getByRole('radiogroup', { name: '本机项目' }).getByRole('radio', { name: /手机自选项目.*测试电脑/ });
    await location.focus();
    await location.press('Space');
    await expect(location).toBeChecked();
    await dialog.getByRole('button', { name: '开启 Codex 会话' }).click();
    await expect(page).toHaveURL(/sessionId=/);
    const sessionHash = new URL(page.url()).hash;
    const sessionId = new URLSearchParams(sessionHash.split('?')[1]).get('sessionId');
    expect(sessionId).toBeTruthy();
    const detail = async () => data<{ threadId: string | null; snapshot: HarnessSnapshot | null }>(await request.get(apiUrl + '/' + sessionId));
    await poll(async () => (await detail()).threadId, 'fixture-thread');
    expect((await readFile(join(folder, 'calls'), 'utf8')).split('\n')).toContain('cwd ' + customPath);
    const desktopChat = page.getByRole('region', { name: '会话详情' });
    await expect(desktopChat).toBeVisible();
    await expect(page.getByTestId('harness-workspace')).toHaveAttribute('data-layout', 'split');
    await expect(page.locator('.harness-list-pane')).toBeVisible();
    await expect(page.locator('.harness-session-row-open[aria-current=page]')).toHaveCount(1);
    await desktopChat.getByRole('textbox', { name: '输入消息' }).fill('电脑发出的第一条消息');
    await desktopChat.getByRole('button', { name: '发送', exact: true }).click();
    await poll(async () => (await detail()).snapshot?.view.turn?.status, 'inProgress');
    await expect(desktopChat.getByText('streamed', { exact: true })).toBeVisible();

    await phone.reload();
    const sessionRow = `.harness-session-row[data-session-id="${sessionId}"]`;
    const openSession = { name: /^电脑发出的第一条消息.*测试电脑/ };
    const phoneRow = phone.locator(sessionRow);
    const phoneOpenSession = phoneRow.getByRole('button', openSession);
    const desktopOpenSession = page.locator(sessionRow).getByRole('button', openSession);
    await expect(phoneRow.getByRole('button', { name: '会话操作：电脑发出的第一条消息', exact: true })).toHaveAttribute('aria-haspopup', 'menu');
    await phoneOpenSession.click();
    const phoneChat = phone.getByRole('region', { name: '会话详情' });
    await expect(phone).toHaveURL(/sessionId=/);
    const phoneHash = new URL(phone.url()).hash;
    expect(new URLSearchParams(phoneHash.split('?')[1]).get('sessionId')).toBe(sessionId);
    await phone.goBack();
    await expect(phone.getByRole('heading', { name: 'Codex', exact: true })).toBeVisible();
    await phone.goForward();
    await expect(phone).toHaveURL(/sessionId=/);
    await expect(phone.getByRole('heading', { name: 'Codex', exact: true })).toBeHidden();
    await expect(phone.locator('.mobile-global-assistant')).toHaveCount(0);
    await expect(phoneChat.getByText('streamed', { exact: true })).toBeVisible();
    const input = phoneChat.getByRole('textbox', { name: '输入消息' });
    // 运行中默认排到下一轮：输入框为空时同一个位置是「打断当前轮」，有内容时变成「排到下一轮」。
    await expect(phoneChat.getByRole('button', { name: '打断当前轮' })).toBeEnabled();
    await expect(phoneChat.getByRole('button', { name: '追加到当前轮' })).toHaveCount(0);
    const queuedText = 'queued for the next turn';
    await input.fill(queuedText);
    await expect(phoneChat.getByRole('button', { name: '打断当前轮' })).toHaveCount(0);
    await phoneChat.getByRole('button', { name: '排到下一轮' }).click();
    await expect(desktopChat.getByText(queuedText, { exact: true })).toBeVisible();
    await expect(input).toHaveValue('');
    await phone.reload();
    await expect(phoneChat.getByText(queuedText, { exact: true })).toBeVisible();
    // 移除排队项，避免打断后它自动成为下一轮。
    await phoneChat.getByRole('button', { name: '操作', exact: true }).click();
    await phone.getByRole('menuitem', { name: '移除' }).click();
    await expect(phoneChat.getByText(queuedText, { exact: true })).toHaveCount(0);
    await expect(desktopChat.getByText(queuedText, { exact: true })).toHaveCount(0);
    await phoneChat.getByRole('button', { name: '打断当前轮' }).click();
    await poll(async () => (await detail()).snapshot?.view.turn?.status, 'interrupted');

    await input.fill('permission');
    await phoneChat.getByRole('button', { name: '发送', exact: true }).click();
    await poll(async () => (await detail()).snapshot?.view.approvals.length, 1);
    const approval = phoneChat.getByRole('region', { name: 'Codex 请求执行命令' });
    await expect(approval.getByText('printf fixture', { exact: true })).toBeVisible();
    await approval.getByRole('button', { name: '允许一次' }).click();
    await poll(async () => (await detail()).snapshot?.view.approvals.length, 0);
    await expect(desktopChat.getByRole('region', { name: 'Codex 请求执行命令' })).toHaveCount(0);
    await expect(desktopOpenSession).not.toContainText('待确认');

    await input.fill('刷新后保留的草稿');
    const stream = /\/api\/v1\/harness-sessions\/[^/]+\/events(?:\?|$)/;
    await phone.route(stream, (route) => route.abort());
    await phone.reload();
    await expect(input).toHaveValue('刷新后保留的草稿');
    await expect(phoneChat.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
    await phone.unroute(stream);
    await phone.reload();
    await expect(input).toHaveValue('刷新后保留的草稿');
    await expect(phoneChat.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    expect((await detail()).threadId).toBe('fixture-thread');
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await phone.evaluate(() => innerWidth));
    await phone.screenshot({ path: testInfo.outputPath('phone-chat.png'), scale: 'css', animations: 'disabled' });
    await phoneChat.getByRole('button', { name: '返回会话列表', exact: true }).click();
    await expect(phoneOpenSession).toBeVisible();
    await expect(desktopChat.getByText('Codex 已受理', { exact: true })).toBeVisible();
    await phone.screenshot({ path: testInfo.outputPath('phone-list.png'), scale: 'css', animations: 'disabled' });
    await page.screenshot({ path: testInfo.outputPath('desktop.png'), scale: 'css', animations: 'disabled' });
    // 宽窗保持并排，缩窄后返回键出现在同一层标题栏中。
    const desktopSize = page.viewportSize()!;
    expect(desktopSize.width).toBeGreaterThanOrEqual(1024);
    await page.setViewportSize({ width: 720, height: desktopSize.height });
    await expect(page.getByTestId('harness-workspace')).toHaveAttribute('data-layout', 'single');
    const desktopHeader = desktopChat.locator('header.assistant-header');
    await expect(desktopHeader).toHaveCount(1);
    const desktopBack = desktopHeader.getByRole('button', { name: '返回会话列表', exact: true });
    await expect(desktopBack).toBeVisible();
    const headerBox = (await desktopHeader.boundingBox())!;
    const backBox = (await desktopBack.boundingBox())!;
    const titleBox = (await desktopHeader.getByRole('button', { name: '当前 Harness 的会话', exact: true }).boundingBox())!;
    expect(backBox.width).toBeGreaterThanOrEqual(44);
    expect(backBox.height).toBeGreaterThanOrEqual(44);
    expect(backBox.x - headerBox.x).toBeLessThanOrEqual(32);
    expect(backBox.y).toBeGreaterThanOrEqual(headerBox.y);
    expect(backBox.y + backBox.height).toBeLessThanOrEqual(headerBox.y + headerBox.height);
    expect(backBox.x + backBox.width).toBeLessThanOrEqual(titleBox.x);
    await desktopBack.click();
    await expect(page).not.toHaveURL(/sessionId=/);
    await expect(desktopChat).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Codex', exact: true })).toBeVisible();
    await page.setViewportSize(desktopSize);
    await desktopOpenSession.click();
    await expect(desktopChat).toBeVisible();
    expect(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('sessionId')).toBe(sessionId);
    await expect(desktopChat.locator('header.assistant-header')).toHaveCount(1);
    await phone.getByRole('button', { name: '新建会话' }).tap();
    await expect(phoneDialog.getByRole('button', { name: '开启 Codex 会话' })).toBeEnabled();
    await phoneDialog.getByRole('button', { name: '取消' }).tap();
    await phoneOpenSession.tap();
    await expect(phoneChat).toBeVisible();
    expect(new URL(phone.url()).hash).toBe(phoneHash);
    await phoneChat.getByRole('button', { name: '会话操作', exact: true }).tap();
    await phone.getByRole('menuitem', { name: '选择项目，当前为 手机自选项目', exact: true }).tap();
    await projectPicker.getByRole('button', { name: /^会话测试项目.*测试电脑/ }).tap();
    await expect(phoneChat).toBeHidden();
    await expect(phone.getByText('「会话测试项目」还没有 Codex 会话。')).toBeVisible();
    await phone.locator('.harness-list-header').getByRole('button', { name: /^更多/ }).tap();
    await phone.getByRole('menuitem', { name: '选择项目', exact: true }).tap();
    await projectPicker.getByRole('button', { name: /^手机自选项目.*测试电脑/ }).tap();
    await phoneOpenSession.tap();
    await expect(input).toHaveValue('刷新后保留的草稿');
    expect(new URL(phone.url()).hash).toBe(phoneHash);
    const listed = await data<{ sessions: Array<{ id: string; nodeId: string }> }>(await request.get(apiUrl));
    expect(listed.sessions.filter((session) => session.nodeId === nodeId).map((session) => session.id)).toEqual([sessionId]);

    await input.fill('画一张 SVG 测试图');
    await phoneChat.getByRole('button', { name: '发送', exact: true }).tap();
    const diagram = phoneChat.locator('[data-harness-turn]').filter({ hasText: '画一张 SVG 测试图' });
    const activity = diagram.locator('[data-harness-process]');
    const output = diagram.getByLabel('命令输出');
    const command = diagram.locator('[data-harness-tool]').first();
    await expect(output).toHaveText('正在画框');
    await expect(command.locator('[data-tool-status]')).toHaveText('执行中');
    await writeFile(join(folder, 'diagram-next'), '');
    await expect(output).toContainText('连线已写入');
    await expect(command.locator('[data-tool-status]')).toHaveText('执行中');
    expect(await command.locator('summary').evaluate((element) =>
      element.getBoundingClientRect().right <= element.closest('[data-chat-scroll]')!.getBoundingClientRect().right)).toBe(true);
    await expect(diagram.locator('.harness-turn-byline')).toHaveCount(1);
    await phone.screenshot({ path: testInfo.outputPath('phone-command-stream.png'), scale: 'css' });
    await writeFile(join(folder, 'diagram-finish'), '');
    await expect(diagram.getByText('画好了。', { exact: false })).toBeVisible();
    await expect(diagram).not.toContainText('visualize');
    await writeFile(join(folder, 'diagram-reply'), '');
    await expect(activity).not.toHaveAttribute('open', '');
    const inline = diagram.locator('[data-svg-block]').first();
    await expect(inline.locator('img')).toBeVisible();
    await expect.poll(() => inline.locator('img').evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
    await expect(diagram).not.toContainText('architecture.html');
    await expect(inline.getByRole('alert')).toHaveCount(0);
    const artifact = diagram.locator('[data-harness-artifact]');
    await expect(artifact).toContainText('architecture.svg');
    await artifact.locator('summary').tap();
    await expect(artifact.locator('[data-svg-block] img')).toBeVisible();
    await phone.screenshot({ path: testInfo.outputPath('phone-svg-artifact.png'), scale: 'css' });
    await phone.reload();
    // 已完成的轮次不再显示「Codex · 本轮完成」状态行；运行中（上面）仍显示。
    await expect(diagram.locator('.harness-turn-byline')).toHaveCount(0);
    await expect(inline.locator('img')).toBeVisible();
    await expect(diagram).not.toContainText('visualize');
    await expect(artifact).toHaveCount(1);
    await activity.locator(':scope > summary').tap();
    await command.locator('summary').tap();
    await expect(output).toContainText('连线已写入');
    await expect(command.getByText('退出码 0')).toBeVisible();
    await expect(diagram.locator('[data-harness-tool]')).toHaveCount(2);
    const legacy = await data<{ snapshot: { view: { messages: Array<{ text: string }> } } }>(await request.get(`${apiUrl}/${sessionId}`));
    expect(legacy.snapshot.view.messages.some((message) => message.text.includes('画好了。'))).toBe(true);
    expect(legacy.snapshot.view).not.toHaveProperty('tools');
    expect(legacy.snapshot.view).not.toHaveProperty('artifacts');
    expect((await detail()).threadId).toBe('fixture-thread');

    await shareFolders([root]);
    const restricted = await request.post(apiUrl + '/directories/browse', { data: { nodeId, path: customPath } });
    expect(restricted.status()).toBe(409);
    expect((await restricted.json()).error).toContain('路径不在这台电脑允许的目录内');
    await input.fill('停止共享后的新消息');
    await phoneChat.getByRole('button', { name: '发送', exact: true }).tap();
    await expect(phoneChat.getByText(/操作已拒绝.*路径不在这台电脑允许的目录内/)).toBeVisible({ timeout: 12_000 });
  } finally {
    if (agent && agent.exitCode === null && agent.signalCode === null) {
      const exited = once(agent, 'exit');
      agent.kill('SIGTERM');
      await exited;
    }
    if (nodeId) {
      await e2eDatabase.harnessSession.deleteMany({ where: { nodeId } });
      await e2eDatabase.harnessDirectory.deleteMany({ where: { nodeId } });
    }
    await rm(folder, { recursive: true, force: true });
    await phoneContext.close();
  }
});

test('opens saved Codex history and keeps multiple chats in the same project independent', async ({ browser, page, request, baseURL, extraHTTPHeaders }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'The test opens a phone viewport itself.');
  test.setTimeout(150_000);
  await resetE2eDatabase();
  const folder = await mkdtemp(join(tmpdir(), 'dovun-codex-library-'));
  const phoneContext = await browser.newContext({ ...devices['iPhone 13'], baseURL, extraHTTPHeaders, locale: 'zh-CN',
    storageState: await page.context().storageState() });
  let agent: ChildProcess | undefined;
  let nodeId: string | undefined;
  try {
    const root = await realpath(folder);
    const repo = join(root, 'repo'), sibling = join(root, 'other-project'), library = join(root, 'codex-history');
    await Promise.all([mkdir(repo), mkdir(sibling), mkdir(library)]);
    execFileSync('git', ['init', '--quiet', repo]);
    const nativeId = 'codex-desktop-history';
    const turnCount = 36;
    const turns = Array.from({ length: turnCount }, (_, index) => ({
      id: `turn-${index + 1}`, status: 'completed', items: [
        { type: 'userMessage', id: `native-question-${index}`, content: [{ type: 'text', text: `历史问题 ${index + 1}` }] },
        { type: 'agentMessage', id: `native-answer-${index}`, phase: 'final_answer', text: `历史回答 ${index + 1}` },
      ],
    }));
    const updatedAt = Math.floor(Date.now() / 1000);
    await writeFile(join(library, `${nativeId}.json`), JSON.stringify({
      thread: { id: nativeId, cwd: repo, name: 'Mac 上的原 Codex 对话', updatedAt, modelProvider: 'original-codex' }, turns,
    }));
    await writeFile(join(library, 'other-thread.json'), JSON.stringify({
      thread: { id: 'other-thread', cwd: sibling, name: '另一个项目的私有对话', updatedAt }, turns,
    }));
    const node = await data<{ node: { id: string }; token: string }>(await request.post('/api/nodes', { data: { name: '历史测试 Mac' } }));
    nodeId = node.node.id;
    const startAgent = () => spawn(process.execPath, ['--import', 'tsx', resolve('server/src/node-agent/index.ts'), '--server', process.env.E2E_API_URL!,
      '--roots', root, '--data', join(root, 'node')], { stdio: 'ignore', env: {
      ...harnessFixtureEnvironment(root), CODEX_HOME: join(root, 'codex-home'), DOVUN_NODE_TOKEN: node.token, DOVUN_CODEX_BIN: resolve('server/test/stub-harness-codex.mjs'),
      DOVUN_CLAUDE_BIN: resolve('server/test/stub-harness-claude.mjs'), CLAUDE_CONFIG_DIR: join(root, 'claude-home'),
      HARNESS_TEST_LIBRARY: library, HARNESS_TEST_CALLS: join(root, 'calls'), HARNESS_TEST_HISTORY: join(root, 'unused.json'),
      HARNESS_TEST_TURNS: join(root, 'turns'),
    } });
    agent = startAgent();
    await expect.poll(async () => (await data<{ nodes: Array<{ id: string; harnessLibrary?: boolean }> }>(await request.get(apiUrl)))
      .nodes.find((entry) => entry.id === node.node.id)?.harnessLibrary, { timeout: 15_000 }).toBe(true);
    const location = await data<{ id: string }>(await request.post(apiUrl + '/directories/select', { data: { nodeId: node.node.id, path: repo } }));
    const projectUrl = `${listUrl}&project=${location.id}`;
    const phone = await phoneContext.newPage();
    await phone.goto(listUrl);
    await phone.getByRole('button', { name: 'Codex', exact: true }).tap();
    await expect(phone.getByRole('heading', { name: /^repo/ })).toBeVisible({ timeout: 12_000 });
    const original = conversationRow(phone, 'Mac 上的原 Codex 对话');
    await expect(original).toBeVisible();
    await phone.goto(projectUrl);
    await expect(original).toBeVisible({ timeout: 12_000 });
    await expect(phone.getByText('另一个项目的私有对话')).toHaveCount(0);
    expect((await request.post(apiUrl + '/native/open', { data: { nodeId: node.node.id, locationId: location.id, threadId: 'other-thread' } })).status()).toBe(409);
    const nativeSelection = { nodeId, locationId: location.id, threadId: nativeId };
    const [, simultaneous] = await Promise.all([
      original.tap(),
      request.post(apiUrl + '/native/open', { data: nativeSelection }).then(data<{ sessionId: string }>),
    ]);
    const chat = phone.getByRole('region', { name: '会话详情' });
    const ready = () => expect(chat.locator('header [role=status]')).toHaveText('已连接', { timeout: 15_000 });
    const back = () => chat.getByRole('button', { name: '返回会话列表' }).tap();
    const sessionId = () => new URLSearchParams(new URL(phone.url()).hash.split('?')[1]).get('sessionId')!;
    const details = (id: string) => request.get(`${apiUrl}/${id}?timeline=1`).then((response) => data<{ threadId: string }>(response));
    const fullDetail = async (id: string) => (await data<{ snapshot: HarnessSnapshot }>(
      await request.get(`${apiUrl}/${id}?timeline=1&settings=1&permissions=1&advancedPermissions=1`))).snapshot;
    const toggleSettings = () => chat.getByRole('button', { name: '会话设置' }).tap();
    const panel = phone.getByRole('dialog', { name: '会话设置' });
    const option = (name: string) => panel.getByRole('radio', { name, exact: true });
    const select = async (name: string) => {
      const item = panel.getByRole('radio', { name: new RegExp('^' + name) });
      await item.tap();
      await expect(item).toBeChecked({ timeout: 12_000 });
    };
    const closeSettings = () => panel.getByRole('button', { name: 'Close' }).tap();
    const requestFullAccess = async (name: string) => {
      const option = panel.getByRole('radio', { name: /^完全访问/ });
      await option.tap();
      return phone.getByRole('dialog', { name: `要对这条 ${name} 会话启用完全访问吗？` });
    };
    const appliedTurns = async () => (await readFile(join(root, 'turns'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const send = async (text: string) => {
      await chat.getByRole('textbox', { name: '输入消息' }).fill(text);
      await chat.getByRole('button', { name: '发送', exact: true }).tap();
    };
    await ready();
    const originalSessionId = sessionId();
    expect(originalSessionId).toBe(simultaneous.sessionId);
    expect((await details(originalSessionId)).threadId).toBe(nativeId);
    await expect(chat.getByText('历史回答 36', { exact: true })).toBeVisible();
    await expect(chat.getByText('历史回答 1', { exact: true })).toHaveCount(0);
    const scroller = chat.locator('[data-chat-scroll]');
    await expect(chat.getByRole('button', { name: '加载更早的消息' })).toBeAttached({ timeout: 12_000 });
    await scroller.evaluate((element) => { element.scrollTop = 0; });
    await expect(chat.getByText('历史回答 13', { exact: true })).toBeAttached({ timeout: 12_000 });
    await scroller.evaluate((element) => { element.scrollTop = 0; });
    await expect(chat.getByText('历史回答 1', { exact: true })).toBeAttached({ timeout: 12_000 });
    await expect(chat.locator('[data-harness-turn]')).toHaveCount(turnCount);
    const beforeSettings = await fullDetail(originalSessionId);
    const legacyView = await data<{ snapshot: HarnessSnapshot }>(await request.get(`${apiUrl}/${originalSessionId}?timeline=1`));
    expect(legacyView.snapshot.view.settings).toBeUndefined();
    await phone.addInitScript(({ id, snapshot }) => {
      const key = `dovun-harness-timeline:${id}`;
      if (sessionStorage.getItem(key)) return;
      sessionStorage.setItem(key, 'legacy-cache-seeded');
      localStorage.setItem(key, JSON.stringify(snapshot));
    }, { id: originalSessionId, snapshot: legacyView.snapshot });
    await phone.reload();
    await ready();
    await toggleSettings();
    await expect(option('常规模型')).toBeChecked();
    await select('精细模型');
    await expect(option('低')).toBeChecked();
    await select('高');
    await select('非受信命令先询问');
    await select('计划模式');
    await expect(panel.getByRole('radio', { name: /^从不询问/ })).toBeChecked();
    await expect(panel.getByRole('radio', { name: /^按需询问/ })).toBeDisabled();
    await closeSettings();
    const stale = await request.post(`${apiUrl}/${originalSessionId}/commands`, { data: {
      operation: 'configure', commandId: crypto.randomUUID(), expectedEpoch: beforeSettings.epoch,
      expectedSettingsRevision: beforeSettings.view.settings!.revision, changes: { model: 'fixture-default' },
    } });
    expect(stale.status()).toBe(409);
    await send('完成测试：从手机继续旧会话');
    await expect(chat.getByText('完成测试：从手机继续旧会话 已回复', { exact: true })).toBeVisible({ timeout: 12_000 });
    expect((await details(originalSessionId)).threadId).toBe(nativeId);
    expect((await appliedTurns()).at(-1)).toMatchObject({
      threadId: nativeId, provider: 'original-codex', model: 'fixture-precise', effort: 'high',
      collaborationMode: { mode: 'plan', settings: { model: 'fixture-precise', reasoning_effort: 'high' } },
      approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' },
    });
    const calls = await readFile(join(root, 'calls'), 'utf8');
    expect(calls).toContain(`resume ${nativeId}`);
    expect(calls).not.toContain('thread/start');
    const openedAgain = await data<{ sessionId: string }>(await request.post(apiUrl + '/native/open', { data: nativeSelection }));
    expect(openedAgain.sessionId).toBe(originalSessionId);
    await back();
    await expect(original).toHaveCount(1);

    async function newChat() {
      await phone.getByRole('button', { name: '新建会话' }).tap();
      await phone.getByRole('dialog', { name: '新建会话' }).getByRole('button', { name: '开启 Codex 会话' }).tap();
      await ready();
      return sessionId();
    }
    const first = await newChat();
    await send('第一条新对话仍在运行');
    await expect(chat.getByText('streamed', { exact: true })).toBeVisible({ timeout: 12_000 });
    await toggleSettings();
    await select('精细模型');
    await select('只读');
    await closeSettings();
    expect((await appliedTurns()).at(-1)).toMatchObject({ model: 'fixture-default', sandboxPolicy: { type: 'workspaceWrite' } });
    await back();
    const second = await newChat();
    await toggleSettings();
    await expect(option('常规模型')).toBeChecked();
    await expect(option('中')).toBeChecked();
    await expect(panel.getByRole('radio', { name: /^按需询问/ })).toBeChecked();
    const cancel = await requestFullAccess('Codex');
    await cancel.getByRole('button', { name: '取消', exact: true }).tap();
    expect((await fullDetail(second)).view.settings?.permission).toBe('workspace');
    const confirm = await requestFullAccess('Codex');
    await confirm.getByRole('button', { name: '启用完全访问', exact: true }).tap();
    await expect(panel.getByRole('radio', { name: /^完全访问/ })).toBeChecked({ timeout: 12_000 });
    const legacyFullAccess = await data<{ snapshot: HarnessSnapshot }>(await request.get(`${apiUrl}/${second}?timeline=1&settings=1&permissions=1`));
    expect(legacyFullAccess.snapshot.view.settings).toBeUndefined();
    expect((await request.post(`${apiUrl}/${second}/commands`, { data: {
      operation: 'send', text: '旧页面不能发起完全访问轮次', commandId: crypto.randomUUID(), expectedEpoch: legacyFullAccess.snapshot.epoch,
    } })).status()).toBe(409);
    await closeSettings();
    await send('完成测试：第二条独立对话');
    await expect(chat.getByText('完成测试：第二条独立对话 已回复', { exact: true })).toBeVisible({ timeout: 12_000 });
    expect((await appliedTurns()).at(-1)).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
    await expect(chat.getByText('第一条新对话仍在运行', { exact: true })).toHaveCount(0);
    expect(new Set([nativeId, (await details(first)).threadId, (await details(second)).threadId]).size).toBe(3);
    await back();
    await conversationRow(phone, '第一条新对话仍在运行').tap();
    expect(sessionId()).toBe(first);
    await expect(chat.getByText('streamed', { exact: true })).toBeVisible();
    await expect(chat.getByText('完成测试：第二条独立对话 已回复', { exact: true })).toHaveCount(0);
    await chat.getByRole('button', { name: '打断当前轮', exact: true }).tap();
    await send('完成测试：使用第一条会话的新设置');
    await expect(chat.getByText('完成测试：使用第一条会话的新设置 已回复', { exact: true })).toBeVisible({ timeout: 12_000 });
    expect((await appliedTurns()).at(-1)).toMatchObject({
      threadId: (await details(first)).threadId, model: 'fixture-precise', effort: 'low',
      collaborationMode: { mode: 'default' }, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' },
    });

    const originalEpoch = (await fullDetail(originalSessionId)).epoch;
    const exited = once(agent, 'exit');
    agent.kill('SIGTERM');
    await exited;
    agent = startAgent();
    await phone.goto(`${projectUrl}&sessionId=${originalSessionId}`);
    await expect.poll(async () => (await fullDetail(originalSessionId)).epoch, { timeout: 15_000 }).toBeGreaterThan(originalEpoch);
    await ready();
    await toggleSettings();
    await expect(option('精细模型')).toBeChecked();
    await expect(option('高')).toBeChecked();
    await expect(panel.getByRole('radio', { name: /^计划模式/ })).toBeChecked();
    expect((await fullDetail(originalSessionId)).view.settings?.approvalPolicy).toBe('untrusted');
    await closeSettings();
    await back();
    await phone.getByRole('button', { name: '选择 Harness', exact: true }).tap();
    await phone.getByRole('button', { name: 'Claude Code', exact: true }).tap();
    await phone.getByRole('button', { name: '新建会话' }).tap();
    const startClaude = phone.getByRole('dialog', { name: '新建会话' });
    await startClaude.getByRole('radio', { name: /repo/ }).tap();
    await startClaude.getByRole('button', { name: '开启 Claude Code 会话' }).tap();
    await ready();
    const claude = sessionId();
    await toggleSettings();
    await expect(panel.getByRole('radio', { name: /^手动审批/ })).toBeChecked();
    await select('自动接受编辑');
    await closeSettings();
    await send('同一个项目的 Claude 对话');
    const claudeApproval = chat.getByRole('region', { name: 'Claude Code 请求执行命令' });
    await expect(claudeApproval.getByRole('heading', { name: 'Claude Code 请求执行命令' })).toBeVisible({ timeout: 12_000 });
    await expect(claudeApproval.getByText('printf claude-fixture', { exact: true })).toBeVisible();
    await claudeApproval.getByRole('button', { name: '允许一次', exact: true }).tap();
    await expect(claudeApproval).toBeHidden({ timeout: 12_000 });
    await expect(chat.getByText('同一个项目的 Claude 对话 · Claude 已回复', { exact: true })).toBeVisible({ timeout: 12_000 });
    const claudeThread = (await details(claude)).threadId;
    expect(claudeThread).not.toBe(nativeId);
    await toggleSettings();
    await select('不询问');
    await closeSettings();
    await send('使用 Claude Code 的不询问模式');
    await expect(chat.getByText('使用 Claude Code 的不询问模式 · Claude 已回复', { exact: true })).toBeVisible({ timeout: 12_000 });
    await toggleSettings();
    await select('Fixture Claude Legacy');
    await expect(panel.getByRole('radio', { name: /^自动审批/ })).toHaveCount(0);
    await option('Fixture Claude').tap();
    await expect(option('Fixture Claude')).toBeChecked({ timeout: 12_000 });
    await select('自动审批');
    await closeSettings();
    await send('使用 Claude Code 的自动审批');
    await expect(chat.getByText('使用 Claude Code 的自动审批 · Claude 已回复', { exact: true })).toBeVisible({ timeout: 12_000 });
    const expectedModes = [
      { permissionMode: 'acceptEdits', canBypass: false },
      { permissionMode: 'dontAsk', canBypass: false },
      { permissionMode: 'auto', canBypass: false },
    ];
    if (process.getuid?.() !== 0) {
      await toggleSettings();
      await (await requestFullAccess('Claude Code')).getByRole('button', { name: '启用完全访问', exact: true }).tap();
      await expect(panel.getByRole('radio', { name: /^完全访问/ })).toBeChecked({ timeout: 12_000 });
      await closeSettings();
      await send('在原 Claude Code 会话使用完全访问');
      await expect(chat.getByText('在原 Claude Code 会话使用完全访问 · Claude 已回复', { exact: true })).toBeVisible({ timeout: 12_000 });
      await toggleSettings();
      await select('手动审批');
      await closeSettings();
      await send('在原 Claude Code 会话恢复手动审批');
      await expect(chat.getByText('在原 Claude Code 会话恢复手动审批 · Claude 已回复', { exact: true })).toBeVisible({ timeout: 12_000 });
      expectedModes.push({ permissionMode: 'bypassPermissions', canBypass: true }, { permissionMode: 'default', canBypass: false });
    }
    expect((await details(claude)).threadId).toBe(claudeThread);
    const claudeHistory = await readFile(join(root, 'claude-home', 'projects', repo.replace(/[^a-zA-Z0-9-]/g, '-'), claudeThread + '.jsonl'), 'utf8');
    expect(claudeHistory.trim().split('\n').map((line) => JSON.parse(line)).filter((frame) => frame.type === 'user')
      .map(({ permissionMode, canBypass }) => ({ permissionMode, canBypass }))).toEqual(expectedModes);
    await back();
    await expect(original).toHaveCount(0);
  } finally {
    if (agent && agent.exitCode === null && agent.signalCode === null) {
      const exited = once(agent, 'exit');
      agent.kill('SIGTERM');
      await exited;
    }
    if (nodeId) {
      await e2eDatabase.harnessSession.deleteMany({ where: { nodeId } });
      await e2eDatabase.harnessDirectory.deleteMany({ where: { nodeId } });
    }
    await phoneContext.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('compresses a long phone screenshot with readable text and restores image drafts', async ({ browser, page, request, baseURL, extraHTTPHeaders }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'The test opens a phone viewport itself.');
  test.setTimeout(95_000);
  await resetE2eDatabase();
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'dovun-harness-images-')));
  execFileSync('git', ['init', '--quiet', folder]);
  const phoneContext = await browser.newContext({ ...devices['iPhone 13'], baseURL, extraHTTPHeaders, locale: 'zh-CN',
    storageState: await page.context().storageState() });
  let agent: ChildProcess | undefined;
  let nodeId: string | undefined;
  try {
    const node = await data<{ node: { id: string }; token: string }>(await request.post('/api/nodes', { data: { name: '图片测试电脑' } }));
    nodeId = node.node.id;
    const project = await data<{ id: string }>(await request.post('/api/projects', { data: { name: '手机图片会话' } }));
    const { location } = await data<{ location: { id: string } }>(await request.post('/api/projects/' + project.id + '/locations',
      { data: { nodeId, path: folder } }));
    agent = spawn(process.execPath, ['--import', 'tsx', resolve('server/src/node-agent/index.ts'), '--server', process.env.E2E_API_URL!,
      '--roots', folder, '--data', join(folder, 'node')], { stdio: 'ignore', env: {
      ...harnessFixtureEnvironment(folder), DOVUN_NODE_TOKEN: node.token, DOVUN_CODEX_BIN: resolve('server/test/stub-harness-codex.mjs'),
      DOVUN_CLAUDE_BIN: resolve('server/test/stub-harness-claude.mjs'),
      CLAUDE_CONFIG_DIR: join(folder, 'claude'),
    } });
    await expect.poll(async () => {
      const saved = await data<{ locations: Array<{ status: string }> }>(await request.get('/api/projects/' + project.id));
      return saved.locations[0].status;
    }, { timeout: 20_000 }).toBe('verified');
    const { sessionId } = await data<{ sessionId: string }>(await request.post(apiUrl, {
      data: { nodeId, locationId: location.id, commandId: 'mobile-image-session', harness: 'claude' },
    }));
    const phone = await phoneContext.newPage();
    await phone.goto(listUrl + '&sessionId=' + encodeURIComponent(sessionId));
    const chat = phone.getByRole('region', { name: '会话详情' });
    await expect(chat.locator('header [role=status]')).toHaveText('已连接', { timeout: 16_000 });
    await chat.getByRole('textbox', { name: '输入消息' }).focus();
    await expect(chat.locator('[data-compact-composer]')).toHaveAttribute('data-arrangement', 'inline');
    await expect(chat.getByRole('button', { name: '展开输入框', exact: true })).toHaveCount(0);
    const fileInput = chat.locator('input[type=file]');
    const maxBytes = 2 * 1024 * 1024;
    async function send(prompt: string) {
      const sent = phone.waitForRequest((req) => req.method() === 'POST' && req.url().includes('/commands?'));
      await chat.getByRole('textbox', { name: '输入消息' }).fill(prompt);
      await chat.getByRole('button', { name: '发送', exact: true }).tap();
      const requestBody = (await sent).postDataJSON() as { attachments: Array<{ content: string; mediaType: string }> };
      await expect(chat.getByText(prompt + ' · Claude 已回复', { exact: true })).toBeVisible({ timeout: 16_000 });
      return requestBody.attachments;
    }

    const width = 1080, height = 12_000;
    const rows = [120, 6050, 11_950];
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#152739';
    ctx.font = '32px sans-serif';
    rows.forEach((y, index) => ctx.fillText('Long screenshot 订单备注 A19B  ' + String(index + 1), 48, y));
    const photo = ctx.createImageData(width, 1200);
    let seed = 8123;
    for (let i = 0; i < photo.data.length; i += 4) {
      for (let channel = 0; channel < 3; channel++) {
        seed = (Math.imul(1_664_525, seed) + 1_013_904_223) >>> 0;
        photo.data[i + channel] = seed >>> 24;
      }
      photo.data[i + 3] = 255;
    }
    ctx.putImageData(photo, 0, 1000);
    const screenshot = canvas.toBuffer('image/png');
    expect(screenshot.length).toBeGreaterThan(maxBytes);
    await fileInput.setInputFiles({ name: '长截图.png', mimeType: 'image/png', buffer: screenshot });
    await expect(chat.getByRole('button', { name: '移除 长截图.jpg' })).toBeVisible({ timeout: 16_000 });
    const [image] = await send('完成测试：压缩长截图');
    expect(image.mediaType).toBe('image/jpeg');
    const compressed = Buffer.from(image.content, 'base64');
    expect(compressed.length).toBeLessThanOrEqual(maxBytes);
    expect(await sharp(compressed).metadata()).toMatchObject({ width, height });
    for (const row of rows) {
      const crop = { left: 36, top: row - 38, width: 720, height: 48 };
      const pixels = (bytes: Buffer) => sharp(bytes).extract(crop).greyscale().raw().toBuffer();
      const [original, output] = await Promise.all([pixels(screenshot), pixels(compressed)]);
      const dark = original.reduce((count, value) => count + Number(value < 96), 0);
      const retained = original.reduce((count, value, index) => count + Number(value < 96 && output[index] < 128), 0);
      expect(dark).toBeGreaterThan(200);
      expect(retained / dark).toBeGreaterThan(0.97);
    }
    await writeFile(testInfo.outputPath('long-screenshot-compressed.jpg'), compressed);

    const nearLimit = await sharp({ create: { width: 1000, height: 680, channels: 3, background: '#d8e0e9' } })
      .png({ compressionLevel: 0 }).toBuffer();
    expect(nearLimit.length).toBeLessThanOrEqual(maxBytes);
    for (const name of ['截图一.png', '截图二.png']) {
      await fileInput.setInputFiles({ name, mimeType: 'image/png', buffer: nearLimit });
      await expect(chat.getByRole('button', { name: '移除 ' + name })).toBeVisible();
    }
    await phone.reload();
    await expect(chat.getByRole('button', { name: '移除 截图一.png' })).toBeVisible();
    await expect(chat.getByRole('button', { name: '移除 截图二.png' })).toBeVisible();
    const uploaded = await send('完成测试：刷新后发两张图');
    expect(uploaded.map((item) => Buffer.from(item.content, 'base64').length)).toEqual([nearLimit.length, nearLimit.length]);
    expect(uploaded.reduce((total, item) => total + item.content.length, 0)).toBeGreaterThan(5 * 1024 * 1024);
    const { threadId } = await data<{ threadId: string }>(await request.get(apiUrl + '/' + sessionId));
    const nativeHistory = await readFile(join(folder, 'claude', 'projects', folder.replace(/[^a-zA-Z0-9-]/g, '-'), threadId + '.jsonl'), 'utf8');
    const nativePictures = nativeHistory.trim().split('\n').flatMap((line) => {
      const row = JSON.parse(line);
      return row.type === 'user' ? row.message.content.filter((part: { type: string }) => part.type === 'image') : [];
    }).map((item) => ({ mime: item.source.media_type, bytes: Buffer.from(item.source.data, 'base64').length }));
    expect(nativePictures).toEqual([
      { mime: 'image/jpeg', bytes: compressed.length },
      { mime: 'image/png', bytes: nearLimit.length },
      { mime: 'image/png', bytes: nearLimit.length },
    ]);
  } finally {
    if (agent && agent.exitCode === null && agent.signalCode === null) {
      const exited = once(agent, 'exit');
      agent.kill('SIGTERM');
      await exited;
    }
    if (nodeId) await e2eDatabase.harnessSession.deleteMany({ where: { nodeId } });
    await phoneContext.close();
    await rm(folder, { recursive: true, force: true });
  }
});
