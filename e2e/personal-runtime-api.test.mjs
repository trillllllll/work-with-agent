import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient } from '@prisma/client';
import { invokeHttp } from './personal-runtime-transport.mjs';

const start = '2026-12-02T08:00:00.000Z';
const resumeAt = '2026-12-02T08:00:02.000Z';
const socketless = process.env.PERSONAL_FIXTURE_TRANSPORT === 'ipc';
const env = Object.fromEntries(['PATH', 'PRISMA_SCHEMA_ENGINE_BINARY', 'PRISMA_QUERY_ENGINE_LIBRARY']
  .flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
for (const file of ['.env', 'server/.env']) {
  assert.equal(existsSync(file), false, 'Run this fixture in a checkout without dotenv configuration');
}

function launch(file, extra, tsx = false) {
  return spawn(process.execPath, [...(tsx ? ['--import', 'tsx'] : []), file], {
    env: { ...env, ...extra }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
}

function message(child, matches, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    function clean() {
      clearTimeout(timer);
      child.off('message', received);
      child.off('exit', exited);
      child.off('error', errored);
    }
    function received(value) {
      if (!matches(value)) return;
      clean();
      resolve(value);
    }
    function exited(code, signal) { errored(new Error(`Fixture exited (${code ?? signal})`)); }
    function errored(error) { clean(); reject(error); }
    const timer = setTimeout(() => errored(new Error('Personal runtime fixture timed out')), timeoutMs);
    child.on('message', received).once('exit', exited).once('error', errored);
  });
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

test('personal HTTP acceptance survives a process exit and records the resumed provider payload', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dovun-personal-api-'));
  const databaseUrl = `file:${join(directory, 'fixture.db')}`;
  const home = join(directory, 'home');
  await mkdir(home);
  const isolated = { HOME: home, USERPROFILE: home, DOVUN_DATA_DIR: directory, AGENT_WORKSPACE_ROOT: directory,
    KNOWLEDGE_STORAGE_ROOT: join(directory, 'blobs'), DOVUN_RUNNER_DIR: join(directory, 'runner') };
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  t.after(async () => {
    await db.$disconnect();
    await rm(directory, { recursive: true, force: true });
  });
  const migrate = spawn(process.execPath, ['--import', 'tsx', 'server/src/db-migrate.ts'], {
    env: { ...env, ...isolated, DATABASE_URL: databaseUrl }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  assert.deepEqual(await once(migrate, 'exit'), [0, null]);

  let providerOrigin;
  let providerRequest;
  let beforeProviderResponse;
  if (socketless) {
    process.env.MOCK_OPENAI_PERSONAL_CAPTURE = '1';
    const { mockOpenAIHandler } = await import('./mock-openai.mjs');
    providerOrigin = 'http://127.0.0.1:1';
    providerRequest = request => invokeHttp(mockOpenAIHandler, request);
  } else {
    const mock = launch('e2e/mock-openai.mjs', { ...isolated, MOCK_OPENAI_PERSONAL_CAPTURE: '1' });
    t.after(() => stop(mock));
    const { port } = await message(mock, value => value.port);
    providerOrigin = `http://127.0.0.1:${port}`;
    providerRequest = async ({ path, ...request }) => {
      const response = await fetch(providerOrigin + path, request);
      return { status: response.status, body: await response.text() };
    };
  }

  const session = randomUUID();
  const marker = randomUUID();
  const capturePath = '/personal-capture/' + marker;
  assert.equal((await providerRequest({ path: capturePath, method: 'POST' })).status, 200);
  const question = `[personal-e2e:${marker}] 样例甲编号为甲七`;
  const json = (response) => JSON.parse(response.body);

  async function startApi(now, portToReuse = 0) {
    const child = launch('e2e/personal-runtime-api.ts', {
      NODE_ENV: 'test', PERSONAL_RUNTIME_FIXTURE: '1', PERSONAL_FIXTURE_TRANSPORT: socketless ? 'ipc' : 'http',
      ...isolated, DATABASE_URL: databaseUrl, PERSONAL_FIXTURE_PROVIDER: providerOrigin,
      PERSONAL_FIXTURE_SESSION: session, PERSONAL_FIXTURE_CLOCK: now, PERSONAL_FIXTURE_PORT: String(portToReuse),
    }, true);
    t.after(() => stop(child));
    if (socketless) child.on('message', async value => {
      if (value.fetchId === undefined) return;
      const data = await providerRequest(value.request);
      await beforeProviderResponse?.(JSON.parse(value.request.body));
      if (child.connected) child.send({ fetchResult: value.fetchId, data });
    });
    const { port, line, csrf } = await message(child, value => value.line);
    let next = 0;
    async function command(action, payload = {}) {
      const id = ++next;
      const messageResult = message(child, value => value.id === id);
      child.send({ id, action, ...payload });
      const result = await messageResult;
      if (result.error) throw new Error(result.error);
      return result.data;
    }
    async function http(path, body, custom = {}) {
      const request = {
        path: path.startsWith('/api/v1/node/') ? path : `/api/personal${path}${path.includes('?') ? '&' : '?'}line=${line}`, method: body ? 'POST' : 'GET',
        headers: {
          cookie: 'dovun_session=' + session, 'x-csrf-token': csrf,
          'x-dovun-personal-contract': '2', 'content-type': 'application/json', ...custom,
        },
        body: body ? JSON.stringify(body) : undefined,
      };
      if (socketless) return command('http', { request });
      const response = await fetch(`http://127.0.0.1:${port}${request.path}`, request);
      return { status: response.status, body: await response.text() };
    }
    return { child, command, http, line, port };
  }

  const api = await startApi(start);
  assert.equal(json(await api.http('/', undefined, { 'x-dovun-personal-contract': '1' })).data.contractVersion, 2);
  const legacyInput = { requestKey: randomUUID(), question: '旧版合成原话' };
  const legacyTurn = await db.personalTurn.create({ data: {
    ...legacyInput, timelineId: api.line, inputHash: 'legacy', kind: 'chat', topic: '',
    answer: '旧版合成答复', status: 'completed', createdAt: '2026-12-01T08:00:00.000Z', updatedAt: '2026-12-01T08:00:00.000Z',
  } });
  const legacySeq = legacyTurn.seq;
  await db.personalTerm.create({ data: { timelineId: api.line, seq: legacySeq, token: '旧版合' } });
  assert.equal(await db.personalInbox.count(), 0);
  const input = { requestKey: randomUUID(), question };
  assert.equal((await api.http('/', undefined, { cookie: '' })).status, 401);
  assert.equal((await api.http('/send', input, { 'x-csrf-token': 'invalid' })).status, 403);
  const wrong = await api.http('/send', input, { 'x-dovun-personal-contract': '1' });
  assert.equal(wrong.status, 409);
  assert.equal(json(wrong).code, 'PERSONAL_CONTRACT_MISMATCH');
  const [accepted, duplicateSend] = await Promise.all([api.http('/send', input), api.http('/send', input)]);
  assert.equal(duplicateSend.status, 200, duplicateSend.body);
  assert.equal(json(duplicateSend).data.seq, json(accepted).data.seq);
  assert.equal(accepted.status, 200, accepted.body);
  const { seq, taskId } = json(accepted).data;
  assert.ok(seq > 0 && taskId);
  assert.equal(json(accepted).data.activity.state, 'queued');
  const first = await api.command('claim');
  assert.equal(first.checkpoint.taskId, taskId);
  assert.equal(first.checkpoint.originSeq, seq);
  assert.equal(json(await api.http(`/turns/${seq}`)).data.answer, '');
  await stop(api.child);

  const restarted = await startApi(resumeAt, api.port ?? 0);
  assert.equal(restarted.port, api.port);
  assert.notEqual(restarted.child.pid, api.child.pid);
  assert.equal(restarted.line, api.line);
  const replay = json(await restarted.http('/send', input)).data;
  assert.equal(replay.taskId, taskId);
  assert.equal(replay.seq, seq);
  const conflict = await restarted.http('/send', { ...input, question: 'altered' });
  assert.equal(conflict.status, 409);
  assert.equal(json(conflict).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(await restarted.command('run'), true);
  assert.equal(await restarted.command('run'), false);
  const result = json(await restarted.http(`/turns/${seq}`)).data;
  assert.match(result.answer, /Mock 模型回复/);
  assert.equal(result.activity.state, 'completed');
  assert.equal(json(await restarted.http('/')).data.rows.length, 2);
  const preserved = json(await restarted.http('/turns/' + legacySeq)).data;
  assert.equal(preserved.seq, legacySeq);
  assert.equal(preserved.question, legacyInput.question);
  assert.equal(preserved.answer, legacyTurn.answer);
  assert.equal(preserved.createdAt, legacyTurn.createdAt);
  assert.equal(json(await restarted.http('/originals?q=旧版合成')).data.rows[0].seq, legacySeq);
  assert.equal((await restarted.http('/sources/conversation/' + legacySeq)).status, 200);

  const captured = json(await providerRequest({ path: capturePath }));
  assert.equal(captured.length, 1);
  assert.equal(captured[0].model, 'personal-runtime-fixture');
  assert.deepEqual(captured[0].tools, []);
  assert.deepEqual(captured[0].messages.at(-1), { role: 'user', content: question });
  assert.deepEqual(json(await providerRequest({ path: capturePath })), []);
  assert.equal(await db.personalInbox.count(), 1);
  assert.equal(await db.personalRuntimeTask.count(), 1);
  const runs = await db.personalRuntimeRun.findMany({ orderBy: { leaseEpoch: 'asc' } });
  assert.deepEqual(runs.map(run => run.status), ['abandoned', 'committed']);
  assert.equal(runs[0].eventId, runs[1].eventId);
  assert.equal(runs[0].leaseEpoch + 1, runs[1].leaseEpoch);

  await db.personalTurn.update({
    where: { seq }, data: { sourcesJson: JSON.stringify([{ kind: 'memory', id: 'withdrawn-fixture', revision: 1 }]) },
  });
  assert.equal(json(await restarted.http(`/turns/${seq}`)).data.answer, '');
  assert.equal(json(await restarted.http('/originals')).data.rows.find(row => row.seq === seq).answer, '');
  assert.equal((await restarted.http(`/sources/conversation/${seq}`)).status, 404);

  const schedule = await restarted.http('/schedules', {
    requestKey: randomUUID(), firstAt: resumeAt, timeZone: 'UTC', repeat: null,
    intent: { kind: 'remind', text: '合成提醒' },
  });
  assert.equal(schedule.status, 200, schedule.body);
  assert.equal((await restarted.command('tick')).due, 1);
  assert.equal((await restarted.command('tick')).due, 0);
  assert.equal(await restarted.command('run'), true);
  const list = json(await restarted.http('/')).data;
  assert.equal(list.rows.length, 3);
  assert.equal(list.rows.at(-1).answer, '合成提醒');
  assert.equal(json(await restarted.http('/schedules')).data[0].status, 'completed');
  const beta = '换个话题，样例乙的纸张颜色是蓝色';
  const follow = `[personal-e2e:${marker}] 甲七刚才指什么`;
  async function send(api, question, extra = {}) {
    const response = await api.http('/send', { requestKey: randomUUID(), question, ...extra });
    assert.equal(response.status, 200, response.body);
    return json(response).data;
  }
  const betaTurn = await send(restarted, beta);
  assert.equal(await restarted.command('run'), true);
  const followTurn = await send(restarted, follow, { quote: seq });
  assert.equal(await restarted.command('run'), true);
  const turns = json(await providerRequest({ path: capturePath }));
  const followMessages = turns.find(call => call.messages.at(-1).content === follow)?.messages;
  assert.deepEqual(followMessages.at(-1), { role: 'user', content: follow });
  assert.equal(followMessages.filter(row => row.content === follow).length, 1);
  const packed = followMessages.slice(1, -1).map(message => JSON.parse(message.content));
  const recent = packed.filter(row => row.kind === 'recent');
  assert.deepEqual(recent.map(row => row.seq), [legacySeq, seq, betaTurn.seq]);
  const originals = packed.flatMap(row => row.parts.filter(part => part.role === 'user').map(part => part.text));
  assert.deepEqual(originals, [legacyInput.question, question, beta]);
  assert.ok(!JSON.stringify(followMessages).includes('withdrawn-fixture'));
  assert.equal(json(await restarted.http('/turns/' + followTurn.seq)).data.activity.state, 'completed');
  assert.equal((await restarted.http('/preview', { question: follow, quote: seq })).status, 200);
  t.diagnostic(JSON.stringify({ scenario: 'cross-topic context', recentSeqs: recent.map(row => row.seq), messageCount: followMessages.length }));

  if (socketless) {
    await restarted.command('clock', { now: '2026-12-02T08:00:03.000Z' });
    const remember = await send(restarted, '记住：合成琥珀台账使用编号青三');
    assert.equal(await restarted.command('run'), true);
    const facts = json(await restarted.http('/facts')).data;
    assert.equal(facts[0].sourceSeq, remember.seq);
    await restarted.command('clock', { now: '2026-12-02T08:00:04.000Z' });
    const checkQuestion = `[personal-e2e:${marker}] 合成琥珀台账的编号是什么`;
    const guarded = await send(restarted, checkQuestion);
    beforeProviderResponse = async request => {
      if (request.messages.at(-1).content !== checkQuestion) return;
      if (!request.stream) {
        assert.ok(!JSON.stringify(request.messages).includes('合成琥珀台账使用编号青三'));
        return;
      }
      assert.ok(JSON.stringify(request.messages).includes('合成琥珀台账使用编号青三'));
      await db.memory.update({ where: { id: facts[0].id }, data: { status: 'retired', revision: { increment: 1 } } });
    };
    assert.equal(await restarted.command('run'), true);
    beforeProviderResponse = undefined;
    const fenced = json(await restarted.http('/turns/' + guarded.seq)).data;
    assert.equal(fenced.answer, '');
    assert.equal(fenced.activity.state, 'queued');
    assert.equal((await restarted.http('/sources/memory/' + facts[0].id + '?revision=1')).status, 404);
    const run = await db.personalRuntimeRun.findFirst({ where: { taskId: guarded.taskId } });
    assert.equal(run.errorCode, 'PERSONAL_SOURCE_CHANGED');
    await restarted.command('clock', { now: '2026-12-02T08:00:05.000Z' });
    assert.equal(await restarted.command('run'), true);
    const calls = json(await providerRequest({ path: capturePath })).filter(call => call.messages.at(-1).content === checkQuestion);
    assert.deepEqual(calls.map(call => call.stream), [false, true, true]);
    assert.ok(!JSON.stringify(calls[2]).includes('合成琥珀台账使用编号青三'));
    t.diagnostic(JSON.stringify({ scenario: 'authorization changed during model I/O', seq: guarded.seq, taskId: guarded.taskId, code: run.errorCode }));
  }
  const roots = await realpath(directory);
  const project = roots + '/synthetic-project';
  await mkdir(project + '/.git', { recursive: true });
  await writeFile(project + '/.git/HEAD', 'ref: refs/heads/synthetic/branch\n');
  await writeFile(project + '/notes.md', 'xxxabcdEF');
  const nodeToken = randomUUID();
  const secondToken = randomUUID();
  const hash = value => createHash('sha256').update(value).digest('hex');
  const node = await db.agentNode.create({ data: { name: '合成 Mac A', tokenHash: hash(nodeToken), createdAt: start, updatedAt: start } });
  const second = await db.agentNode.create({ data: { name: '合成 Mac B', tokenHash: hash(secondToken), createdAt: start, updatedAt: start } });
  const location = await db.personalProjectDirectory.create({ data: { timelineId: restarted.line, nodeId: node.id, path: project, name: 'synthetic-project' } });
  const secondary = await db.personalProjectDirectory.create({ data: { timelineId: restarted.line, nodeId: second.id, path: project, name: 'synthetic-project' } });
  const nodeHeader = (token, feature = 'personal_project_read_v2') => ({
    authorization: 'Node ' + token, 'x-dovun-personal-read': feature, cookie: '',
  });
  const nodePost = (api, path, data, token = nodeToken) => api.http('/api/v1/node' + path, data, nodeHeader(token));
  async function heartbeat(api, token = nodeToken, options = {}) {
    const { feature = 'personal_project_read_v2', allowedRoots = [roots], max = 1 } = options;
    const reply = await api.http('/api/v1/node/lease', {
      max, capabilities: { protocol: 2, version: 'fixture', platform: 'darwin', providers: [], personalRead: feature,
        allowedRoots, maxConcurrent: 2, freeBytes: null }, activeJobIds: [],
    }, nodeHeader(token, feature));
    assert.equal(reply.status, 200, reply.body);
    return json(reply).data;
  }
  async function getTurn(api, seq) {
    const reply = await api.http('/turns/' + seq);
    assert.equal(reply.status, 200, reply.body);
    return json(reply).data;
  }
  const branchAt = '2026-12-02T08:01:00.000Z';
  await restarted.command('clock', { now: branchAt });
  assert.ok((await heartbeat(restarted)).accepts.includes('personal_project_read_v2'));
  assert.deepEqual((await heartbeat(restarted, secondToken, { feature: 'personal_project_read_v1' })).jobs, []);
  const originalQuestion = `[personal-e2e:${marker}] 合成分支调查`;
  const readResponse = await restarted.http('/reads', {
    requestKey: randomUUID(), nodeId: node.id, locationId: location.id, projectPath: project,
    question: originalQuestion, selection: { kind: 'branch' },
  });
  assert.equal(readResponse.status, 200, readResponse.body);
  const original = json(readResponse).data;
  await restarted.command('run');
  const approval = (await getTurn(restarted, original.seq)).grant;
  assert.equal(approval.status, 'offered');
  const approvalRef = { approvalId: approval.approvalId, grantRevision: approval.grantRevision };
  assert.equal((await restarted.http('/reads/' + original.seq + '/decision', { ...approvalRef, grantRevision: 99, approve: true })).status, 409);
  const decisions = await Promise.all([true, true].map(approve =>
    restarted.http('/reads/' + original.seq + '/decision', { ...approvalRef, approve })));
  assert.deepEqual(decisions.map(reply => reply.status), [200, 200]);
  assert.equal((await restarted.http('/reads/' + original.seq + '/decision', { ...approvalRef, approve: false })).status, 409);
  await restarted.command('run');
  const firstLease = (await heartbeat(restarted)).jobs[0];
  assert.equal(firstLease.kind, 'personal_read');
  const unrelated = await send(restarted, '另外，合成切换话题香蕉编号九');
  await restarted.command('run');
  assert.equal((await getTurn(restarted, unrelated.seq)).activity.state, 'completed');
  assert.equal((await getTurn(restarted, original.seq)).activity.state, 'waiting_receipt');
  await providerRequest({ path: capturePath });
  await stop(restarted.child);

  const beforeBegin = await startApi('2026-12-02T08:01:11.000Z', restarted.port ?? 0);
  assert.deepEqual((await heartbeat(beforeBegin, secondToken)).jobs, []);
  const sameJob = (await heartbeat(beforeBegin)).jobs[0];
  assert.equal(sameJob.id, firstLease.id);
  assert.equal(sameJob.payload.dispatchKey, firstLease.payload.dispatchKey);
  assert.notEqual(sameJob.leaseToken, firstLease.leaseToken);
  const nodePath = '/jobs/' + sameJob.id;
  const begin = { leaseToken: sameJob.leaseToken, dispatchKey: sameJob.payload.dispatchKey, grantRevision: sameJob.payload.grantRevision };
  assert.equal((await nodePost(beforeBegin, nodePath + '/personal-read/begin', begin, secondToken)).status, 404);
  assert.equal((await nodePost(beforeBegin, nodePath + '/personal-read/begin', { ...begin, grantRevision: 9 })).status, 409);
  assert.equal((await nodePost(beforeBegin, nodePath + '/personal-read/begin', { ...begin, leaseToken: firstLease.leaseToken })).status, 409);
  const admission = json(await nodePost(beforeBegin, nodePath + '/personal-read/begin', begin)).data;
  assert.ok(admission.admissionId);
  assert.deepEqual(admission.selection, { kind: 'branch' });
  assert.equal(admission.root, project);
  await stop(beforeBegin.child);

  const afterBegin = await startApi('2026-12-02T08:01:23.000Z', beforeBegin.port ?? 0);
  assert.deepEqual((await heartbeat(afterBegin)).jobs, []);
  assert.deepEqual(json(await nodePost(afterBegin, nodePath + '/personal-read/begin', begin)).data, { state: 'unknown' });
  await afterBegin.command('tick');
  await afterBegin.command('run');
  assert.equal((await getTurn(afterBegin, original.seq)).activity.state, 'reconciling');
  const report = { leaseToken: sameJob.leaseToken, ok: true, result: {
    version: 2, dispatchKey: sameJob.payload.dispatchKey, grantRevision: 1,
    admissionId: admission.admissionId, outcome: { kind: 'ok', value: 'synthetic/branch' },
  } };
  const receipts = await Promise.all([1, 2].map(() => nodePost(afterBegin, nodePath + '/result', report)));
  for (const reply of receipts) assert.deepEqual(json(reply).data, { state: 'succeeded', receiptId: sameJob.id }, reply.body);
  const modified = { ...report, result: { ...report.result, outcome: { kind: 'ok', value: 'changed/branch' } } };
  assert.equal((await nodePost(afterBegin, nodePath + '/result', modified)).status, 409);
  assert.equal(await afterBegin.command('run'), true);
  const settled = await getTurn(afterBegin, original.seq);
  assert.equal(settled.taskId, original.taskId);
  assert.equal(settled.activity.state, 'completed');
  assert.equal(settled.readResult, 'synthetic/branch');
  assert.equal((await getTurn(afterBegin, unrelated.seq)).readResult, undefined);
  const background = json(await providerRequest({ path: capturePath })).find(call => call.messages.at(-1).content === originalQuestion);
  assert.deepEqual(background.tools, []);
  assert.equal(background.messages.length, 3);
  assert.ok(background.messages[1].content.includes('synthetic/branch'));
  assert.ok(!JSON.stringify(background.messages).includes(unrelated.question));
  const sourcePath = '/sources/personal_read/' + original.seq;
  assert.equal(json(await afterBegin.http(sourcePath)).data.content, 'synthetic/branch');
  const quote = await send(afterBegin, '合成引用已完成的分支回执', { quote: original.seq });
  await afterBegin.command('clock', { now: '2026-12-02T08:01:24.000Z' });
  // Accept a new request after the receipt became visible, including on the fixed test clock.
  const quoted = await send(afterBegin, '合成引用：分支读到了什么', { quote: original.seq });
  await afterBegin.command('run');
  await afterBegin.command('clock', { now: '2026-12-02T08:01:25.000Z' });
  await afterBegin.command('run');
  await afterBegin.command('clock', { now: '2026-12-02T08:01:27.000Z' });
  await afterBegin.command('run');
  // The first same-timestamp quote is intentionally fenced. It must finish retrying before the next chat.
  for (const now of ['2026-12-02T08:01:30.000Z', '2026-12-02T08:01:31.000Z']) {
    await afterBegin.command('clock', { now });
    await afterBegin.command('run');
  }
  assert.equal((await getTurn(afterBegin, quote.seq)).activity.state, 'failed');
  assert.equal((await getTurn(afterBegin, quoted.seq)).activity.state, 'completed');
  assert.equal((await afterBegin.http('/reads/' + original.seq + '/revoke', approvalRef)).status, 200);
  assert.equal((await afterBegin.http(sourcePath)).status, 404);
  assert.equal((await getTurn(afterBegin, original.seq)).readResult, undefined);
  assert.equal((await getTurn(afterBegin, quoted.seq)).answer, '');
  assert.equal(json(await nodePost(afterBegin, nodePath + '/result', report)).data.receiptId, sameJob.id);
  await afterBegin.command('run');
  assert.equal(await db.nodeJob.count({ where: { dispatchKey: sameJob.payload.dispatchKey } }), 1);
  assert.equal(await db.personalInbox.count({ where: { taskId: original.taskId, kind: 'device.receipt' } }), 1);
  t.diagnostic(JSON.stringify({ scenario: 'device admission and restart', seq: original.seq, taskId: original.taskId,
    dispatchKey: sameJob.payload.dispatchKey, jobId: sameJob.id, receiptId: sameJob.id, apiPids: [restarted.child.pid, beforeBegin.child.pid, afterBegin.child.pid] }));

  await heartbeat(afterBegin, secondToken);
  const choice = await send(afterBegin, '请读取 synthetic-project notes.md 从字节 3 开始读取 4 字节');
  await afterBegin.command('run');
  const choosing = await getTurn(afterBegin, choice.seq);
  assert.equal(choosing.activity.state, 'choosing');
  assert.deepEqual(new Set(choosing.deviceChoices.map(row => row.id)), new Set([location.id, secondary.id]));
  const choose = { waitId: choosing.activity.waitId, nodeId: node.id, locationId: location.id };
  assert.equal((await afterBegin.http('/reads/' + choice.seq + '/choose', { ...choose, waitId: 'wrong' })).status, 409);
  const choices = await Promise.all([1, 2].map(() => afterBegin.http('/reads/' + choice.seq + '/choose', choose)));
  assert.deepEqual(choices.map(reply => reply.status), [200, 200]);
  await afterBegin.command('run');
  const text = await getTurn(afterBegin, choice.seq);
  assert.deepEqual(text.grant.operation, { kind: 'text', path: 'notes.md', offset: 3, length: 4 });
  const textRef = { approvalId: text.grant.approvalId, grantRevision: text.grant.grantRevision };
  await db.agentNode.update({ where: { id: node.id }, data: { lastSeenAt: start } });
  assert.equal((await afterBegin.http('/reads/' + text.seq + '/decision', { ...textRef, approve: true })).status, 200);
  await afterBegin.command('run');
  assert.equal((await getTurn(afterBegin, text.seq)).activity.state, 'waiting_device');
  await heartbeat(afterBegin);
  await heartbeat(afterBegin);
  assert.equal(await db.personalInbox.count({ where: { taskId: text.taskId, kind: 'device.reconnected' } }), 1);
  await afterBegin.command('run');
  const textJob = (await heartbeat(afterBegin)).jobs[0];
  const textPath = '/jobs/' + textJob.id;
  const textBegin = { leaseToken: textJob.leaseToken, dispatchKey: textJob.payload.dispatchKey, grantRevision: 1 };
  await heartbeat(afterBegin, nodeToken, { allowedRoots: [roots + '/different-root'] });
  assert.equal(json(await nodePost(afterBegin, textPath + '/personal-read/begin', textBegin)).code, 'SHARED_ROOT_CHANGED');
  await heartbeat(afterBegin);
  const textAdmission = json(await nodePost(afterBegin, textPath + '/personal-read/begin', textBegin)).data;
  assert.deepEqual(textAdmission.selection, { kind: 'text', path: 'notes.md', offset: 3, length: 4 });
  assert.equal((await afterBegin.http('/reads/' + text.seq + '/revoke', textRef)).status, 200);
  await afterBegin.command('run');
  const reconciling = await getTurn(afterBegin, text.seq);
  assert.equal(reconciling.activity.state, 'reconciling');
  const finishPath = '/reads/' + text.seq + '/finish';
  assert.equal((await afterBegin.http(finishPath, { expectedRevision: reconciling.activity.revision + 1 })).status, 409);
  for (const _ of [1, 2]) {
    const closed = await afterBegin.http(finishPath, { expectedRevision: reconciling.activity.revision });
    assert.equal(closed.status, 200, closed.body);
    assert.equal(json(closed).data.activity.reasonCode, 'RECONCILIATION_CLOSED');
  }
  const late = await nodePost(afterBegin, textPath + '/result', {
    leaseToken: textJob.leaseToken, ok: true, result: { version: 2, dispatchKey: textJob.payload.dispatchKey,
      grantRevision: 1, admissionId: textAdmission.admissionId, outcome: { kind: 'ok', value: 'abcd' } },
  });
  assert.deepEqual(json(late).data, { state: 'succeeded', receiptId: textJob.id }, late.body);
  await afterBegin.command('run');
  assert.equal((await getTurn(afterBegin, text.seq)).answer, '');
  assert.equal((await getTurn(afterBegin, text.seq)).activity.state, 'cancelled');
  assert.equal((await afterBegin.http('/sources/personal_read/' + text.seq)).status, 404);
  assert.equal((await db.nodeJob.findUnique({ where: { id: textJob.id } })).resultJson, null);
  t.diagnostic(JSON.stringify({ scenario: 'text scope, reconnect, revoke and late result', seq: text.seq, taskId: text.taskId, jobId: textJob.id }));

  const expiring = await send(afterBegin, '请查 synthetic-project 当前 Git 分支');
  await afterBegin.command('run');
  const expiringChoice = await getTurn(afterBegin, expiring.seq);
  await afterBegin.http('/reads/' + expiring.seq + '/choose', { ...choose, waitId: expiringChoice.activity.waitId });
  await afterBegin.command('run');
  const expiringGrant = (await getTurn(afterBegin, expiring.seq)).grant;
  await afterBegin.command('clock', { now: '2026-12-02T08:03:00.000Z' });
  const expired = await afterBegin.http('/reads/' + expiring.seq + '/decision', {
    approvalId: expiringGrant.approvalId, grantRevision: expiringGrant.grantRevision, approve: true,
  });
  assert.equal(expired.status, 409);
  assert.equal(json(expired).code, 'PERSONAL_APPROVAL_EXPIRED');
  await afterBegin.command('run');
  assert.equal((await getTurn(afterBegin, expiring.seq)).activity.reasonCode, 'GRANT_EXPIRED');

  const recurring = await afterBegin.http('/schedules', { requestKey: randomUUID(), firstAt: '2026-12-02T08:04:00.000Z',
    timeZone: 'UTC', repeat: { unit: 'day', step: 1 }, intent: { kind: 'check', question: '合成无需动作' },
  });
  assert.equal(recurring.status, 200, recurring.body);
  const scheduleId = json(recurring).data.id;
  await stop(afterBegin.child);
  const recurringApi = await startApi('2026-12-04T08:04:01.000Z', afterBegin.port ?? 0);
  assert.equal((await recurringApi.command('tick')).due, 1);
  assert.equal((await recurringApi.command('tick')).due, 0);
  const recurringRows = json(await recurringApi.http('/')).data.rows.length;
  assert.equal(await recurringApi.command('run'), true);
  assert.equal(json(await recurringApi.http('/')).data.rows.length, recurringRows);
  const recurringTask = await db.personalRuntimeTask.findFirst({ where: { scheduleId } });
  assert.equal(recurringTask.reasonCode, 'NO_CHANGE');
  assert.equal(recurringTask.originSeq, null);
  const scheduleRow = json(await recurringApi.http('/schedules')).data.find(item => item.id === scheduleId);
  assert.equal(scheduleRow.lastDueAt, '2026-12-04T08:04:00.000Z');
  assert.equal(scheduleRow.nextDueAt, '2026-12-05T08:04:00.000Z');
  assert.equal((await recurringApi.http('/schedules/' + scheduleId + '/cancel', { expectedRevision: scheduleRow.revision })).status, 200);
  await recurringApi.command('clock', { now: '2026-12-05T08:04:01.000Z' });
  assert.equal((await recurringApi.command('tick')).due, 0);
  t.diagnostic(JSON.stringify({ scenario: 'recurring schedule after restart', scheduleId, taskId: recurringTask.id,
    lastDueAt: scheduleRow.lastDueAt, nextDueAt: scheduleRow.nextDueAt }));
  const notifyCheck = await recurringApi.http('/schedules', { requestKey: randomUUID(), firstAt: '2026-12-05T08:04:01.000Z',
    timeZone: 'UTC', repeat: null, intent: { kind: 'check', question: '合成需要提醒' } });
  assert.equal(notifyCheck.status, 200, notifyCheck.body);
  assert.equal((await recurringApi.command('tick')).due, 1);
  assert.equal(await recurringApi.command('run'), true);
  assert.equal(json(await recurringApi.http('/')).data.rows.at(-1).answer, '合成检查通知');

  await heartbeat(recurringApi);
  const scheduledRead = await recurringApi.http('/schedules', { requestKey: randomUUID(), firstAt: '2026-12-05T08:04:01.000Z',
    timeZone: 'UTC', repeat: { unit: 'day', step: 1 }, intent: { kind: 'check', question: '请查 synthetic-project 当前 Git 分支' } });
  assert.equal(scheduledRead.status, 200, scheduledRead.body);
  const rule = json(scheduledRead).data;
  assert.equal((await recurringApi.command('tick')).due, 1);
  await recurringApi.command('run');
  const occurrence = await db.personalRuntimeTask.findFirst({ where: { scheduleId: rule.id } });
  const scheduledTurn = await getTurn(recurringApi, occurrence.originSeq);
  assert.equal(scheduledTurn.activity.state, 'awaiting_approval');
  assert.deepEqual((await heartbeat(recurringApi)).jobs, []);
  assert.equal((await recurringApi.http('/reads/' + scheduledTurn.seq + '/decision', {
    approvalId: scheduledTurn.grant.approvalId, grantRevision: scheduledTurn.grant.grantRevision, approve: true,
  })).status, 200);
  await recurringApi.command('run');
  const scheduledJob = (await heartbeat(recurringApi)).jobs[0];
  assert.equal((await recurringApi.http('/schedules/' + rule.id + '/cancel', { expectedRevision: rule.revision })).status, 200);
  const noAdmission = await nodePost(recurringApi, '/jobs/' + scheduledJob.id + '/personal-read/begin', {
    leaseToken: scheduledJob.leaseToken, dispatchKey: scheduledJob.payload.dispatchKey, grantRevision: 1,
  });
  assert.equal(noAdmission.status, 409);
  await recurringApi.command('tick');
  await recurringApi.command('run');
  assert.equal((await getTurn(recurringApi, scheduledTurn.seq)).activity.state, 'cancelled');
  assert.equal((await db.nodeJob.findUnique({ where: { id: scheduledJob.id } })).personalAdmissionId, null);

  const foreign = await db.personalTimeline.create({
    data: { ownerId: 'synthetic-other-owner', workspaceId: 'synthetic-other-workspace' },
  });
  const oversized = '甲'.repeat(7000);
  const budgetAt = '2026-12-05T08:04:02.000Z';
  await recurringApi.command('clock', { now: budgetAt });
  const long = await send(recurringApi, oversized);
  await recurringApi.command('run');
  const foreignTurn = await db.personalTurn.create({ data: {
    timelineId: foreign.id, requestKey: randomUUID(), question: '合成禁止跨线内容',
    answer: '合成另一条线的回复', kind: 'chat', status: 'completed', topic: '', inputHash: 'synthetic',
    updatedAt: budgetAt, createdAt: budgetAt,
  } });
  assert.equal((await recurringApi.http('/turns/' + foreignTurn.seq)).status, 404);
  const budgetQuestion = `[personal-e2e:${marker}] 合成上下文预算检查`;
  await recurringApi.command('clock', { now: '2026-12-05T08:04:03.000Z' });
  await send(recurringApi, budgetQuestion);
  await recurringApi.command('run');
  const budgetPayload = json(await providerRequest({ path: capturePath })).find(call => call.stream && call.messages.at(-1).content === budgetQuestion);
  const serialized = JSON.stringify(budgetPayload.messages);
  assert.ok(!serialized.includes(oversized) && !serialized.includes(foreignTurn.question));
  const excerpt = budgetPayload.messages.slice(1, -1).map(message => JSON.parse(message.content)).find(row => row.seq === long.seq);
  assert.equal(excerpt.clipped, true);
  t.diagnostic(JSON.stringify({ scenario: 'bounded recent originals and timeline isolation', clippedSeq: long.seq }));
  // This request is consumed by the same timer started from the production index.
  await recurringApi.command('worker');
  const timedQuestion = await send(recurringApi, '合成自动 worker 入口');
  let timedTurn;
  for (let index = 0; index < 60; index++) {
    timedTurn = await getTurn(recurringApi, timedQuestion.seq);
    if (timedTurn.activity.state === 'completed') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(timedTurn.activity.state, 'completed');
  assert.match(timedTurn.answer, /Mock 模型回复/);
  t.diagnostic(JSON.stringify({ transport: socketless ? 'ipc' : 'loopback', taskId, seq, eventId: first.event.id, leaseEpochs: runs.map(run => run.leaseEpoch) }));
});

async function eventually(query, matches) {
  for (let i = 0; i < 150; i++) {
    const value = await query();
    if (matches(value)) return value;
    await delay(100);
  }
  assert.fail('Fixture condition did not become true');
}

test('normal startup migrates the workspace and a bound desktop forwards V2 writes only to the authority', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dovun-personal-startup-'));
  const children = [];
  const clients = [];
  const home = join(directory, 'home');
  await mkdir(home);
  t.after(async () => {
    await Promise.all(children.map(stop));
    await Promise.all(clients.map(client => client.$disconnect()));
    await rm(directory, { recursive: true, force: true });
  });
  const hubPort = Number(process.env.PERSONAL_FIXTURE_HUB_PORT ?? 32971);
  const replicaPort = Number(process.env.PERSONAL_FIXTURE_REPLICA_PORT ?? 32972);
  assert.ok([hubPort, replicaPort].every(port => Number.isInteger(port) && port >= 1024 && port <= 65535));
  assert.notEqual(hubPort, replicaPort);
  const hubOrigin = 'http://127.0.0.1:' + hubPort;
  const hash = value => createHash('sha256').update(value).digest('hex');

  async function startApp(label, port, hub) {
    const root = join(directory, label);
    const databaseUrl = 'file:' + join(root, 'dovun.db');
    await mkdir(root, { recursive: true });
    const isolated = {
      HOME: home, USERPROFILE: home, DOVUN_DATA_DIR: root, DATABASE_URL: databaseUrl, PORT: String(port),
      DOVUN_BIND_HOST: '127.0.0.1', AGENT_WORKSPACE_ROOT: root, KNOWLEDGE_STORAGE_ROOT: join(root, 'blobs'),
      DOVUN_RUNNER_DIR: join(root, 'runner'), DOVUN_OWNER_KEY: 'synthetic-owner-' + randomUUID(),
      ...(hub ? { DOVUN_PACKAGED: '1', PERSONAL_FIXTURE_HUB: hubOrigin } : { DOVUN_SERVER_MODE: '1', DOVUN_PUBLIC_URL: hubOrigin }),
    };
    const child = spawn(process.execPath, [
      ...(socketless ? ['--import', './e2e/personal-startup-ipc.mjs'] : []),
      '--import', 'tsx', 'server/src/index.ts',
    ], { env: { ...env, ...isolated }, stdio: ['pipe', 'pipe', 'inherit', 'ipc'] });
    children.push(child);
    let localOutput = '';
    const ready = socketless ? message(child, value => value.listening, 20_000) : new Promise((resolve, reject) => {
      child.once('exit', code => reject(new Error('Startup exited: ' + code)));
      child.stdout.on('data', chunk => {
        localOutput += chunk.toString();
        if (localOutput.includes('API listening on http://127.0.0.1:' + port)) resolve();
      });
    });
    if (socketless) child.stdout.resume();
    if (hub && socketless) child.on('message', async value => {
      if (value.fetchId === undefined) return;
      try {
        const data = await hub.dispatch(value.request);
        if (child.connected) child.send({ fetchResult: value.fetchId, data });
      } catch (error) {
        if (child.connected) child.send({ fetchResult: value.fetchId, error: String(error) });
      }
    });
    await ready;
    const db = new PrismaClient({ datasourceUrl: databaseUrl + '?connection_limit=1' });
    clients.push(db);
    const session = randomUUID();
    const csrf = hash('csrf:' + session);
    await db.localSession.create({ data: {
      id: session, tokenHash: hash(session), csrfHash: hash(csrf),
      expiresAt: '2099-01-01T00:00:00.000Z', createdAt: new Date().toISOString(),
    } });
    let next = 0;
    async function dispatch(request) {
      if (!socketless) {
        const response = await fetch('http://127.0.0.1:' + port + request.path, request);
        return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
      }
      const id = ++next;
      const response = message(child, value => value.id === id);
      child.send({ id, request });
      const { data, error } = await response;
      if (error) throw new Error(error);
      return data;
    }
    async function http(path, body, headers = {}) {
      const response = await dispatch({
        path, method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
        headers: { cookie: 'dovun_session=' + session, 'x-csrf-token': csrf, 'content-type': 'application/json',
          'x-dovun-personal-contract': '2', ...headers },
      });
      return { status: response.status, ...JSON.parse(response.body) };
    }
    return { db, child, dispatch, http };
  }

  const first = await startApp('hub', hubPort);
  const empty = await first.http('/api/personal', undefined, { 'x-dovun-personal-contract': '' });
  assert.equal(empty.status, 200, empty.code);
  assert.equal(empty.data.contractVersion, 2);
  assert.deepEqual(empty.data.rows, []);
  const { timelineId } = empty.data;
  const line = await first.db.personalTimeline.findUniqueOrThrow({ where: { id: timelineId } });
  const schedule = { requestKey: randomUUID(), firstAt: new Date().toISOString(), timeZone: 'UTC', repeat: null,
    intent: { kind: 'remind', text: '正常启动的一次提醒' } };
  const added = await first.http('/api/personal/schedules?line=' + timelineId, schedule);
  assert.equal(added.status, 200, added.code);
  await eventually(() => first.http('/api/personal/schedules'), reply => reply.data[0].status === 'completed');
  const finished = await eventually(() => first.http('/api/personal'), reply => reply.data.rows.length === 1);
  assert.equal(finished.data.rows[0].answer, schedule.intent.text);
  await stop(first.child);

  // The cutover adds no columns. Seed the exact pre-cutover schema and its
  // migration history so the normal startup runs Prisma deploy on old rows.
  const stamp = '2026-12-01T08:00:00.000Z';
  const legacy = { timelineId, inputHash: 'legacy', topic: '', createdAt: stamp, updatedAt: stamp };
  const oldTurns = await first.db.$transaction(async tx => {
    await tx.$executeRaw`DELETE FROM _prisma_migrations WHERE migration_name = '20261202040000_personal_v2_only'`;
    await tx.personalRuntimeAuthority.update({ where: { workspaceId: line.workspaceId }, data: { contractVersion: 1 } });
    const chat = await tx.personalTurn.create({ data: {
      ...legacy, requestKey: randomUUID(), kind: 'chat', question: '历史原话', status: 'completed', answer: '历史答复',
    } });
    const running = await tx.personalTurn.create({ data: {
      ...legacy, requestKey: randomUUID(), kind: 'chat', question: '未结束的历史请求', status: 'running', answer: '已收到半句',
    } });
    const grant = { timelineId, nodeId: 'old-node', locationId: 'old-location', tokenHash: hash('fixture'),
      projectRoot: '/synthetic/old', selection: JSON.stringify({ operation: { kind: 'branch' }, nodeName: '旧电脑', projectName: '旧项目' }),
      expiresAt: stamp };
    const received = await tx.personalTurn.create({ data: {
      ...legacy, requestKey: randomUUID(), kind: 'device', question: '已收到的旧读取', status: 'completed', answer: 'legacy/branch',
    } });
    await tx.personalDeviceRead.create({ data: { ...grant, seq: received.seq, status: 'completed' } });
    const dispatched = await tx.personalTurn.create({ data: {
      ...legacy, requestKey: randomUUID(), kind: 'device', question: '已派的旧读取', status: 'pending',
    } });
    await tx.personalDeviceRead.create({ data: { ...grant, seq: dispatched.seq, status: 'dispatched' } });
    return { chat, running, received, dispatched };
  });

  const hub = await startApp('hub', hubPort);
  const migrated = await hub.http('/api/personal');
  assert.equal(migrated.data.timelineId, timelineId);
  assert.equal(migrated.data.contractVersion, 2);
  const turnAt = seq => hub.http('/api/personal/turns/' + seq).then(reply => reply.data);
  const chat = await turnAt(oldTurns.chat.seq);
  assert.equal(chat.answer, oldTurns.chat.answer);
  assert.equal(chat.createdAt, stamp);
  const running = await turnAt(oldTurns.running.seq);
  assert.equal(running.status, 'failed');
  assert.equal(running.answer, oldTurns.running.answer);
  assert.equal((await hub.http('/api/personal/sources/personal_read/' + oldTurns.received.seq)).data.content, 'legacy/branch');
  const unknown = await turnAt(oldTurns.dispatched.seq);
  assert.equal(unknown.grant.status, 'unknown');
  assert.match(unknown.error, /执行结果未知/);
  assert.equal(await hub.db.nodeJob.count(), 0);
  assert.equal(await hub.db.personalInbox.count(), 1);
  await stop(hub.child);

  const again = await startApp('hub', hubPort);
  assert.deepEqual((await again.http('/api/personal/turns/' + unknown.seq)).data, unknown);
  assert.equal(await again.db.personalInbox.count(), 1);
  const paired = await again.http('/api/v1/sync/devices', { name: '合成桌面副本' });
  assert.equal(paired.status, 200, paired.code);
  const replicaRoot = join(directory, 'replica');
  await mkdir(replicaRoot);
  await writeFile(join(replicaRoot, 'sync-device.json'), JSON.stringify({
    url: hubOrigin, workspaceId: line.workspaceId, token: paired.data.token,
  }), { mode: 0o600 });
  const replica = await startApp('replica', replicaPort, again);
  const relay = '/api/personal/schedules?line=' + timelineId;
  const fromReplica = { ...schedule, requestKey: randomUUID(), firstAt: new Date().toISOString(),
    intent: { kind: 'remind', text: '绑定桌面发往权威端' } };
  assert.equal((await replica.http(relay, fromReplica, { 'x-csrf-token': 'invalid' })).status, 403);
  assert.equal((await again.http('/api/v1/sync/relay' + relay, fromReplica, { authorization: 'Bearer synthetic-invalid' })).status, 401);
  assert.equal((await replica.http(relay, fromReplica, { 'x-dovun-personal-contract': '1' })).code, 'PERSONAL_CONTRACT_MISMATCH');
  assert.equal((await replica.http('/api/personal/schedules?line=wrong-timeline', fromReplica)).code, 'SCOPE_CHANGED');
  const forwarded = await replica.http(relay, fromReplica, { 'x-dovun-workspace-id': 'forged' });
  assert.equal(forwarded.status, 200, forwarded.code);
  assert.equal((await replica.http(relay, fromReplica)).data.id, forwarded.data.id);
  await eventually(() => again.http('/api/personal/schedules'), reply => reply.data.find(row => row.id === forwarded.data.id)?.status === 'completed');
  const visible = await eventually(() => replica.http('/api/personal'), reply => reply.data?.rows.some(row => row.answer === fromReplica.intent.text));
  assert.equal(visible.data.rows.filter(row => row.answer === fromReplica.intent.text).length, 1);
  assert.equal(await again.db.personalSchedule.count({ where: { requestKey: fromReplica.requestKey } }), 1);
  assert.equal(await replica.db.personalTimeline.count(), 0);
  assert.equal(await replica.db.personalSchedule.count(), 0);
  assert.equal(await replica.db.personalInbox.count(), 0);
  assert.equal(await replica.db.nodeJob.count(), 0);
  t.diagnostic('Normal index.ts boot, migration and restart; bound route exercised through both Express applications (' + (socketless ? 'IPC' : 'localhost') + ')');
});
