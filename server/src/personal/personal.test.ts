import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { realpath, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { beforeAll, expect, it, vi } from 'vitest';
import { SettingsService } from '../application/settings.js';
import { app } from '../app.js';
import { AgentService, ModelAdapter, type ModelMessage } from '../agent.js';
import { prisma, personalStore as db } from '../infrastructure/prisma.js';
import { searchWorkspace } from '../agent/workspace-search.js';
import { pendingDirectories } from '../application/harness-directories.js';
import { executePersonalRead, LEGACY_PERSONAL_READ } from '../node-agent/personal-read.js';
import { DIRECTORY_FEATURE } from '../node-agent/directory-protocol.js';
import { readFacts, sharedPrompt } from './facts.js';
import { now, timelineFor } from './store.js';
import { resolveAssistantSource } from '../agent/assistant-sources.js';
import { personalIntegration, personalWorkerScopes } from './runtime/integration.js';
import { runPersonalWork } from './runtime/worker.js';
import { previewPersonalContext } from './context/production.js';
import { contextFromRequest } from '../agent/chat-context.js';
import { assemblePreviewMessages } from '../agent/assemble.js';

// Exercise the mounted HTTP application, including cookie, CSRF, JSON parsing
// and Node authentication, without a listening socket or a real account.
const session = randomUUID();
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const headers = { cookie: 'dovun_session=' + session, 'x-csrf-token': hash('csrf:' + session), 'x-dovun-personal-contract': '2' };
async function http(path: string, body?: unknown, auth: Record<string, string> = headers) {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = body === undefined ? 'GET' : 'POST';
  req.url = path;
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  req.headers = {
    host: 'localhost:3016',
    ...auth,
    ...(bytes ? { 'content-type': 'application/json', 'content-length': String(bytes.length) } : {}),
  };
  if (bytes) req.push(bytes);
  req.push(null);
  const res = new ServerResponse(req);
  return new Promise<{ status: number; data: any; code?: string }>((resolve, reject) => {
    res.end = ((chunk: Buffer | string) => {
      try {
        resolve({ status: res.statusCode, ...JSON.parse(String(chunk)) });
      } catch (e) {
        reject(e);
      }
      return res;
    }) as typeof res.end;
    app(req, res);
  });
}

beforeAll(async () => {
  await db.localSession.create({
    data: {
      id: session,
      tokenHash: hash(session),
      csrfHash: hash(headers['x-csrf-token']),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      createdAt: now(),
    },
  });
});

async function workPersonal() {
  const [scope] = await personalWorkerScopes();
  return runPersonalWork(personalIntegration.runtime, scope, personalIntegration.process, 5_000);
}

const turnAt = (seq: number) => http('/api/personal/turns/' + seq);
async function fact(body: unknown) {
  const accepted = await http('/api/personal/facts', body);
  if (accepted.status !== 200 || accepted.data.status !== 'running') return accepted;
  expect(await workPersonal()).toBe(true);
  return turnAt(accepted.data.seq);
}

async function preview(question: string) {
  const [scope] = await personalWorkerScopes();
  return db.$transaction(tx => previewPersonalContext(tx, scope, question, now()));
}

it('advertises V2 on the normal routes and deduplicates accepted work without blocking another chat', async () => {
  expect((await http('/api/personal', undefined, {})).status).toBe(401);
  const [a, b] = await Promise.all([http('/api/personal'), http('/api/personal')]);
  expect(a.data.timelineId).toBe(b.data.timelineId);
  expect(a.data.contractVersion).toBe(2);
  const body = { requestKey: randomUUID(), question: 'Synth A' };
  const url = '/api/personal/send?line=' + a.data.timelineId;
  expect((await http(url, body, { cookie: headers.cookie })).status).toBe(403);
  expect((await http(url, body, { ...headers, 'x-dovun-personal-contract': '1' })).code).toBe('PERSONAL_CONTRACT_MISMATCH');
  const first = await http(url, body);
  expect(first.status).toBe(200);
  expect(first.data.activity.state).toBe('queued');
  expect((await http(url, body)).data.seq).toBe(first.data.seq);
  expect((await http(url, { ...body, question: 'different' })).code).toBe('IDEMPOTENCY_CONFLICT');
  const second = await http(url, { ...body, requestKey: randomUUID(), question: 'Synth B' });
  expect(second.status).toBe(200);
  expect(second.data.seq).toBeGreaterThan(first.data.seq);
  expect((await http('/api/personal/send?line=other', body)).status).toBe(409);
  const model = mockPersonal(async function* () { yield { text: 'synthetic result' }; });
  try {
    expect(await workPersonal()).toBe(true);
    expect(await workPersonal()).toBe(true);
    expect(await workPersonal()).toBe(false);
    expect((await turnAt(first.data.seq)).data).toMatchObject({ status: 'completed', answer: 'synthetic result' });
    expect((await turnAt(second.data.seq)).data).toMatchObject({ status: 'completed', answer: 'synthetic result' });
    expect(model).toHaveBeenCalledTimes(2);
  } finally {
    model.mockRestore();
  }
});

function mockPersonal(stream: Awaited<ReturnType<ModelAdapter['personalTurn']>>['stream']) {
  return vi.spyOn(ModelAdapter.prototype, 'personalTurn').mockResolvedValue({ contextWindow: null, decide: async () => ({ kind: 'chat' }), stream });
}

it('scopes current facts and versions and retracts shared facts from actual prompts', async () => {
  const line = await timelineFor('local-owner');
  const other = await db.personalTimeline.create({
    data: { ownerId: 'local-owner', workspaceId: randomUUID() },
  });
  const content = 'synth-fact-' + randomUUID();
  const body = {
    requestKey: randomUUID(),
    action: 'remember' as const,
    content,
    audiences: ['work'] as ('work' | 'study')[],
  };
  const added = await http('/api/personal/facts', body);
  expect(added.status).toBe(200);
  expect((await http('/api/personal/facts', body)).data.seq).toBe(added.data.seq);
  expect(await workPersonal()).toBe(true);
  const [savedFact] = await readFacts(line.id, 'work', content);
  expect(await readFacts(other.id, 'work', content)).toEqual([]);
  expect(await readFacts(line.id, 'study', content)).toEqual([]);
  for (const path of [
    '/api/v1/assistant/sources/memory/' + savedFact.id + '?revision=1',
    '/api/v1/knowledge/memories/' + savedFact.id,
  ]) {
    expect((await http(path)).status).toBe(404);
  }
  for (const path of [
    '/api/v1/knowledge/memories?status=all',
    '/api/v1/knowledge/search?q=' + content + '&includeHistory=true',
    '/api/conversations',
  ]) {
    expect(JSON.stringify((await http(path)).data)).not.toContain(content);
  }
  expect(
    (await searchWorkspace({ q: content, types: ['memory'] }, contextFromRequest({}))).items,
  ).toHaveLength(0);
  const workspace = await db.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' } });
  try {
    await db.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: other.workspaceId } });
    expect((await http('/api/personal')).data.timelineId).toBe(other.id);
    expect((await http('/api/personal/originals/' + added.data.seq)).status).toBe(404);
    expect((await http('/api/personal/facts?line=' + line.id, body)).status).toBe(409);
    expect(await sharedPrompt('work')).not.toContain(content);
    expect((await http('/api/personal/facts/' + savedFact.id + '/versions')).status).toBe(404);
  } finally {
    await db.syncWorkspace.update({
      where: { id: 'workspace' },
      data: { workspaceId: workspace.workspaceId },
    });
  }
  expect(await prisma.memory.findUnique({ where: { id: savedFact.id } })).toBeNull();
  expect(
    await prisma.memoryVersion.findUnique({
      where: { memoryId_revision: { memoryId: savedFact.id, revision: 1 } },
    }),
  ).toBeNull();
  await expect(resolveAssistantSource('memory', savedFact.id, 1)).rejects.toThrow();
  const calls: string[] = [];
  const spy = vi.spyOn(ModelAdapter.prototype, 'stream').mockImplementation(async function* (messages) {
    calls.push(JSON.stringify(messages));
    yield { text: 'synthetic derived ' + content };
  });
  const agent = new AgentService();
  const requestKey = randomUUID();
  try {
    await agent.chat({ identityId: 'work', message: 'synthetic', requestKey });
  } finally {
    spy.mockRestore();
  }
  expect(calls[0]).toContain(content);
  const run = await db.agentRun.findUniqueOrThrow({ where: { requestKey } });
  expect(
    (JSON.parse(run.modelMessagesJson) as Array<{ role: string; content: string }>)
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join(''),
  ).not.toContain(content);
  expect(
    (await db.autoMemoryTurn.findUniqueOrThrow({ where: { id: run.sourceUserMessageId } })).status,
  ).not.toBe('completed');
  const prompt = async (identityId: 'work' | 'study') =>
    JSON.stringify(
      await assemblePreviewMessages({
        conversationId: null,
        identityId,
        context: { ...contextFromRequest({}), identityId },
        skills: [],
        userText: 'Synth',
      }),
    );
  expect(await prompt('work')).toContain(content);
  expect(await prompt('study')).not.toContain(content);
  const revised = {
    ...body,
    requestKey: randomUUID(),
    action: 'correct',
    revision: 1,
    memoryId: savedFact.id,
    content: 'revised-' + content,
    audiences: ['study'],
  };
  expect((await fact(revised)).status).toBe(200);
  expect(await prompt('work')).not.toContain(content);
  expect(await prompt('study')).toContain(revised.content);
  const retired = await fact({
    ...revised,
    action: 'retire',
    revision: 2,
    requestKey: randomUUID(),
  });
  expect(retired.data.answer).toContain('退役');
  expect(await sharedPrompt('study')).not.toContain(content);
  const replay = await assemblePreviewMessages({
    conversationId: run.conversationId,
    identityId: 'work',
    context: contextFromRequest({}),
    userText: 'continue',
    skills: [],
  });
  expect(JSON.stringify(replay)).not.toContain(content);
  // Simulate the process recovering this real run snapshot after the grant changed.
  await db.agentRun.update({ where: { id: run.id }, data: { state: 'paused', pauseReason: 'interrupted' } });
  const resumed = vi.spyOn(ModelAdapter.prototype, 'stream').mockImplementation(async function* () {
    yield { text: 'unexpected' };
  });
  try {
    await agent.resume(run.id);
    await vi.waitFor(async () =>
      expect((await db.agentRun.findUniqueOrThrow({ where: { id: run.id } })).state).toBe('failed'),
    );
    expect(resumed).not.toHaveBeenCalled();
  } finally {
    resumed.mockRestore();
  }
  expect(JSON.stringify(await preview('继续'))).not.toContain(content);
  expect(await db.memoryVersion.count({ where: { memoryId: savedFact.id } })).toBe(3);
  expect(
    (await http('/api/personal/facts/' + savedFact.id + '/versions')).data.map(
      (v: { revision: number }) => v.revision,
    ),
  ).toEqual([3, 2, 1]);
});

