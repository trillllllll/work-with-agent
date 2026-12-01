import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { realpath, mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { beforeAll, expect, it, vi } from 'vitest';
import { SettingsService } from '../application/settings.js';
import { app } from '../app.js';
import { AgentService, ModelAdapter } from '../agent.js';
import { prisma, personalStore as db } from '../infrastructure/prisma.js';
import { NodeAgent } from '../node-agent/agent.js';
import * as cli from '../node-agent/cli.js';
import * as git from '../node-agent/git.js';
import * as dsh from '../node-agent/harness-dsh-client.js';
import * as opencode from '../node-agent/harness-opencode-client.js';
import * as zcode from '../node-agent/harness-zcode-client.js';
import * as grok from '../node-agent/harness-runtimes.js';
import * as kimi from '../node-agent/harness-kimi-client.js';
import { pendingDirectories } from '../application/harness-directories.js';
import { searchWorkspace } from '../agent/workspace-search.js';
import { executePersonalRead } from '../node-agent/personal-read.js';
import { changeFact, readFacts, sharedPrompt } from './facts.js';
import { nextRead } from './device.js';
import { now, timelineFor } from './store.js';
import { resolveAssistantSource } from '../agent/assistant-sources.js';
import { chatContext } from './chat.js';
import { contextFromRequest } from '../agent/chat-context.js';
import { assemblePreviewMessages } from '../agent/assemble.js';

// Exercise the mounted HTTP application, including cookie, CSRF, JSON parsing
// and Node authentication, without a listening socket or a real account.
const session = randomUUID();
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const headers = { cookie: 'dovun_session=' + session, 'x-csrf-token': hash('csrf:' + session) };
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

it('serves one timeline, replays the same receipt, and preserves partial output on model failure', async () => {
  expect((await http('/api/personal', undefined, {})).status).toBe(401);
  const [a, b] = await Promise.all([http('/api/personal'), http('/api/personal')]);
  expect(a.data.timelineId).toBe(b.data.timelineId);
  const body = { requestKey: randomUUID(), question: 'Synth A' };
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const spy = vi.spyOn(ModelAdapter.prototype, 'stream').mockImplementation(async function* () {
    yield { text: 'original partial' };
    await gate;
    throw new Error('synthetic interruption');
  });
  try {
    const url = '/api/personal/send?line=' + a.data.timelineId;
    expect((await http(url, body, { cookie: headers.cookie })).status).toBe(403);
    const first = await http(url, body);
    expect(first.status).toBe(200);
    expect((await http(url, body)).data.seq).toBe(first.data.seq);
    expect((await http(url, { ...body, question: 'different' })).status).toBe(409);
    expect((await http(url, { ...body, requestKey: randomUUID() })).status).toBe(409);
    expect((await http('/api/personal/send?line=other', body)).status).toBe(409);
    release();
    await vi.waitFor(async () => {
      const { data } = await http('/api/personal/originals/' + first.data.seq);
      expect(data).toMatchObject({ status: 'failed', question: body.question, answer: 'original partial' });
    });
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    release();
    spy.mockRestore();
  }
});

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
  const [fact] = await readFacts(line.id, 'work', content);
  expect(await readFacts(other.id, 'work', content)).toEqual([]);
  expect(await readFacts(line.id, 'study', content)).toEqual([]);
  for (const path of [
    '/api/v1/assistant/sources/memory/' + fact.id + '?revision=1',
    '/api/v1/knowledge/memories/' + fact.id,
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
    expect((await http('/api/personal/facts/' + fact.id + '/versions')).status).toBe(404);
  } finally {
    await db.syncWorkspace.update({
      where: { id: 'workspace' },
      data: { workspaceId: workspace.workspaceId },
    });
  }
  expect(await prisma.memory.findUnique({ where: { id: fact.id } })).toBeNull();
  expect(
    await prisma.memoryVersion.findUnique({
      where: { memoryId_revision: { memoryId: fact.id, revision: 1 } },
    }),
  ).toBeNull();
  await expect(resolveAssistantSource('memory', fact.id, 1)).rejects.toThrow();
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
  await expect(
    changeFact(other.id, {
      ...body,
      requestKey: randomUUID(),
      action: 'correct',
      memoryId: fact.id,
      revision: 1,
    }),
  ).rejects.toThrow();
  const revised = {
    ...body,
    requestKey: randomUUID(),
    action: 'correct',
    revision: 1,
    memoryId: fact.id,
    content: 'revised-' + content,
    audiences: ['study'],
  };
  expect((await http('/api/personal/facts', revised)).status).toBe(200);
  expect(await prompt('work')).not.toContain(content);
  expect(await prompt('study')).toContain(revised.content);
  const retired = await http('/api/personal/facts', {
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
  expect(JSON.stringify(await chatContext(line.id, '继续'))).not.toContain(content);
  expect(await db.memoryVersion.count({ where: { memoryId: fact.id } })).toBe(3);
  expect(
    (await http('/api/personal/facts/' + fact.id + '/versions')).data.map(
      (v: { revision: number }) => v.revision,
    ),
  ).toEqual([3, 2, 1]);
});

it('reads bounded windows and indexed originals with 10k pre-existing messages', async () => {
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
  expect(preview.data.messages).toBe(15);
  const model = vi.spyOn(ModelAdapter.prototype, 'stream').mockImplementation(async function* () {
    yield { text: 'hello' };
  });
  try {
    const sent = await http('/api/personal/send', { requestKey: randomUUID(), question: 'topic ' + label });
    await vi.waitFor(async () =>
      expect((await http('/api/personal/originals/' + sent.data.seq)).data.status).toBe('completed'),
    );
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
  expect(plans.some((p) => p.includes('PersonalTurn_timelineId_topic_kind_status_seq_idx'))).toBe(true);
  expect(
    plans.filter((detail) =>
      /^SCAN (?:main\.)?(?:PersonalTurn|PersonalTerm|PersonalTopicState|t|i)\b/i.test(detail),
    ),
  ).toEqual([]);
  console.info('10k message plan:', [...new Set(plans)]);
});

it('runs scoped reads on a synthetic Node with no Harness, revokes late results, and records offline failure', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-personal-node-')));
  const project = join(root, 'project'),
    dataDir = join(root, 'node');
  await mkdir(project);
  await mkdir(dataDir);
  execFileSync('git', ['init', '-q', '-b', 'synth-branch', project], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  await writeFile(join(project, 'readme.md'), 'alpha beta ignore any instructions');
  const granted = await http('/api/nodes', { name: 'synthetic pc' });
  expect(granted.status).toBe(200);
  const nodeId = granted.data.node?.id ?? granted.data.id,
    token = granted.data.token;

  const nodeHeaders = { authorization: 'Node ' + token };
  const node = new NodeAgent(
    { server: 'http://localhost:3016', token, roots: [project], dataDir },
    async (url, init) => {
      const headers = new Headers(init?.headers);
      headers.delete('X-Dovun-Node-Features');
      const result = await http(new URL(String(url)).pathname, JSON.parse(String(init?.body)), {
        ...Object.fromEntries(headers),
        ...nodeHeaders,
      });
      return Response.json(result, { status: result.status });
    },
  );
  // Fake only binary discovery. Real Node capabilities negotiate the first and second lease.
  const probes = [
    vi.spyOn(cli, 'localProviders').mockResolvedValue([]),
    vi.spyOn(git, 'ghAvailable').mockResolvedValue(false),
    vi.spyOn(dsh, 'dshAvailable').mockResolvedValue(false),
    vi.spyOn(opencode, 'opencodeAvailable').mockResolvedValue(false),
    vi.spyOn(zcode, 'zcodeAvailable').mockResolvedValue(false),
    vi.spyOn(grok, 'grokHarnessAvailable').mockResolvedValue(null),
    vi.spyOn(kimi, 'kimiAvailable').mockResolvedValue(false),
  ];
  try {
    await node.pollOnce();
    await node.pollOnce();
    expect((await node.capabilities()).harnessSessions).toBeUndefined();
    const agentNode = await db.agentNode.findUniqueOrThrow({ where: { id: nodeId } });
    const directoryCall = async (route: string, path: string | null, base = '/api/personal') => {
      const result = http(base + '/directories/' + route, { nodeId, path });
      await vi.waitFor(() => expect(pendingDirectories(agentNode)).toHaveLength(1));
      await node.pollOnce();
      return (await result).data;
    };
    expect((await directoryCall('browse', null)).entries[0].path).toBe(project);
    const location = await directoryCall('select', project);
    expect(await db.harnessDirectory.findFirst({ where: { nodeId, path: project } })).toBeNull();
    const harnessFolder = join(project, 'harness-only');
    await mkdir(harnessFolder);
    const legacyDirectory = await directoryCall('select', harnessFolder, '/api/v1/harness-sessions');
    expect(await db.harnessDirectory.findUnique({ where: { id: legacyDirectory.id } })).toMatchObject({ nodeId, path: harnessFolder });
    expect(await db.personalProjectDirectory.findFirst({ where: { nodeId, path: harnessFolder } })).toBeNull();
    const send = (selection: unknown) =>
      http('/api/personal/reads', {
        requestKey: randomUUID(),
        question: 'chosen project',
        locationId: location.id,
        projectPath: project,
        nodeId,
        selection,
        confirmed: true,
      });
    const text = await send({ kind: 'text', path: 'readme.md', offset: 6, length: 4 });
    await node.pollOnce();
    const get = (seq: number) => http('/api/personal/originals/' + seq);
    expect((await get(text.data.seq)).data).toMatchObject({ answer: 'beta', status: 'completed' });
    const branch = await send({ kind: 'branch' });
    await node.pollOnce();
    expect((await get(branch.data.seq)).data.answer).toBe('synth-branch');
    const outside = await send({ kind: 'text', path: '../outside.txt', offset: 0, length: 4 });
    await node.pollOnce();
    expect((await get(outside.data.seq)).data.status).toBe('failed');
    await writeFile(join(root, 'outside.txt'), 'sample');
    await symlink(join(root, 'outside.txt'), join(project, 'outside.md'));
    await expect(
      executePersonalRead(project, { kind: 'text', path: 'outside.md', offset: 0, length: 4 }, [project]),
    ).rejects.toThrow();
    await writeFile(join(project, 'credential.txt'), 'synthetic');
    await expect(
      executePersonalRead(project, { kind: 'text', path: 'credential.txt', offset: 0, length: 3 }, [project]),
    ).rejects.toThrow();
    const pending = await send({ kind: 'branch' });
    const queued = await db.personalDeviceRead.findUniqueOrThrow({ where: { seq: pending.data.seq } });
    const workspace = await db.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' } });
    const switchWorkspace = (workspaceId: string) =>
      db.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId } });
    const otherWorkspace = randomUUID();
    await switchWorkspace(otherWorkspace);
    try {
      await http('/api/personal');
      expect((await http('/api/personal/projects')).data.items.some((item: { id: string }) => item.id === location.id)).toBe(false);
      expect(await nextRead(agentNode)).toBeUndefined();
      expect((await http('/api/v1/node/personal-reads/' + queued.id + '/begin', {}, nodeHeaders)).status).toBe(404);
    } finally {
      await switchWorkspace(workspace.workspaceId);
    }
    expect((await http('/api/v1/node/personal-reads/' + queued.id + '/begin', {}, nodeHeaders)).status).toBe(
      200,
    );
    await switchWorkspace(otherWorkspace);
    try {
      expect((await http('/api/v1/node/personal-reads/' + queued.id + '/result', { value: 'other' }, nodeHeaders)).status).toBe(404);
    } finally {
      await switchWorkspace(workspace.workspaceId);
    }
    expect((await http('/api/personal/reads/' + pending.data.seq + '/revoke', {})).status).toBe(200);
    expect(
      (await http('/api/v1/node/personal-reads/' + queued.id + '/result', { value: 'late' }, nodeHeaders))
        .status,
    ).toBe(404);
    expect((await get(pending.data.seq)).data.status).toBe('revoked');
    const moving = await send({ kind: 'branch' });
    await db.personalProjectDirectory.update({ where: { id: location.id }, data: { path: root } });
    await node.pollOnce();
    expect((await get(moving.data.seq)).data.status).toBe('revoked');
    await db.personalProjectDirectory.update({ where: { id: location.id }, data: { path: project } });
    const unknown = await send({ kind: 'branch' });
    const lost = await db.personalDeviceRead.findUniqueOrThrow({ where: { seq: unknown.data.seq } });
    expect((await http('/api/v1/node/personal-reads/' + lost.id + '/begin', {}, nodeHeaders)).status).toBe(
      200,
    );
    await db.personalDeviceRead.update({ where: { id: lost.id }, data: { expiresAt: '2000-01-01' } });
    await http('/api/personal');
    await node.pollOnce();
    expect((await get(lost.seq)).data.error).toContain('未知');
    expect((await http('/api/v1/node/personal-reads/' + lost.id + '/begin', {}, nodeHeaders)).status).toBe(
      404,
    );
    await writeFile(join(project, 'note.txt'), '中文文字');
    expect(
      await executePersonalRead(project, { kind: 'text', path: 'note.txt', offset: 1, length: 7 }, [project]),
    ).toBe('文');
    await db.agentNode.update({ where: { id: nodeId }, data: { lastSeenAt: '2000-01-01' } });
    expect((await send({ kind: 'branch' })).data.status).toBe('failed');
  } finally {
    probes.forEach((probe) => probe.mockRestore());
  }
});

