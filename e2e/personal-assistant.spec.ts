import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';
import { PERSONAL_READ_V2 } from '../server/src/personal/authorization/rules.js';
import type { ActivityState, Schedule, ScheduleInput, Turn } from '../client/src/components/personal/personal-contract.js';

const api = process.env.E2E_API_URL!;

const personalTest = test.extend<{ personalApi: void }>({
  personalApi: [async ({ request }, use) => {
    await resetE2eDatabase();
    const response = await request.patch(api + '/api/settings', {
      data: {
        baseUrl: 'http://127.0.0.1:' + (process.env.E2E_MOCK_PORT ?? '4010') + '/v1',
        model: 'mock-model',
        apiKey: 'e2e-key',
      },
    });
    expect(response.ok()).toBe(true);
    await use();
  }, { auto: true }],
});

async function enter(page: Page) {
  await page.goto('/#/today');
  const entry = page.getByRole('button', { name: '个人助手', exact: true });
  if ((page.viewportSize()?.width ?? 1200) < 1024)
    await page.getByRole('button', { name: '主导航', exact: true }).first().click();
  await entry.click();
  await expect(page.getByTestId('personal-assistant')).toBeVisible();
}

async function sendTurn(page: Page, question: string) {
  const panel = page.getByTestId('personal-assistant');
  const composer = panel.getByLabel('向 AI 提问');
  await composer.fill(question);
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  const [response] = await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === '/api/personal/send'
      && res.request().method() === 'POST' && res.request().postDataJSON().question === question),
    composer.press('Enter'),
  ]);
  expect(response.ok()).toBe(true);
  const { data } = await response.json();
  const accepted = data.turn ?? data;
  expect(accepted).toMatchObject({ question, seq: expect.any(Number) });
  // The same question can be asked several times. Keep checking the accepted turn
  // even when another request or an asynchronous device receipt arrives later.
  const turn = panel.locator(`.assistant-turn[data-seq="${accepted.seq}"]`);
  await expect(turn.locator('[data-role="user"]')).toHaveText(question);
  return turn;
}