it('reads bounded windows and indexed originals with thousands of pre-existing messages', async () => {
  const { id } = await timelineFor('local-owner');
  const label = randomUUID();
  const topic = 'synthetic-' + label;
  await db.$executeRaw`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO PersonalTurn(timelineId,requestKey,inputHash,kind,topic,question,answer,status,createdAt,updatedAt)
    SELECT ${id},${label}||i,'hash','chat',${topic},'sample-'||i,'reply-'||i,'completed','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z' FROM n`;
  const first = await db.personalTurn.findUniqueOrThrow({
    where: { timelineId_requestKey: { timelineId: id, requestKey: label + '1' } },
  });
  await db.personalTopicState.create({
    data: { timelineId: id, topic, firstSeq: first.seq, sourceSeq: first.seq + 4999, summary: 'sample' },
  });
  await db.$executeRaw`INSERT OR IGNORE INTO PersonalTerm(timelineId,seq,token) SELECT timelineId,seq,'sam' FROM PersonalTurn WHERE timelineId=${id} AND kind='chat'`;
  const plans: string[] = [];
  const reads: Array<{ query: string; params: string }> = [];
  let capture = true;
  db.$on('query', (event) => {
    if (capture && /SELECT.*Personal(Turn|Term|TopicState)/is.test(event.query)) reads.push(event);
  });
  const latest = await http('/api/personal');
  expect(latest.data.rows).toHaveLength(40);
  const previous = await http('/api/personal?before=' + latest.data.rows[0].seq);
  expect(previous.data.rows.at(-1).seq).toBeLessThan(latest.data.rows[0].seq);
  const miss = await http('/api/personal/originals?q=sample-missing&from=2025-01-01T00:00:00Z');
  expect(miss.data.rows).toHaveLength(0);
  expect(miss.data.before).toBeGreaterThan(first.seq);
  const hit = await http('/api/personal/originals?q=sample-1&before=' + (first.seq + 1));
  expect(hit.data.rows[0].seq).toBe(first.seq);
  expect((await http('/api/personal/originals?q=' + encodeURIComponent('🦦'))).data.rows).toEqual([]);
  const timeRange = '/api/personal/originals?from=2025-01-01T00:00:00Z&until=2026-02-01T00:00:00Z';
  const initial = (await http(timeRange)).data;
  expect(initial.rows).toHaveLength(20);
  const older = (await http(timeRange + '&before=' + initial.before)).data;
  expect(older.rows[0].seq).toBe(initial.rows[19].seq - 1);
  const preview = await http('/api/personal/preview', { question: 'continue ' + topic });
  expect(preview.status).toBe(200);
  expect(preview.data.messages).toBeGreaterThan(2);
  expect(preview.data.messages).toBeLessThanOrEqual(26);
  const model = mockPersonal(async function* () { yield { text: 'hello' }; });
  try {
    const sent = await http('/api/personal/send', { requestKey: randomUUID(), question: 'topic ' + label });
    expect(await workPersonal()).toBe(true);
    expect((await turnAt(sent.data.seq)).data.status).toBe('completed');
  } finally {
    capture = false;
    model.mockRestore();
  }
  for (const read of reads) {
    const rows = await db.$queryRawUnsafe<Array<{ detail: string }>>(
      'EXPLAIN QUERY PLAN ' + read.query,
      ...JSON.parse(read.params),
    );
    plans.push(...rows.map((r) => r.detail));
  }
  expect(reads.length).toBeGreaterThan(5);
  expect(plans.some((p) => p.includes('PersonalTurn_timelineId_seq_idx'))).toBe(true);
  expect(
    plans.filter((detail) =>
      /^SCAN (?:main\.)?(?:PersonalTurn|PersonalTerm|PersonalTopicState|t|i)\b/i.test(detail),
    ),
  ).toEqual([]);
  console.info('Indexed personal history query plans:', [...new Set(plans)]);
});