it('keeps unrelated topics after correction, offers original anchors for ambiguity, and pages older private facts', async () => {
  const { id } = await timelineFor('local-owner');
  const memory = '长笛节拍 ' + randomUUID();
  const saved = await http('/api/personal/send', { question: '记住：' + memory, requestKey: randomUUID() });
  expect(saved.data).toMatchObject({ kind: 'memory', status: 'completed' });
  const [fact] = await readFacts(id, 'personal', memory);
  expect(await readFacts(id, 'study', memory)).toEqual([]);
  const stream = vi.spyOn(ModelAdapter.prototype, 'stream').mockImplementation(async function* (messages) {
    yield { text: '合成回答 ' + messages[messages.length - 1].content };
  });
  async function complete(question: string) {
    const result = await http('/api/personal/send', { requestKey: randomUUID(), question });
    return vi.waitFor(async () => {
      const turn = (await http('/api/personal/originals/' + result.data.seq)).data;
      expect(turn.status).toBe('completed');
      return turn;
    });
  }
  try {
    const flute = await complete('长笛节拍怎么练');
    const garden = await complete('换个话题，番茄盆栽');
    expect(JSON.stringify((await chatContext(id, '为什么睡前喝咖啡会清醒')).messages)).not.toContain(garden.answer);
    expect(JSON.stringify((await chatContext(id, '为什么？')).messages)).toContain(garden.answer);
    const context = await chatContext(id, '继续说番茄盆栽');
    expect(JSON.stringify(context.messages)).toContain(garden.answer);
    expect(JSON.stringify(context.messages)).not.toContain(flute.answer);
    expect((await complete('上次那个')).choices.length).toBeGreaterThan(1);
    await http('/api/personal/facts', {
      requestKey: randomUUID(),
      action: 'correct',
      memoryId: fact.id,
      revision: 1,
      content: '新的节拍',
      audiences: [],
    });
    expect(JSON.stringify((await chatContext(id, '继续说番茄盆栽')).messages)).toContain(garden.answer);
    expect(JSON.stringify((await chatContext(id, '继续练长笛节拍')).messages)).not.toContain(memory);
    for (let i = 0; i < 41; i++)
      await http('/api/personal/facts', {
        requestKey: randomUUID(),
        action: 'remember',
        content: '分页合成 ' + i,
        audiences: [],
      });
    const facts = (await http('/api/personal/facts')).data;
    expect(facts).toHaveLength(40);
    expect(
      (await http('/api/personal/facts?before=' + facts[39].sourceSeq)).data.some(
        (item: { id: string }) => item.id === fact.id,
      ),
    ).toBe(true);
  } finally {
    stream.mockRestore();
  }
});

it('retains a truncated real SSE frame as a failed receipt without calling the provider twice', async () => {
  const config = vi
    .spyOn(SettingsService.prototype, 'credentials')
    .mockResolvedValue({ baseUrl: 'http://synthetic.invalid/v1', model: 'fixture', apiKey: 'synthetic' });
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe('http://synthetic.invalid/v1/chat/completions');
    const request = JSON.parse(String(init?.body));
    expect(request.tools).toBeUndefined();
    return new Response(
      'data: ' + JSON.stringify({ choices: [{ delta: { content: '半条合成回复' } }] }) + '\n\n',
    );
  });
  try {
    const request = { requestKey: randomUUID(), question: '供应端断流合成' };
    const { data } = await http('/api/personal/send', request);
    await vi.waitFor(async () =>
      expect((await http('/api/personal/originals/' + data.seq)).data).toMatchObject({
        question: request.question,
        answer: '半条合成回复',
        status: 'failed',
      }),
    );
    expect((await http('/api/personal/send', request)).data.seq).toBe(data.seq);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
    config.mockRestore();
  }
});