personalTest('从桌面与手机主导航进入同一条个人时间线', async ({ page, browser, baseURL }) => {
  const text = '合成原话 ' + randomUUID();
  await enter(page);
  const panel = page.getByTestId('personal-assistant');
  await panel.getByLabel('向 AI 提问').fill(text);
  await expect(panel.locator('[data-compact-composer]')).toHaveAttribute('data-arrangement', 'inline');
  await expect(panel.getByRole('button', { name: '展开输入框', exact: true })).toHaveCount(0);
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

personalTest('自然引用当前记忆和历史原话，支持打开来源', async ({ page, request }) => {
  const content = '读书笔记每次只留一张摘录卡';
  const response = await request.post(api + '/api/personal/facts', {
    headers: { 'X-Dovun-Personal-Contract': '2' },
    data: { requestKey: randomUUID(), action: 'remember', content, audiences: [] },
  });
  expect(response.ok()).toBe(true);
  const { data: saved } = await response.json();
  await expect.poll(async () => (await (await request.get(api + '/api/personal/turns/' + saved.seq)).json()).data.status).toBe('completed');
  await enter(page);
  const recalled = await sendTurn(page, '做读书笔记时每次留几张摘录卡？');
  await expect(recalled.locator('[data-role="assistant"] p').first()).toContainText(content);
  await expect(recalled.getByRole('button', { name: /查看来源 1/ })).toBeVisible();
  await expect(recalled.getByRole('button', { name: /查看来源 99/ })).toHaveCount(0);
  await recalled.getByRole('button', { name: /查看来源 1/ }).click();
  const preview = page.getByRole('dialog', { name: '参考来源' });
  await expect(preview.getByRole('paragraph').filter({ hasText: content })).toHaveText(content);
  await preview.getByRole('button', { name: '关闭来源' }).click();
  await expect(preview).toHaveCount(0);
  const original = '周末先读《湖边的邮局》第二章';
  await expect((await sendTurn(page, original)).getByText('Mock 模型回复。')).toBeVisible();
  const historical = await sendTurn(page, '上次聊到哪了？');
  await expect(historical.locator('[data-role="assistant"] p').first()).toContainText('上次聊到周末阅读计划');
  await historical.getByRole('button', { name: /查看来源 1/ }).click();
  await expect(preview).toContainText(original);
  await expect(preview).toContainText('Mock 模型回复。');
});

async function pair(request: APIRequestContext, computer: string, path: string, line: string) {
  const paired = await request.post(api + '/api/nodes', { data: { name: computer } });
  expect(paired.ok()).toBe(true);
  const { data } = await paired.json();
  const headers = { Authorization: 'Node ' + data.token, 'X-Dovun-Personal-Read': PERSONAL_READ_V2 };
  const location = await db.personalProjectDirectory.create({
    data: { nodeId: data.node.id, timelineId: line, path, name: 'Fixture' },
  });
  const pulse = async () => {
    const response = await request.post(api + '/api/v1/node/lease', {
      headers,
      data: { capabilities: { protocol: 2, personalRead: PERSONAL_READ_V2, allowedRoots: [path], platform: 'darwin', providers: [] }, max: 1 },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).data.jobs[0];
  };
  expect(await pulse()).toBeUndefined();
  return { headers, pulse, location };
}

personalTest('选择设备后只出现一张单次审批卡，回执回到这一轮', async ({ page, request }) => {
  const { data: { timelineId } } = await (await request.get(api + '/api/personal')).json();
  const desk = await pair(request, '合成工作机', '/fixture/desk', timelineId);
  const laptop = await pair(request, '合成笔记本', '/fixture/laptop', timelineId);
  await enter(page);
  const panel = page.getByTestId('personal-assistant');
  const branch = '查 Fixture 当前分支';
  const cancelled = await sendTurn(page, branch);
  const chooser = page.getByRole('dialog', { name: '选择查询设备' });
  const approval = panel.getByRole('region', { name: '需要你决定' });
  const openChooser = (turn: ReturnType<Page['locator']>) => turn.getByRole('button', { name: '选择查询设备', exact: true }).click();
  await openChooser(cancelled);
  await expect(chooser).toBeVisible();
  await expect(approval).toHaveCount(0);
  await expect(chooser.getByRole('button', { name: '继续', exact: true })).toBeDisabled();
  expect(await laptop.pulse()).toBeUndefined();
  await chooser.getByRole('button', { name: '取消', exact: true }).click();
  await expect(chooser).toHaveCount(0);
  await expect(cancelled).toContainText('已取消这次选择');

  const read = await sendTurn(page, branch);
  await openChooser(read);
  const option = chooser.getByRole('radio', { name: /合成笔记本/ });
  await option.focus();
  await option.press('Space');
  await expect(option).toBeChecked();
  await chooser.getByRole('button', { name: '继续', exact: true }).press('Enter');
  await expect(chooser).toHaveCount(0);
  await expect(approval).toHaveCount(1);
  await expect(read).toContainText('/fixture/laptop');
  const readApproval = read.getByRole('region', { name: '需要你决定' });
  const approvalId = await readApproval.getAttribute('data-approval-id');
  expect(approvalId).toBeTruthy();
  expect(await desk.pulse()).toBeUndefined();
  expect(await laptop.pulse()).toBeUndefined();
  const approve = readApproval.getByRole('button', { name: '批准执行' });
  await expect(approve).toBeEnabled();
  await approve.press('Enter');
  await expect(approval).toHaveCount(0);
  const chatting = await sendTurn(page, '等待期间继续聊点别的');
  await expect(chatting.getByText('Mock 模型回复。')).toBeVisible();
  expect(await desk.pulse()).toBeUndefined();
  let job: Awaited<ReturnType<typeof laptop.pulse>>;
  await expect.poll(async () => {
    job = await laptop.pulse();
    return job?.payload.approvalId;
  }).toBe(approvalId);
  const url = api + '/api/v1/node/jobs/' + job.id;
  const ref = { leaseToken: job.leaseToken, dispatchKey: job.payload.dispatchKey, grantRevision: job.payload.grantRevision };
  const begin = await request.post(url + '/personal-read/begin', { headers: laptop.headers, data: ref });
  expect(begin.ok()).toBe(true);
  const { data: admitted } = await begin.json();
  expect(admitted).toMatchObject({ root: laptop.location.path, selection: { kind: 'branch' } });
  const reported = await request.post(url + '/result', { headers: laptop.headers, data: {
    leaseToken: job.leaseToken, ok: true, result: {
      version: 2, dispatchKey: ref.dispatchKey, grantRevision: ref.grantRevision, admissionId: admitted.admissionId,
      outcome: { kind: 'ok', value: 'fixture-branch' },
    },
  } });
  expect(reported.ok()).toBe(true);
  await expect(read.getByTestId('personal-read-receipt')).toHaveText('fixture-branch');
  await expect(panel.getByTestId('personal-read-receipt')).toHaveCount(1);
  const disclosure = read.getByTestId('assistant-sources').locator('summary');
  await expect(disclosure).toHaveText('1 个参考来源');
  await disclosure.click();
  await read.getByRole('button', { name: /电脑读取回执/ }).click();
  const preview = page.getByRole('dialog', { name: '参考来源' });
  await expect(preview).toContainText('fixture-branch');
  await preview.getByRole('button', { name: '关闭来源' }).click();

  await db.agentNode.update({ where: { id: desk.location.nodeId }, data: { lastSeenAt: '2000-01-01' } });
  const rejected = await sendTurn(page, branch);
  await expect(approval).toHaveCount(1);
  await expect(chooser).toHaveCount(0);
  await rejected.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(rejected).toContainText('已拒绝本次读取');
  expect(await laptop.pulse()).toBeUndefined();

  await db.personalProjectDirectory.delete({ where: { id: desk.location.id } });
  await db.agentNode.update({ where: { id: laptop.location.nodeId }, data: { lastSeenAt: '2000-01-01' } });
  await expect(await sendTurn(page, branch)).toContainText('等待电脑重新上线');
  await expect(approval).toHaveCount(0);
  await expect(chooser).toHaveCount(0);

  await panel.getByTestId('personal-tools').press('Enter');
  const tools = page.getByRole('dialog', { name: '输入工具' });
  await expect(tools.getByRole('button', { name: '长期记忆' })).toBeVisible();
  await tools.press('Escape');
  if ((page.viewportSize()?.width ?? 1200) >= 1024) await expect(panel.getByTestId('personal-tools')).toBeFocused();
});
personalTest.afterAll(() => db.$disconnect());

const fixtureLine = 'synthetic-personal-line';
const notification = '合成通知：纸张仍为蓝色';
const computers = [
  { id: 'shared-location', nodeId: 'synthetic-desk', name: '样例项目', computer: '合成工作机', path: '/fixture/desk' },
  { id: 'shared-location', nodeId: 'synthetic-laptop', name: '样例项目', computer: '合成笔记本', path: '/fixture/laptop' },
];
const compatibilityStatus: Partial<Record<ActivityState, string>> = {
  queued: 'running', waiting_device: 'pending', waiting_receipt: 'pending', reconciling: 'pending', cancelled: 'revoked',
};

async function mockPersonal(page: Page, version: 1 | 2 = 2) {
  const rows = new Map<number, Turn>();
  const schedules: Schedule[] = [];
  const requests: Array<{ path: string; body: Record<string, unknown>; contract?: string }> = [];
  const pointReads: number[] = [];
  const activeCursors: number[] = [];
  const stalePages = new Map<number, Turn>();
  let seq = 0;
  let conflict: { code: string; state: ActivityState; reasonCode?: string } | undefined;
  const expiresAt = new Date(Date.now() + 55_000).toISOString();

  function add(question: string, extras: Partial<Turn> = {}) {
    const n = ++seq;
    const row = { seq: n, requestKey: 'fixture-' + n, question, kind: 'chat', status: 'completed',
      answer: '合成回复', error: '', createdAt: '2026-12-02T08:00:00.000Z', choices: [], offlineReadable: true, ...extras };
    rows.set(n, row);
    return row;
  }
  function advance(n: number, state: ActivityState, extras: Partial<Turn> = {}, details?: NonNullable<Turn['activity']>['reasonCode']) {
    const old = rows.get(n)!;
    const row = { ...old, ...extras, status: compatibilityStatus[state] ?? state, taskId: 'synthetic-task-' + n,
      activity: { state, revision: (old.activity?.revision ?? 0) + 1,
        ...(state === 'choosing' && { waitId: 'synthetic-wait-' + n, expiresAt }),
        ...(state === 'awaiting_approval' && { expiresAt: extras.grant?.expiresAt ?? expiresAt }),
        ...(details && { reasonCode: details }),
      } };
    rows.set(n, row);
    return row;
  }
  const approval = (n: number, nodeId = computers[1].nodeId) => {
    const computer = computers.find((item) => item.nodeId === nodeId)!;
    return { approvalId: 'synthetic-approval-' + n, grantRevision: 7, nodeName: computer.computer,
      projectName: computer.name, projectRoot: computer.path, operation: { kind: 'branch' } as const, expiresAt };
  };
  async function attach(label: string) {
    await test.info().attach(label, {
      contentType: 'application/json',
      body: JSON.stringify({ applicationVersion: '0.6.21', contractVersion: version, requests, pointReads, activeCursors,
        rows: [...rows.values()].filter((row) => row.taskId).map(({ seq, taskId, activity, grant, requestKey, sources }) =>
          ({ seq, taskId, activity, approvalId: grant?.approvalId, requestKey, receiptIds: sources?.map((source) => source.id) })),
        schedules: schedules.map(({ id, revision, status }) => ({ id, revision, status })),
      }, null, 2),
    });
  }

  await page.route(/\/api\/personal(?:\/|\?|$)/, async (route) => {
    const req = route.request();
    const { pathname, searchParams } = new URL(req.url());
    const path = pathname.slice('/api/personal'.length);
    const done = (data: unknown) => route.fulfill({ json: { data, error: null } });
    const fail = (code: string, status = 409) => route.fulfill({ status, json: { data: null, error: 'Synthetic conflict', code } });
    if (searchParams.get('line') && searchParams.get('line') !== fixtureLine) return fail('SCOPE_CHANGED');
    if (req.method() === 'POST') {
      const body = req.postDataJSON();
      const contract = req.headers()['x-dovun-personal-contract'];
      requests.push({ path, body, contract });
      if (contract !== '2') return fail('PERSONAL_CONTRACT_MISMATCH');
      if (path === '/send' || path === '/reads') {
        const replay = [...rows.values()].find((row) => row.requestKey === body.requestKey);
        if (replay) return done(replay);
        const isDevice = path === '/reads' || String(body.question).startsWith('查电脑');
        const row = add(body.question, { requestKey: body.requestKey, ...(isDevice && { kind: 'device', answer: '', offlineReadable: false }) });
        return done(isDevice ? advance(row.seq, 'choosing', { deviceChoices: computers }) : advance(row.seq, 'queued', { answer: '', offlineReadable: false }));
      }
      const action = path.match(/^\/reads\/(\d+)\/(choose|decision|revoke)$/);
      if (action) {
        const n = Number(action[1]);
        const row = rows.get(n)!;
        if (conflict) {
          const { code, state, reasonCode } = conflict;
          conflict = undefined;
          advance(n, state, {}, reasonCode);
          return fail(code);
        }
        if (action[2] === 'choose') {
          if (body.waitId !== row.activity?.waitId) return fail('PERSONAL_STATE_CHANGED');
          return done(body.cancel ? advance(n, 'cancelled', { deviceChoices: [] }) :
            advance(n, 'awaiting_approval', { deviceChoices: [], grant: approval(n, body.nodeId) }));
        }
        if (body.approvalId !== row.grant?.approvalId || body.grantRevision !== row.grant?.grantRevision)
          return fail('PERSONAL_STATE_CHANGED');
        if (action[2] === 'revoke') return done(advance(n, 'cancelled', { answer: '', sources: [], grant: undefined }, 'APPROVAL_REVOKED'));
        if (!body.approve) return done(advance(n, 'cancelled', { grant: undefined }, 'APPROVAL_DENIED'));
        return done(advance(n, 'waiting_device'));
      }
      if (path === '/schedules') {
        const input: ScheduleInput = body;
        const item: Schedule = { id: 'schedule-' + (schedules.length + 1), revision: 1, status: 'active',
          firstAt: input.firstAt, timeZone: input.timeZone, repeat: input.repeat, intent: input.intent,
          nextDueAt: input.firstAt, lastDueAt: null };
        schedules.push(item);
        return done(item);
      }
      const cancel = path.match(/^\/schedules\/([^/]+)\/cancel$/);
      if (cancel) {
        const item = schedules.find(({ id }) => id === cancel[1])!;
        if (body.expectedRevision !== item.revision) return fail('PERSONAL_STATE_CHANGED');
        Object.assign(item, { status: 'cancelled', revision: item.revision + 1, nextDueAt: null });
        return done(item);
      }
      return fail('UNEXPECTED_FIXTURE_WRITE', 404);
    }
    if (!path) {
      const before = Number(searchParams.get('before'));
      const after = Number(searchParams.get('after'));
      const activeBefore = Number(searchParams.get('activeBefore'));
      if (activeBefore) activeCursors.push(activeBefore);
      const order = [...rows.values()].filter((row) => (!before || row.seq < before) && (!after || row.seq > after));
      const window = after ? order.slice(0, 40) : order.slice(-40);
      const active = [...rows.values()].filter((row) => row.activity &&
        !['completed', 'failed', 'cancelled'].includes(row.activity.state) && (!activeBefore || row.seq < activeBefore))
        .map(({ seq }) => seq).reverse();
      return done({ timelineId: fixtureLine, rows: window.map((row) => stalePages.get(row.seq) ?? row),
        hasOlder: !!after || !after && order.length > 40, hasNewer: !!before || !!after && order.length > 40,
        ...(version === 2 && { contractVersion: 2, activeSeqs: active.slice(0, 40), activeBefore: active.length > 40 ? active[39] : null }),
      });
    }
    const turn = path.match(/^\/(turns|originals)\/(\d+)$/);
    if (turn) {
      const n = Number(turn[2]);
      if (turn[1] === 'turns') pointReads.push(n);
      return rows.has(n) ? done(rows.get(n)) : fail('NOT_FOUND', 404);
    }
    if (path === '/originals') {
      const q = searchParams.get('q') ?? '';
      return done({ rows: [...rows.values()].filter((row) => row.question.includes(q)), before: null });
    }
    if (path === '/schedules') return done(schedules);
    if (path.startsWith('/sources/personal_read/')) {
      const row = rows.get(Number(path.split('/').pop()));
      return row?.activity?.state === 'completed' ? done({ title: '合成回执', content: row.answer }) : fail('NOT_FOUND', 404);
    }
    return fail('UNEXPECTED_FIXTURE_READ', 404);
  });
  return { add, advance, approval, requests, pointReads, activeCursors, stalePages, attach,
    conflictNext: (next: typeof conflict) => { conflict = next; },
  };
}

test.describe('Always-on DTO', () => {
  test.use({ timezoneId: 'Asia/Shanghai' });
  test.beforeEach(async ({ page }) => {
    if ((page.viewportSize()?.width ?? 1200) < 1024) {
      await page.setViewportSize({ width: 390, height: 844 });
    }
  });

  test('多台电脑的选择可稍后打开，键盘批准，回执只回原消息', async ({ page }) => {
    const mock = await mockPersonal(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await enter(page);
    await expect(page.locator('html')).toHaveClass(/dark/);
    const panel = page.getByTestId('personal-assistant');
    const row = await sendTurn(page, '查电脑合成项目');
    const n = Number(await row.getAttribute('data-seq'));
    const chooser = page.getByRole('dialog', { name: '选择查询设备' });
    await expect(chooser).toHaveCount(0);
    await row.getByRole('button', { name: '选择查询设备' }).click();
    await chooser.getByRole('button', { name: '稍后再选' }).press('Enter');
    await expect(chooser).toHaveCount(0);
    expect(mock.requests.filter(({ path }) => path.endsWith('/choose'))).toHaveLength(0);

    const chat = await sendTurn(page, '候选未处理也可以聊天');
    const chatSeq = Number(await chat.getAttribute('data-seq'));
    await expect(chat).toContainText('已收到，等待处理');
    mock.advance(chatSeq, 'completed', { answer: '合成普通回复', offlineReadable: true });
    await expect(chat).toContainText('合成普通回复');
    await row.getByRole('button', { name: '选择查询设备' }).click();
    const second = chooser.getByRole('radio', { name: /合成笔记本/ });
    await second.press('Space');
    await expect(second).toBeChecked();
    await chooser.getByRole('button', { name: '继续', exact: true }).press('Enter');
    await expect(chooser).toHaveCount(0);
    const card = row.getByRole('region', { name: '需要你决定' });
    await expect(panel.getByRole('region', { name: '需要你决定' })).toHaveCount(1);
    await expect(row).toContainText('/fixture/laptop');
    await expect(row).toContainText('有效至');
    const cardBounds = await card.boundingBox();
    expect(cardBounds).not.toBeNull();
    expect(cardBounds!.x).toBeGreaterThanOrEqual(0);
    expect(cardBounds!.x + cardBounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
    await test.info().attach('深色批准卡', { body: await card.screenshot(), contentType: 'image/png' });
    await card.getByRole('button', { name: '批准执行' }).press('Enter');
    await expect(row).toContainText('等待电脑重新上线');
    expect(mock.requests.slice(-2)).toEqual([
      { path: '/reads/' + n + '/choose', contract: '2', body: { nodeId: 'synthetic-laptop', locationId: 'shared-location', waitId: 'synthetic-wait-' + n } },
      { path: '/reads/' + n + '/decision', contract: '2', body: { approvalId: 'synthetic-approval-' + n, grantRevision: 7, approve: true } },
    ]);
    const composer = panel.getByLabel('向 AI 提问');
    await composer.fill('尚未发送的新问题');
    await composer.focus();
    mock.advance(n, 'waiting_receipt');
    await expect(row).toContainText('等待读取回执');
    mock.advance(n, 'reconciling');
    await expect(row).toContainText('执行结果待核实');
    mock.advance(n, 'completed', { answer: 'fixture-branch-only', sources: [{ kind: 'personal_read', id: String(n), title: '合成回执' }] });
    await expect(row.getByTestId('personal-read-receipt')).toHaveText('fixture-branch-only');
    await expect(panel.getByTestId('personal-read-receipt')).toHaveCount(1);
    await expect(chat).not.toContainText('fixture-branch-only');
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue('尚未发送的新问题');
    const offlinePages = () => page.evaluate(() =>
      JSON.stringify(Object.entries(localStorage).filter(([key]) => key.includes(':recent:'))));
    await expect.poll(offlinePages).toContain('合成普通回复');
    expect(await offlinePages()).not.toMatch(/fixture-branch-only|synthetic-approval|activeSeqs|grantRevision/);

    await row.getByText('1 个参考来源').click();
    await row.getByRole('button', { name: /合成回执/ }).click();
    const preview = page.getByRole('dialog', { name: '参考来源' });
    await expect(preview).toContainText('fixture-branch-only');
    await preview.getByRole('button', { name: '关闭来源' }).click();
    await row.getByRole('button', { name: '引用到下一条消息' }).click();
    await expect(panel.getByRole('button', { name: /移除引用/ })).toBeVisible();
    await row.getByRole('button', { name: '撤销读取授权' }).click();
    await expect(row).toContainText('读取授权已撤销');
    await expect(row.getByTestId('personal-read-receipt')).toHaveCount(0);
    await expect(row.getByTestId('assistant-sources')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: /移除引用/ })).toHaveCount(0);
    expect(mock.requests.at(-1)?.body).toEqual({ approvalId: 'synthetic-approval-' + n, grantRevision: 7 });
    await mock.attach('合成原消息、选择与授权请求');
  });

  test('活动索引跨页，掉出活动列表的原行回读终态并拒绝旧修订', async ({ page }) => {
    const mock = await mockPersonal(page);
    const old = mock.add('早期等待的合成请求', { kind: 'device', offlineReadable: false, answer: '' });
    const waiting = mock.advance(old.seq, 'waiting_device', { grant: mock.approval(old.seq) });
    for (let i = 0; i < 41; i++) {
      const row = mock.add('较新合成原话 ' + i, { answer: '', offlineReadable: false });
      mock.advance(row.seq, 'queued');
    }
    await enter(page);
    const panel = page.getByTestId('personal-assistant');
    await expect(panel.getByText('较新合成原话 40', { exact: true })).toBeVisible();
    await expect(panel.getByText(old.question, { exact: true })).toHaveCount(0);
    await enter(page);
    await panel.getByRole('button', { name: '活动事项' }).click();
    const dialog = page.getByRole('dialog', { name: '活动事项' });
    await dialog.getByRole('button', { name: new RegExp(old.question) }).click();
    expect(mock.activeCursors.length).toBeGreaterThan(0);
    const row = panel.locator(`[data-seq="${old.seq}"]`);
    await expect(row).toContainText('等待电脑重新上线');

    await panel.getByRole('button', { name: '回到最新', exact: true }).click();
    const readsBefore = mock.pointReads.filter((seq) => seq === old.seq).length;
    mock.advance(old.seq, 'completed', { answer: '旧原行收到回执' });
    await expect.poll(() => mock.pointReads.filter((seq) => seq === old.seq).length).toBeGreaterThan(readsBefore);
    mock.stalePages.set(old.seq, waiting);
    await panel.getByRole('button', { name: '加载更早的消息', exact: true }).click();
    await expect(row.getByTestId('personal-read-receipt')).toHaveText('旧原行收到回执');
    await expect(row.getByText('等待电脑重新上线…')).toHaveCount(0);
    await panel.getByRole('button', { name: '查原话' }).click();
    const originals = page.getByRole('dialog', { name: '查原话' });
    await originals.getByLabel('关键词').fill(old.question);
    await originals.getByRole('button', { name: '查找', exact: true }).click();
    await originals.getByRole('button', { name: new RegExp(old.question) }).click();
    await expect(originals).toContainText('旧原行收到回执');
    await mock.attach('跨页索引与终态回读');
  });

  test('过期授权禁用，拒绝和取消保留原因，409 后读取新版本', async ({ page }) => {
    const mock = await mockPersonal(page);
    await page.emulateMedia({ colorScheme: 'light' });
    const alreadyExpired = mock.add('过期的合成授权', { kind: 'device', answer: '', offlineReadable: false });
    mock.advance(alreadyExpired.seq, 'awaiting_approval', {
      grant: { ...mock.approval(alreadyExpired.seq), expiresAt: '2000-01-01T00:00:00Z' },
    });
    await enter(page);
    const panel = page.getByTestId('personal-assistant');
    const expired = panel.locator(`[data-seq="${alreadyExpired.seq}"]`);
    await expect(expired).toContainText('读取授权已过期');
    await expect(expired.getByRole('button', { name: '批准执行' })).toBeDisabled();
    await expect(page.locator('html')).toHaveClass(/light/);
    await test.info().attach('浅色过期批准卡', { body: await expired.screenshot(), contentType: 'image/png' });
    expect(mock.requests).toHaveLength(0);

    const cancelled = await sendTurn(page, '查电脑并取消');
    await cancelled.getByRole('button', { name: '选择查询设备' }).click();
    const chooser = page.getByRole('dialog', { name: '选择查询设备' });
    await chooser.getByRole('button', { name: '取消', exact: true }).press('Enter');
    await expect(cancelled).toContainText('已取消');
    expect(mock.requests.at(-1)?.body).toMatchObject({ cancel: true, waitId: expect.any(String) });

    const reject = mock.add('待拒绝的合成读取', { kind: 'device', answer: '', offlineReadable: false });
    mock.advance(reject.seq, 'awaiting_approval', { grant: mock.approval(reject.seq) });
    const rejected = panel.locator(`[data-seq="${reject.seq}"]`);
    await rejected.getByRole('button', { name: '拒绝', exact: true }).click();
    await expect(rejected).toContainText('已拒绝本次读取');

    const conflict = mock.add('另一端更新的合成读取', { kind: 'device', answer: '', offlineReadable: false });
    mock.advance(conflict.seq, 'awaiting_approval', { grant: mock.approval(conflict.seq) });
    mock.conflictNext({ code: 'PERSONAL_STATE_CHANGED', state: 'reconciling', reasonCode: 'APPROVAL_REVOKED' });
    const changed = panel.locator(`[data-seq="${conflict.seq}"]`);
    await changed.getByRole('button', { name: '批准执行' }).click();
    await expect(changed).toContainText('读取授权已撤销');
    await expect(changed).toContainText('执行结果待核实');
    await expect(changed.getByRole('button', { name: '批准执行' })).toHaveCount(0);
    await expect(panel.getByRole('alert').filter({ hasText: '状态已更新' })).toBeVisible();
    await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === '/api/personal'),
      page.evaluate(() => window.dispatchEvent(new Event('online'))),
    ]);
    expect(mock.requests.filter(({ path }) => path === '/reads/' + conflict.seq + '/decision')).toHaveLength(1);
    await mock.attach('过期与冲突');
  });

  test('输入工具创建一次提醒和周期检查，取消携带版本', async ({ page }) => {
    const mock = await mockPersonal(page);
    await enter(page);
    const panel = page.getByTestId('personal-assistant');
    await panel.getByTestId('personal-tools').click();
    await page.getByRole('dialog', { name: '输入工具' }).getByRole('button', { name: '定时', exact: true }).click();
    const form = page.getByRole('dialog', { name: '定时' });
    await expect(form).toContainText('Asia/Shanghai');
    await form.getByLabel('定时内容').fill('合成提醒内容');
    await form.getByLabel(/首次执行时间/).fill('2031-01-31T08:30');
    await form.getByRole('button', { name: '创建定时' }).click();
    await expect(form.getByRole('article').filter({ hasText: '合成提醒内容' })).toContainText('仅一次');
    await form.getByLabel('定时类型').selectOption('check');
    await form.getByLabel('定时内容').fill('合成周期检查');
    await form.getByLabel('重复', { exact: true }).selectOption('month');
    await form.getByLabel('重复间隔').fill('2');
    await form.getByRole('button', { name: '创建定时' }).click();
    const periodic = form.getByRole('article').filter({ hasText: '合成周期检查' });
    await expect(periodic).toContainText('每 2 个月');
    await periodic.getByRole('button', { name: '取消定时' }).click();
    await expect(periodic).toContainText('已取消');
    await expect(periodic.getByRole('button', { name: '取消定时' })).toHaveCount(0);
    expect(mock.requests).toMatchObject([
      { path: '/schedules', contract: '2', body: { requestKey: expect.any(String), firstAt: '2031-01-31T00:30:00.000Z',
        timeZone: 'Asia/Shanghai', repeat: null, intent: { kind: 'remind', text: '合成提醒内容' } } },
      { path: '/schedules', contract: '2', body: { requestKey: expect.any(String), repeat: { unit: 'month', step: 2 },
        intent: { kind: 'check', question: '合成周期检查' } } },
      { path: '/schedules/schedule-2/cancel', contract: '2', body: { expectedRevision: 1 } },
    ]);
    await form.press('Escape');
    mock.add('合成定时提醒', { kind: 'schedule', answer: notification, offlineReadable: false });
    await expect(panel.getByText(notification)).toBeVisible();
    await mock.attach('定时创建与取消');
  });

  test('旧服务仍能查看原话，发送在 V2 工作区使用引用和协议头', async ({ page }) => {
    const mock = await mockPersonal(page, 1);
    const old = mock.add('旧接口合成原话');
    await enter(page);
    const panel = page.getByTestId('personal-assistant');
    await expect(panel.getByRole('button', { name: '活动事项' })).toHaveCount(0);
    await panel.getByRole('button', { name: '查原话' }).click();
    const dialog = page.getByRole('dialog', { name: '查原话' });
    await dialog.getByLabel('关键词').fill(old.question);
    await dialog.getByRole('button', { name: '查找', exact: true }).click();
    await dialog.getByRole('button', { name: new RegExp(old.question) }).click();
    await dialog.getByRole('button', { name: '引用到下一条消息' }).click();
    await panel.getByLabel('向 AI 提问').fill('引用上一条继续聊');
    await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
    expect(mock.requests).toHaveLength(0);
    expect(mock.pointReads).toHaveLength(0);
    const current = await mockPersonal(page);
    const historical = current.add(old.question, { answer: old.answer });
    await page.reload();
    await expect(panel.getByRole('button', { name: '活动事项' })).toBeVisible();
    await panel.getByRole('button', { name: '查原话' }).click();
    await dialog.getByLabel('关键词').fill(historical.question);
    await dialog.getByRole('button', { name: '查找', exact: true }).click();
    await dialog.getByRole('button', { name: new RegExp(historical.question) }).click();
    await dialog.getByRole('button', { name: '引用到下一条消息' }).click();
    await sendTurn(page, '引用上一条继续聊');
    expect(current.requests.at(-1)).toMatchObject({ path: '/send', body: { quote: historical.seq }, contract: '2' });
    await current.attach('历史原话与 V2 引用');
  });
});