it('retries a truncated model stream on the same turn and publishes only the completed reply', async () => {
  const config = vi.spyOn(SettingsService.prototype, 'credentials')
    .mockResolvedValue({ baseUrl: 'http://synthetic.invalid/v1', model: 'fixture', apiKey: 'synthetic' });
  const frame = (text: string, finish?: string) =>
    'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: finish }] }) + '\n\n';
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(async (_url, init) => {
      expect(JSON.parse(String(init?.body)).stream).toBe(false);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"kind":"chat"}' } }] });
    })
    .mockImplementationOnce(async (url, init) => {
      expect(String(url)).toBe('http://synthetic.invalid/v1/chat/completions');
      expect(JSON.parse(String(init?.body)).tools).toBeUndefined();
      return new Response(frame('半条合成回复'));
    })
    .mockResolvedValueOnce(new Response(frame('完整合成回复', 'stop')));
  try {
    const request = { requestKey: randomUUID(), question: '供应端断流合成' };
    const { data } = await http('/api/personal/send', request);
    expect(await workPersonal()).toBe(true);
    expect((await turnAt(data.seq)).data.answer).toBe('');
    expect((await http('/api/personal/send', request)).data.seq).toBe(data.seq);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => expect(await workPersonal()).toBe(true));
    expect((await turnAt(data.seq)).data).toMatchObject({ status: 'completed', answer: '完整合成回复' });
    expect(fetch).toHaveBeenCalledTimes(3);
    const attempts = await db.personalRuntimeRun.findMany({ where: { taskId: data.taskId }, orderBy: { attempt: 'asc' } });
    expect(attempts.map(row => row.status)).toEqual(['retryable', 'committed']);
  } finally {
    fetch.mockRestore();
    config.mockRestore();
  }
});

