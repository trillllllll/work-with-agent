import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { invokeHttp } from './personal-runtime-transport.mjs';

const start = '2026-12-02T08:00:00.000Z';
const resumeAt = '2026-12-02T08:00:02.000Z';
const socketless = process.env.PERSONAL_FIXTURE_TRANSPORT === 'ipc';
const env = Object.fromEntries(['PATH', 'PRISMA_SCHEMA_ENGINE_BINARY', 'PRISMA_QUERY_ENGINE_LIBRARY']
  .flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));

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

test('personal HTTP acceptance survives a process exit and records the resumed provider payload', { timeout: 40_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dovun-personal-api-'));
  const databaseUrl = `file:${join(directory, 'fixture.db')}`;
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  t.after(async () => {
    await db.$disconnect();
    await rm(directory, { recursive: true, force: true });
  });
  const migrate = spawn(process.execPath, ['--import', 'tsx', 'server/src/db-migrate.ts'], {
    env: { ...env, DATABASE_URL: databaseUrl, DOVUN_DATA_DIR: directory }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  assert.deepEqual(await once(migrate, 'exit'), [0, null]);

  let providerOrigin;
  let providerRequest;
  if (socketless) {
    process.env.MOCK_OPENAI_PERSONAL_CAPTURE = '1';
    const { mockOpenAIHandler } = await import('./mock-openai.mjs');
    providerOrigin = 'http://127.0.0.1:1';
    providerRequest = request => invokeHttp(mockOpenAIHandler, request);
  } else {
    const mock = launch('e2e/mock-openai.mjs', { MOCK_OPENAI_PERSONAL_CAPTURE: '1' });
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
      DOVUN_DATA_DIR: directory, DATABASE_URL: databaseUrl, PERSONAL_FIXTURE_PROVIDER: providerOrigin,
      PERSONAL_FIXTURE_SESSION: session, PERSONAL_FIXTURE_CLOCK: now, PERSONAL_FIXTURE_PORT: String(portToReuse),
    }, true);
    t.after(() => stop(child));
    if (socketless) child.on('message', async value => {
      if (value.fetchId === undefined) return;
      const data = await providerRequest(value.request);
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
        path: `/api/personal${path}?line=${line}`, method: body ? 'POST' : 'GET',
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
  const input = { requestKey: randomUUID(), question };
  assert.equal((await api.http('/', undefined, { cookie: '' })).status, 401);
  assert.equal((await api.http('/send', input, { 'x-csrf-token': 'invalid' })).status, 403);
  const wrong = await api.http('/send', input, { 'x-dovun-personal-contract': '1' });
  assert.equal(wrong.status, 409);
  assert.equal(json(wrong).code, 'PERSONAL_CONTRACT_MISMATCH');
  const accepted = await api.http('/send', input);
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
  assert.equal(json(await restarted.http('/')).data.rows.length, 1);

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
  assert.equal(json(await restarted.http('/originals')).data.rows[0].answer, '');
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
  assert.equal(list.rows.length, 2);
  assert.equal(list.rows[1].answer, '合成提醒');
  assert.equal(json(await restarted.http('/schedules')).data[0].status, 'completed');
  t.diagnostic(JSON.stringify({ transport: socketless ? 'ipc' : 'loopback', taskId, seq, eventId: first.event.id, leaseEpochs: runs.map(run => run.leaseEpoch) }));
});