personalTest('V2 正式入口保留跨话题原话并把 Mac 回执送回原消息', async ({ page, request }, testInfo) => {
  const timeline = (await (await request.get(api + '/api/personal')).json()).data;
  const line = await db.personalTimeline.findUniqueOrThrow({ where: { id: timeline.timelineId } });
  expect(timeline.contractVersion).toBe(2);
  const marker = randomUUID();
  const capture = 'http://127.0.0.1:' + (process.env.E2E_MOCK_PORT ?? '4010') + '/personal-capture/' + marker;
  expect((await request.post(capture)).ok()).toBe(true);
  type CapturedCall = { stream: boolean; tools: unknown[]; messages: { role: string; content: string }[] };
  const callsFor = async (question: string) => {
    const response = await request.get(capture);
    expect(response.ok()).toBe(true);
    const calls: CapturedCall[] = await response.json();
    return calls.filter(call => call.messages.at(-1)?.content === question);
  };
  try {
    const memory = '甲七的合成校验码是 ' + randomUUID();
    const saved = await request.post(api + '/api/personal/facts', {
      headers: { 'X-Dovun-Personal-Contract': '2' },
      data: { requestKey: randomUUID(), action: 'remember', content: memory, audiences: [] },
    });
    expect(saved.ok()).toBe(true);
    const { data: fact } = await saved.json();
    await expect.poll(async () => (await (await request.get(api + '/api/personal/turns/' + fact.seq)).json()).data.status).toBe('completed');
    if ((page.viewportSize()?.width ?? 1200) < 1024) await page.setViewportSize({ width: 390, height: 844 });
    await enter(page);
    const alpha = `[personal-e2e:${marker}] 样例甲编号为甲七`;
    const beta = '换个话题，样例乙的纸张颜色是蓝色';
    const current = `[personal-e2e:${marker}] 甲七刚才指什么`;
    for (const text of [alpha, beta, current]) {
      await expect((await sendTurn(page, text)).getByText('Mock 模型回复。', { exact: true })).toBeVisible();
    }
    const calls = await callsFor(current);
    await testInfo.attach('个人助手判断与回答请求', { contentType: 'application/json', body: JSON.stringify(calls, null, 2) });
    expect(calls.map(call => call.stream)).toEqual([false, true]);
    const decision = calls.find(call => call.stream === false)!;
    expect(decision.tools).toEqual([]);
    expect(decision.messages.map(message => message.role)).toEqual(['system', 'user', 'user']);
    expect(JSON.parse(decision.messages[1].content)).toEqual({ recent: [alpha, beta] });
    expect(decision.messages.at(-1)).toEqual({ role: 'user', content: current });
    expect(JSON.stringify(decision.messages)).not.toContain(memory);
    const final = calls.find(call => call.stream === true)!;
    expect(final.tools).toEqual([]);
    expect(final.messages.at(-1)).toEqual({ role: 'user', content: current });
    const history = final.messages.slice(1, -1).map((message: { content: string }) => JSON.parse(message.content));
    expect(history.flatMap((row: { parts: Array<{ role?: string; text: string }> }) =>
      row.parts.filter(part => part.role === 'user').map(part => part.text))).toEqual([alpha, beta]);
    expect(history.filter(row => row.kind === 'fact').flatMap(row =>
      row.parts.map((part: { text: string }) => part.text))).toContain(memory);

    const pairing = await request.post(api + '/api/nodes', { data: { name: '合成 Mac' } });
    expect(pairing.ok()).toBe(true);
    const { data: node } = await pairing.json();
    const root = '/synthetic/fixture';
    await db.personalProjectDirectory.create({
      data: { nodeId: node.node.id, timelineId: line.id, path: root, name: 'Fixture' },
    });
    const headers = { Authorization: 'Node ' + node.token, 'X-Dovun-Personal-Read': PERSONAL_READ_V2 };
    const pulse = async () => {
      const res = await request.post(api + '/api/v1/node/lease', { headers, data: {
        max: 1, activeJobIds: [], capabilities: {
          protocol: 2, personalRead: PERSONAL_READ_V2, allowedRoots: [root], platform: 'darwin', providers: [],
        },
      } });
      expect(res.ok()).toBe(true);
      return (await res.json()).data.jobs;
    };
    expect(await pulse()).toEqual([]);
    const consult = '你能查合成 Mac 上 Fixture 的当前 Git 分支吗？我先了解下。';
    const info = await sendTurn(page, consult);
    const answer = info.locator('[data-role="assistant"]');
    await expect(answer).toContainText('共享项目的当前 Git 分支');
    await expect(answer).toContainText('批准后');
    expect((await callsFor(consult)).map(call => call.stream)).toEqual([false, true]);
    await expect(info.getByRole('button', { name: '选择查询设备', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: '需要你决定' })).toHaveCount(0);
    expect(await db.personalDeviceRead.count({ where: { timelineId: line.id } })).toBe(0);
    expect(await db.nodeJob.count({ where: { nodeId: node.node.id, kind: 'personal_read' } })).toBe(0);
    expect(await pulse()).toEqual([]);

    const polite = '你能帮我查一下合成 Mac 上 Fixture 的当前 Git 分支吗？';
    const read = await sendTurn(page, polite);
    await expect(read.getByText('合成 Mac', { exact: false }).first()).toBeVisible();
    const approve = read.getByRole('button', { name: /批准|允许/ });
    await expect(approve).toBeEnabled();
    const approvalId = await read.getByRole('region', { name: '需要你决定' }).getAttribute('data-approval-id');
    expect(approvalId).toBeTruthy();
    expect((await callsFor(polite)).map(call => call.stream)).toEqual([false]);
    expect(await pulse()).toEqual([]);
    await approve.press('Enter');
    let leased: Awaited<ReturnType<typeof pulse>> = [];
    await expect.poll(async () => { leased = await pulse(); return leased.length; }).toBe(1);
    const job = leased[0];
    expect(job.payload.approvalId).toBe(approvalId);
    const other = await sendTurn(page, '另一个合成话题');
    await expect(other.getByText('Mock 模型回复。', { exact: true })).toBeVisible();
    const path = api + '/api/v1/node/jobs/' + job.id;
    const begin = await request.post(path + '/personal-read/begin', { headers, data: {
      leaseToken: job.leaseToken, dispatchKey: job.payload.dispatchKey, grantRevision: job.payload.grantRevision,
    } });
    expect(begin.ok()).toBe(true);
    const { data: grant } = await begin.json();
    expect(grant).toMatchObject({ root, selection: { kind: 'branch' } });
    const receipt = await request.post(path + '/result', { headers, data: {
      leaseToken: job.leaseToken, ok: true, result: { version: 2, dispatchKey: job.payload.dispatchKey, grantRevision: job.payload.grantRevision, admissionId: grant.admissionId,
        outcome: { kind: 'ok', value: 'fixture/mobile' } },
    } });
    expect(receipt.ok()).toBe(true);
    await expect(read.getByTestId('personal-read-receipt')).toHaveText('fixture/mobile');
    await expect(other.getByTestId('personal-read-receipt')).toHaveCount(0);
    await page.reload();
    await expect(read.getByTestId('personal-read-receipt')).toHaveText('fixture/mobile');
    await read.getByRole('button', { name: '撤销读取授权', exact: true }).click();
    await expect(read.getByTestId('personal-read-receipt')).toHaveCount(0);
  } finally {
    await request.delete(capture);
  }
});