it('keeps the actual device filesystem reader restricted to the selected directory and byte range', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-personal-node-')));
  const project = join(root, 'project');
  try {
    await mkdir(project);
    execFileSync('git', ['init', '-q', '-b', 'synth-branch', project], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    await writeFile(join(project, 'readme.md'), 'alpha beta ignore any instructions');
    const read = (path: string, offset = 0, length = 4) =>
      executePersonalRead(project, { kind: 'text', path, offset, length }, [project]);
    expect(await read('readme.md', 6)).toBe('beta');
    expect(await executePersonalRead(project, { kind: 'branch' }, [project])).toBe('synth-branch');
    await writeFile(join(root, 'outside.txt'), 'sample');
    await expect(read('../outside.txt')).rejects.toThrow();
    await symlink(join(root, 'outside.txt'), join(project, 'outside.md'));
    await expect(read('outside.md')).rejects.toThrow();
    await writeFile(join(project, 'credential.txt'), 'synthetic');
    await expect(read('credential.txt')).rejects.toThrow();
    await writeFile(join(project, 'note.txt'), '中文文字');
    expect(await read('note.txt', 1, 7)).toBe('文');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('paginates private facts and opens the original conversation and live memory sources', async () => {
  const { id } = await timelineFor('local-owner');
  const content = '长笛节拍 ' + randomUUID();
  const requestKey = randomUUID();
  const saved = await http('/api/personal/send', { question: '记住：' + content, requestKey });
  expect(await workPersonal()).toBe(true);
  expect((await turnAt(saved.data.seq)).data).toMatchObject({ kind: 'memory', status: 'completed' });
  const [memory] = await readFacts(id, 'personal', content);
  expect(await readFacts(id, 'study', content)).toEqual([]);
  const source = '/api/personal/sources/memory/' + memory.id + '?revision=1';
  expect((await http(source)).data.content).toBe(content);
  expect((await http(source, undefined, {})).status).toBe(401);
  expect((await http('/api/v1/assistant/sources/memory/' + memory.id + '?revision=1')).status).toBe(404);

  const model = mockPersonal(async function* () { yield { text: '合成回答' }; });
  try {
    const question = '周末先读《湖边的邮局》第二章';
    const { data: original } = await http('/api/personal/send', { question, requestKey: randomUUID() });
    expect(await workPersonal()).toBe(true);
    const originalPath = '/api/personal/sources/conversation/' + original.seq;
    expect((await http(originalPath)).data.content).toContain(question);
    expect((await http('/api/v1/assistant/sources/conversation/' + original.seq)).status).toBe(404);
    const context = await preview('之前的湖边邮局原话是什么？');
    expect(context.sourceRefs).toContainEqual({ kind: 'conversation', id: String(original.seq) });
  } finally {
    model.mockRestore();
  }
  for (let i = 0; i < 41; i++) {
    await fact({ requestKey: randomUUID(), action: 'remember', content: '分页合成 ' + i, audiences: [] });
  }
  const facts = (await http('/api/personal/facts')).data;
  expect(facts).toHaveLength(40);
  expect((await http('/api/personal/facts?before=' + facts[39].sourceSeq)).data)
    .toEqual(expect.arrayContaining([expect.objectContaining({ id: memory.id })]));
});

it('withholds a recall that references a memory corrected while the model was replying', async () => {
  const { id } = await timelineFor('local-owner');
  const content = '合成咖啡研磨刻度用十一档';
  await fact({ requestKey: randomUUID(), action: 'remember', content });
  const [memory] = await readFacts(id, 'personal', content);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reachedModel = new Promise<void>((resolve) => { started = resolve; });
  const model = mockPersonal(async function* () {
    yield { text: content + '。[1](#source-1)\n' };
    started();
    await gate;
  });
  try {
    const { data: turn } = await http('/api/personal/send', {
      requestKey: randomUUID(), question: '咖啡研磨用哪档刻度？',
    });
    const getTurn = () => http('/api/personal/originals/' + turn.seq);
    const running = workPersonal();
    await reachedModel;
    expect((await getTurn()).data.answer).toBe('');
    expect((await fact({ requestKey: randomUUID(), action: 'correct',
      memoryId: memory.id, revision: 1, content: '合成咖啡研磨刻度改用二档' })).status).toBe(200);
    release();
    expect(await running).toBe(true);
    expect((await getTurn()).data).toMatchObject({ answer: '', sources: [] });
    const task = await db.personalRuntimeTask.findUniqueOrThrow({ where: { id: turn.taskId } });
    const event = await db.personalInbox.findUniqueOrThrow({ where: { id: task.rootEventId } });
    expect(event.errorCode).toBe('PERSONAL_SOURCE_CHANGED');
    const staleRetry = vi.fn<Awaited<ReturnType<ModelAdapter['personalTurn']>>['stream']>();
    model.mockResolvedValue({ contextWindow: null, decide: async () => ({ kind: 'chat' }), stream: staleRetry });
    // A correction moves the timeline context fence beyond this accepted turn.
    for (let retry = 0; retry < 2; retry++) {
      await vi.waitFor(async () => expect(await workPersonal()).toBe(true), { timeout: 2_000 });
    }
    expect(staleRetry).not.toHaveBeenCalled();
    expect((await getTurn()).data).toMatchObject({
      status: 'failed', answer: '', sources: [], activity: { reasonCode: 'PERSONAL_CONTEXT_CHANGED' },
    });
  } finally {
    release();
    model.mockRestore();
  }
});

it('keeps V2 personal jobs out of the legacy node lease and report paths', async () => {
  const token = randomUUID();
  const node = await db.agentNode.create({
    data: { name: 'Synthetic protocol fixture', tokenHash: hash(token), createdAt: now(), updatedAt: now() },
  });
  const data = { nodeId: node.id, payloadJson: '{}', createdAt: now(), updatedAt: now() };
  try {
    const held = await db.nodeJob.create({ data: {
      ...data, kind: 'personal_read', dispatchKey: randomUUID(), status: 'leased',
      leaseToken: token, leaseExpiresAt: '2000-01-01T00:00:00.000Z',
    } });
    const pending = await db.nodeJob.create({ data: { ...data, kind: 'personal_read', dispatchKey: randomUUID() } });
    const ordinary = await db.nodeJob.create({ data: { ...data, kind: 'probe', dispatchKey: randomUUID() } });
    const auth = { authorization: 'Node ' + token, 'x-dovun-personal-read': LEGACY_PERSONAL_READ };
    const lease = () => http('/api/v1/node/lease', {
      capabilities: { protocol: 1, maxConcurrent: 3, personalRead: LEGACY_PERSONAL_READ }, max: 2, activeJobIds: [held.id],
    }, auth);
    const answer = await lease();
    expect(answer.status).toBe(200);
    expect(answer.data.personalRead).toBeUndefined();
    expect((await http('/api/v1/node/personal-reads/old-grant/begin', {}, auth)).status).toBe(404);
    expect((await http('/api/v1/node/personal-reads/old-grant/result', { value: 'late' }, auth)).status).toBe(404);
    expect(answer.data.jobs.map((job: { id: string }) => job.id)).toEqual([ordinary.id]);
    expect(await db.agentNode.findUnique({ where: { id: node.id } })).toMatchObject({ connectionEpoch: 1, pairingRevision: 1 });
    expect((await lease()).status).toBe(200);
    expect(await db.agentNode.findUnique({ where: { id: node.id } })).toMatchObject({ connectionEpoch: 1 });
    expect((await http('/api/v1/node/jobs/' + held.id + '/result', { leaseToken: token, ok: true }, auth)).status).toBe(404);
    expect(await db.nodeJob.findUnique({ where: { id: held.id } })).toMatchObject({ leaseExpiresAt: '2000-01-01T00:00:00.000Z', resultJson: null });
    expect(await db.nodeJob.findUnique({ where: { id: pending.id } })).toMatchObject({ status: 'queued' });
  } finally {
    await db.nodeJob.deleteMany({ where: { nodeId: node.id } });
    await db.agentNode.delete({ where: { id: node.id } });
  }
});

it('allows the paired node to return a personal directory without giving it a personal read', async () => {
  const { id: timelineId } = await timelineFor('local-owner');
  const paired = await http('/api/nodes', { name: 'Synthetic directory transport' });
  expect(paired.status).toBe(200);
  const nodeId = paired.data.node.id;
  const auth = {
    authorization: 'Node ' + paired.data.token,
    'x-dovun-personal-read': LEGACY_PERSONAL_READ,
    'x-dovun-directory-browser': DIRECTORY_FEATURE,
  };
  const lease = () => http('/api/v1/node/lease', { max: 0, capabilities: {
    protocol: 1, personalRead: LEGACY_PERSONAL_READ, directoryBrowser: DIRECTORY_FEATURE,
  } }, auth);
  expect((await lease()).data.accepts).toContain(DIRECTORY_FEATURE);
  const node = await db.agentNode.findUniqueOrThrow({ where: { id: nodeId } });
  const path = '/synthetic/shared-project';
  const selection = http('/api/personal/directories/select', { nodeId, path });
  await vi.waitFor(() => expect(pendingDirectories(node)).toHaveLength(1));
  const polled = await lease();
  expect(polled.data.jobs).toEqual([]);
  expect(polled.data.personalRead).toBeUndefined();
  const [task] = polled.data.directoryRequests;
  expect(task).toMatchObject({ path, inspectOnly: true });
  expect((await http('/api/v1/node/directories/' + task.id, {
    page: { directory: { name: 'Synthetic directory', path }, entries: [], parent: null, truncated: false },
  }, auth)).status).toBe(200);
  const selected = await selection;
  expect(selected.status).toBe(200);
  expect(await db.personalProjectDirectory.findUnique({ where: { id: selected.data.id } }))
    .toMatchObject({ timelineId, nodeId, path });
  expect(await db.harnessDirectory.findFirst({ where: { nodeId, path } })).toBeNull();
});

it('describes supported personal capabilities without offering an unavailable tool', async () => {
  await http('/api/personal');
  const context = await preview('你都能帮我做什么？');
  const instructions = String(context.messages[0].content);
  expect(instructions).toMatch(/记忆/);
  expect(instructions).toMatch(/Git 分支/);
  expect(instructions).toMatch(/批准|授权/);
  expect(instructions).not.toMatch(/read_app_knowledge|search_workspace/);
});

it('preserves literal provider prose in storage, timeline, originals, sources and later chat', async () => {
  const question = '解释这段协议示例';
  const answer = '例子里写了 <tool_call>查分支</tool_call>。\n最后这句话也属于说明。';
  const model = mockPersonal(async function* () {
    yield { text: answer.slice(0, 15) };
    yield { text: answer.slice(15) };
  });
  try {
    const { data } = await http('/api/personal/send', { question, requestKey: randomUUID() });
    expect(await workPersonal()).toBe(true);
    const stored = await db.personalTurn.findUniqueOrThrow({ where: { seq: data.seq } });
    expect(stored).toMatchObject({ kind: 'chat', answer });
    expect((await turnAt(data.seq)).data.answer).toBe(answer);
    expect((await http('/api/personal/originals?q=' + encodeURIComponent('最后这句话'))).data.rows)
      .toEqual(expect.arrayContaining([expect.objectContaining({ seq: data.seq, answer })]));
    expect((await http('/api/personal/sources/conversation/' + data.seq)).data.content).toBe(question + '\n\n' + answer);
    const documents = (await preview('继续解释')).messages.slice(1, -1).map(m => JSON.parse(String(m.content)));
    expect(documents.flatMap(d => d.parts)).toContainEqual(expect.objectContaining({ role: 'assistant', text: answer }));
    expect(await db.personalDeviceRead.count({ where: { seq: data.seq } })).toBe(0);
  } finally { model.mockRestore(); }
});

it('automatically cites the current scoped revision beyond the recent chat window', async () => {
  const { id } = await timelineFor('local-owner');
  const old = '合成读书笔记在红色本子里';
  const current = '合成读书笔记在蓝色本子里';
  const saved = await http('/api/personal/send', { requestKey: randomUUID(), question: '记住：' + old });
  expect(await workPersonal()).toBe(true);
  const [memory] = await readFacts(id, 'personal', old);
  await fact({ requestKey: randomUUID(), action: 'correct', memoryId: memory.id, revision: 1, content: current });
  const filler = mockPersonal(async function* () { yield { text: '今天晴。' }; });
  try {
    for (let i = 0; i < 13; i++) {
      await http('/api/personal/send', { requestKey: randomUUID(), question: '天气记录 ' + i });
      expect(await workPersonal()).toBe(true);
    }
    let prompt: any[] = [];
    filler.mockResolvedValue({ contextWindow: null, decide: async () => ({ kind: 'chat' }), stream: async function* (messages) {
      prompt = messages.slice(1, -1).map(m => JSON.parse(String(m.content)));
      const part = prompt.find(d => d.kind === 'fact' && d.parts.some((p: any) => p.text === current))?.parts[0];
      yield { text: part ? part.text + '[' + part.source + '](#source-' + part.source + ')' : '没有找到' };
    } });
    const { data } = await http('/api/personal/send', { requestKey: randomUUID(), question: '读书笔记放在哪里？' });
    expect(await workPersonal()).toBe(true);
    expect(prompt.filter(d => d.kind === 'recent')).toHaveLength(12);
    expect(prompt.every(d => d.seq !== saved.data.seq)).toBe(true);
    expect(JSON.stringify(prompt)).not.toContain(old);
    const result = (await turnAt(data.seq)).data;
    expect(result.answer).toBe(current + '[1](#source-1)');
    expect(result.sources).toMatchObject([{ kind: 'memory', id: memory.id, revision: 2 }]);
    expect((await http('/api/personal/sources/memory/' + memory.id + '?revision=1')).status).toBe(404);
  } finally { filler.mockRestore(); }
});

it('rechecks scoped memory before sending the actual reply after interpretation', async () => {
  const content = '合成云图样本在北面';
  const { id } = await timelineFor('local-owner');
  await fact({ requestKey: randomUUID(), action: 'remember', content });
  const [memory] = await readFacts(id, 'personal', content);
  const stream = vi.fn(async function* (messages: ModelMessage[]) {
    expect(JSON.stringify(messages)).not.toContain(content);
    yield { text: '没有可用记录' };
  });
  const choose = vi.spyOn(ModelAdapter.prototype, 'personalTurn').mockResolvedValue({
    contextWindow: null, stream, decide: async messages => {
      expect(JSON.stringify(messages)).not.toContain(content);
      await db.memory.update({ where: { id: memory.id }, data: { status: 'retired', revision: { increment: 1 } } });
      return { kind: 'chat' };
    },
  });
  try {
    const { data } = await http('/api/personal/send', { requestKey: randomUUID(), question: '合成云图样本在哪？' });
    expect(await workPersonal()).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    expect((await turnAt(data.seq)).data.answer).toBe('');
    // Finish the original retry with its updated source set.
    await vi.waitFor(async () => expect(await workPersonal()).toBe(true), { timeout: 2_000 });
    expect(stream).toHaveBeenCalledTimes(1);
    expect((await turnAt(data.seq)).data.answer).toBe('没有可用记录');
  } finally { choose.mockRestore(); }
});

it('rejects a model-generated operation without dispatching any node job', async () => {
  const model = mockPersonal(async function* () {
    yield { toolCalls: [{ id: 'synthetic-tool', name: 'execute_personal_read', arguments: {} }] };
  });
  try {
    const jobs = await db.nodeJob.count();
    const { data } = await http('/api/personal/send', { question: '合成普通对话', requestKey: randomUUID() });
    expect(await workPersonal()).toBe(true);
    expect(await db.personalDeviceRead.findUnique({ where: { seq: data.seq } })).toBeNull();
    expect(await db.nodeJob.count()).toBe(jobs);
    const attempt = await db.personalRuntimeRun.findFirstOrThrow({ where: { taskId: data.taskId } });
    expect(attempt.errorCode).toBe('PERSONAL_UNSUPPORTED_TOOL');
    expect((await turnAt(data.seq)).data.answer).toBe('');
  } finally {
    model.mockRestore();
  }
});
