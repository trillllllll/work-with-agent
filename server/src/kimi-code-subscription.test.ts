import { randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from './app.js';
import request from './test-auth.js';
import { AgentService, ModelAdapter, type ChatEvent } from './agent.js';
import { ContextService } from './application/conversation.js';
import { MemoryModelAdapter } from './application/auto-memory-model.js';
import { SettingsService } from './application/settings.js';
import { ownerActor, serverVersion } from './application/security.js';
import * as replica from './application/sync-replica.js';
import { pairSyncDevice, syncWorkspaceIdentity } from './application/sync-log.js';
import { checkAgentRuns, followRun, resetRunSchedulerState, startChat } from './agent/runs.js';
import { readSafeUpstreamError } from './agent/model-diagnostics.js';
import { prisma } from './infrastructure/prisma.js';
import * as plugins from './plugins/service.js';

const fakeKey = 'sk-kimi-synthetic-fixture';
const china = 'https://api.kimi.com/coding/v1';
const overseas = 'https://api.kimi.ai/coding/v1';
const profile = { source: 'kimi-code', name: 'Fixture membership', apiKey: fakeKey, model: 'kimi-for-coding', baseUrl: china, contextWindow: 8192 };
const chat = { message: 'Synthetic clock question', pageContext: { page: 'chat' } };
const requestKey = () => 'synthetic-kimi:' + randomUUID();
const post = (path: string, body: Record<string, unknown>) => request(app).post(path).send(path === '/api/chat' ? { requestKey: requestKey(), ...body } : body);

async function save(baseUrl = china) {
  const saved = await post('/api/settings/profiles', { ...profile, baseUrl });
  expect(saved.status).toBe(200);
  expect(saved.text).not.toContain(fakeKey);
  return saved.body.data.profiles.find((p: { source?: string }) => p.source === 'kimi-code').id as string;
}
function sse(delta: object, finish_reason: string) {
  return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}
const tool = { index: 0, id: 'fixture_clock', type: 'function', function: { name: 'get_time', arguments: '{}' } };
function events(text: string): ChatEvent[] {
  return text.trim().split('\n\n').map(frame => {
    const [event, payload] = frame.split('\n');
    return { type: event.slice(7), ...JSON.parse(payload.slice(6)) };
  });
}
const noNetwork = vi.fn(async (): Promise<Response> => { throw new Error('unexpected upstream'); });

beforeEach(async () => {
  resetRunSchedulerState();
  await prisma.appSetting.deleteMany();
  noNetwork.mockClear();
  vi.stubGlobal('fetch', noNetwork);
});
afterEach(async () => {
  resetRunSchedulerState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  const runs = await prisma.agentRun.findMany({ where: { requestKey: { startsWith: 'synthetic-kimi:' } }, select: { conversationId: true } });
  const conversationId = { in: runs.map(run => run.conversationId) };
  await prisma.autoMemoryTurn.deleteMany({ where: { conversationId } });
  await prisma.approval.deleteMany({ where: { conversationId } });
  await prisma.agentRun.deleteMany({ where: { conversationId } });
  await prisma.message.deleteMany({ where: { conversationId } });
  await prisma.conversation.deleteMany({ where: { id: conversationId } });
  await prisma.appSetting.deleteMany();
});

describe('Kimi Code personal subscription', () => {
  it('keeps outbound plugin grants on ordinary chat and out of subscription turns', async () => {
    const settings = new SettingsService();
    const metered = 'https://metered.invalid/v1';
    await settings.saveProfile({ name: 'Generic fixture', baseUrl: metered, apiKey: 'synthetic-metered', model: 'generic-fixture' }, async () => {});
    const saved = await settings.saveProfile({ ...profile, source: 'kimi-code' }, async () => { throw new Error('Unexpected connection probe'); });
    const profileId = saved.profiles.find(p => p.source === 'kimi-code')!.id;
    const name = 'ext_' + randomUUID().replaceAll('-', '');
    vi.spyOn(plugins, 'pluginWorkspaceId').mockResolvedValue('synthetic-workspace');
    const grants = vi.spyOn(plugins, 'assistantGrants').mockResolvedValue([
      { type: 'function', function: { name, description: 'Synthetic grant', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
    ]);
    const invoke = vi.spyOn(plugins, 'invoke').mockRejectedValue(new Error('Unexpected plugin invocation'));
    const upstream = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const offered = body.tools.map((definition: { function: { name: string } }) => definition.function.name);
      if (url === metered + '/chat/completions') {
        expect(offered).toContain(name);
        return sse({ content: 'Ordinary reply' }, 'stop');
      }
      expect(url).toBe(china + '/chat/completions');
      expect(offered).not.toContain(name);
      if (upstream.mock.calls.length === 2) return sse({ reasoning_content: 'Synthetic reasoning', tool_calls: [{ ...tool, function: { name, arguments: '{}' } }] }, 'tool_calls');
      return sse({ content: 'Subscription reply' }, 'stop');
    });
    vi.stubGlobal('fetch', upstream);
    const service = new AgentService();
    const ordinary = [];
    for await (const event of service.chatStream({ ...chat, identityId: 'work', requestKey: requestKey() }, ownerActor)) ordinary.push(event);
    expect(ordinary).toContainEqual(expect.objectContaining({ type: 'message_delta', delta: 'Ordinary reply' }));
    const selection = { profileId, signal: new AbortController().signal };
    await expect(service.chatStream(chat, undefined, selection).next()).rejects.toMatchObject({ code: 'KIMI_INTERACTIVE_ONLY' });
    await expect(service.chatStream({ ...chat, identityId: 'personal' }, ownerActor, selection).next()).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
    const subscription = [];
    for await (const event of service.chatStream({ ...chat, identityId: 'work', requestKey: requestKey() }, ownerActor, selection)) subscription.push(event);
    expect(subscription).toContainEqual(expect.objectContaining({ type: 'tool_result', result: expect.objectContaining({ code: 'CAPABILITY_UNAVAILABLE' }) }));
    expect(subscription).toContainEqual(expect.objectContaining({ type: 'message_delta', delta: 'Subscription reply' }));
    expect(grants).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([metered + '/chat/completions', china + '/chat/completions', china + '/chat/completions']);
  });

  it.each([china, overseas])('saves, reloads and explicitly sends a real tool turn to %s', async baseUrl => {
    const id = await save(baseUrl);
    const saved = await request(app).get('/api/settings');
    expect(saved.body.data).toMatchObject({ activeProfileId: '', apiKeyConfigured: false, profiles: [{ id, source: 'kimi-code', baseUrl }] });
    expect(saved.text).not.toContain(fakeKey);
    const updated = await request(app).patch('/api/settings/profiles/' + id).send({ name: 'Edited fixture' });
    expect(updated.status).toBe(200);
    expect(updated.text).not.toContain(fakeKey);
    expect((await post('/api/settings/profiles/' + id + '/activate', {})).status).toBe(400);
    expect((await post('/api/settings/models', { profileId: id })).status).toBe(400);
    expect((await post('/api/settings/models', { profileId: id, baseUrl: 'https://wrong.invalid/v1' })).status).toBe(400);
    expect((await post('/api/settings/context-window/probe', { profileId: id })).status).toBe(400);
    expect((await post('/api/chat/context-preview', { subscriptionProfileId: id })).body.data.contextWindow).toBe(8192);
    expect(noNetwork).not.toHaveBeenCalled();

    const memory = await prisma.memory.create({ data: { title: 'Synthetic fixture', kind: 'constraint', content: 'SYNTHETIC_MEMORY_278', createdAt: '2026-01-01', updatedAt: '2026-01-01' } });
    const recorded: Array<{ role: string; content: string }[]> = [];
    const upstream = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(baseUrl + '/chat/completions');
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('error');
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + fakeKey);
      expect(headers.get('user-agent')).toBe('Dovun/' + serverVersion);
      expect(headers.has('cookie')).toBe(false);
      const body = JSON.parse(String(init.body));
      expect(Object.keys(body).sort()).toEqual(['messages', 'model', 'stream', 'tool_choice', 'tools']);
      expect(body).toMatchObject({ stream: true, model: profile.model, tool_choice: 'auto' });
      expect(body.tools.some((t: typeof tool) => t.function.name === 'get_time')).toBe(true);
      expect(String(init.body)).not.toContain(fakeKey);
      recorded.push(body.messages);
      if (recorded.length === 1) return sse({ reasoning_content: 'synthetic reasoning', tool_calls: [tool] }, 'tool_calls');
      return sse({ content: 'synthetic final response' }, 'stop');
    });
    vi.stubGlobal('fetch', upstream);
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const body = { ...chat, requestKey: requestKey(), subscriptionProfileId: id };
      const sent = await post('/api/chat', body);
      expect(events(sent.text).find(e => e.type === 'error')).toBeUndefined();
      expect(sent.text).toContain('synthetic final response');
      expect(sent.text).not.toContain(fakeKey);
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(recorded[0])).toContain(memory.content);
      expect(recorded[1].slice(-2)).toMatchObject([
        { role: 'assistant', reasoning_content: 'synthetic reasoning', tool_calls: [{ id: tool.id, type: 'function', function: tool.function }] },
        { role: 'tool', tool_call_id: tool.id },
      ]);
      expect(JSON.parse(recorded[1].at(-1)!.content)).toMatchObject({ toolName: 'get_time', success: true });
      expect(JSON.stringify(recorded[1])).not.toContain('reasoning_route');
      expect(JSON.stringify(log.mock.calls)).not.toContain(fakeKey);
      expect(events((await post('/api/chat', body)).text).some(e => e.type === 'done')).toBe(true);
      expect(events((await post('/api/chat', { ...body, subscriptionProfileId: undefined })).text)[0].code).toBe('IDEMPOTENCY_CONFLICT');
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally { await prisma.memory.delete({ where: { id: memory.id } }); }
  });

  it('can remove the metered default while keeping only a manually selectable subscription', async () => {
    const id = await save();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ message: { content: 'synthetic' } }] })));
    const generic = await post('/api/settings/profiles', { name: 'Synthetic default', baseUrl: 'https://metered.invalid/v1', apiKey: 'fake-metered', model: 'default' });
    const active = generic.body.data.activeProfileId;
    expect(active).toBeTruthy();
    expect(active).not.toBe(id);
    vi.stubGlobal('fetch', noNetwork);
    const removed = await request(app).delete('/api/settings/profiles/' + active);
    expect(removed.body.data).toMatchObject({ activeProfileId: '', apiKeyConfigured: false, baseUrl: '', model: '', profiles: [{ id }] });
    await expect(new MemoryModelAdapter().prepare()).rejects.toThrow();
    expect((await request(app).delete('/api/settings/profiles/' + id)).body.data.profiles).toEqual([]);
    expect(noNetwork).not.toHaveBeenCalled();
  });

  it('rejects wrong credentials and endpoint shapes before contacting any host', async () => {
    for (const baseUrl of ['https://api.moonshot.cn/v1', 'https://api.moonshot.ai/v1', china + '/messages', overseas + '/chat/completions',
      china + '?v=1', china + '#fragment', 'http://api.kimi.com/coding/v1', 'https://api.kimi.com:443/coding/v1',
      'https://user@api.kimi.ai/coding/v1', 'https://api.kimi.com.example.invalid/coding/v1']) {
      expect((await post('/api/settings/profiles', { ...profile, baseUrl })).status).toBe(400);
    }
    for (const apiKey of ['sk-platform-fixture', 'Cookie: kimi-auth=fixture', 'sk-kimi-fixture; session=abc']) {
      expect((await post('/api/settings/profiles', { ...profile, apiKey })).status).toBe(400);
    }
    for (const target of [{ baseUrl: china, apiKey: 'sk-fake-metered' },
      ...[fakeKey, 'Bearer ' + fakeKey, 'Cookie: kimi-auth=fixture', 'session=fixture'].map(apiKey => ({ baseUrl: 'https://metered.invalid/v1', apiKey }))]) {
      expect((await post('/api/settings/profiles', { ...profile, ...target, source: 'api' })).status).toBe(400);
      expect((await post('/api/settings/models', target)).status).toBe(400);
      expect((await post('/api/settings/context-window/probe', { ...target, model: profile.model })).status).toBe(400);
      expect((await request(app).patch('/api/settings').send({ ...target, model: profile.model })).status).toBe(400);
    }
    const id = await save();
    for (const update of [{ source: 'api' }, { baseUrl: overseas }, { baseUrl: 'https://wrong.invalid/v1' }]) {
      expect((await request(app).patch('/api/settings/profiles/' + id).send(update)).status).toBe(400);
    }
    expect((await request(app).patch('/api/settings/web-search').send({ apiKey: fakeKey })).status).toBe(400);
    expect(noNetwork).not.toHaveBeenCalled();
  });

  it('classifies only known Kimi 429 details and keeps provider text private', async () => {
    const raw429 = () => new Response("error, status code: 429, message: You've reached your weekly (7-day) usage limit. " + fakeKey, { status: 429 });
    expect(await readSafeUpstreamError(raw429(), 'kimi-code')).toEqual({ bodyState: 'not_json', kimiLimit: 'quota' });
    expect(await readSafeUpstreamError(raw429())).toEqual({ bodyState: 'not_json' });
    const structured = (code: string) => Response.json({ error: { code, message: fakeKey } }, { status: 429 });
    expect((await readSafeUpstreamError(structured('insufficient_quota'), 'kimi-code')).kimiLimit).toBe('quota');
    expect((await readSafeUpstreamError(structured('rate_limit_error'), 'kimi-code')).kimiLimit).toBeUndefined();
  });

  it.each([
    [401, 'KIMI_AUTHENTICATION', fakeKey, '套餐密钥'],
    [403, 'KIMI_PERMISSION', fakeKey, '客户端权限'],
    [429, 'KIMI_QUOTA', "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.", '可用额度不足'],
    [429, 'KIMI_CONCURRENCY', "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again.", '并发限制'],
    [429, 'KIMI_TEMPORARY_LIMIT', "We're receiving too many requests at the moment. Please wait a moment and try again.", '服务繁忙'],
    [429, 'KIMI_TEMPORARY_LIMIT', 'The engine is currently overloaded, please try again later', '服务繁忙'],
    [429, 'KIMI_EXTRA_USAGE_LIMIT', 'Your credit balance is insufficient.', '额外用量受限'],
    [429, 'KIMI_LIMIT', fakeKey, '具体原因未确认'],
  ] as const)('reports HTTP %i as %s without retrying another provider', async (status, code, message, description) => {
    const stamp = new Date().toISOString();
    await prisma.appSetting.create({ data: { id: 'default', openaiBaseUrl: 'https://metered.invalid/v1', openaiModel: 'metered', openaiApiKey: 'fake-metered', createdAt: stamp, updatedAt: stamp } });
    const id = await save();
    const upstream = vi.fn(async (_input: string) => Response.json({ error: { message, param: fakeKey } }, { status, headers: { 'x-request-id': 'upstream-' + fakeKey } }));
    vi.stubGlobal('fetch', upstream);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sent = await post('/api/chat', { ...chat, subscriptionProfileId: id });
    const failure = events(sent.text).find(e => e.type === 'error');
    expect(failure).toMatchObject({ code, message: expect.stringContaining('HTTP ' + status) });
    expect(failure?.message).toContain(description);
    expect(sent.text).not.toContain(fakeKey);
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(fakeKey);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream.mock.calls.filter(([url]) => url !== china + '/chat/completions')).toHaveLength(0);
    const missing = await post('/api/chat', { ...chat, subscriptionProfileId: 'deleted-fixture' });
    expect(events(missing.text).some(e => e.type === 'error')).toBe(true);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect((await request(app).get('/api/settings')).body.data.model).toBe('metered');
  });

  it('refuses non-SSE replies, truncated streams, and tool calls missing original reasoning', async () => {
    const id = await save();
    for (const [response, code] of [
      [Response.json({ data: [] }), 'KIMI_INVALID_STREAM'],
      [new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }), 'KIMI_INVALID_STREAM'],
      [sse({ tool_calls: [tool] }, 'tool_calls'), 'KIMI_TOOL_PROTOCOL'],
    ] as const) {
      const upstream = vi.fn(async () => response);
      vi.stubGlobal('fetch', upstream);
      const sent = events((await post('/api/chat', { ...chat, subscriptionProfileId: id })).text);
      expect(sent.find(e => e.type === 'error')?.code).toBe(code);
      expect(sent.some(e => e.type === 'tool_result')).toBe(false);
      expect(upstream).toHaveBeenCalledOnce();
    }
  });

  it('applies an approved tool action and finishes without an unattended follow-up', async () => {
    const id = await save();
    const title = 'Synthetic Kimi approval ' + randomUUID();
    const args = { summary: '创建任务', operations: [{ family: 'workspace', command: { kind: 'task.create', clientRef: 'fixture', input: { title } } }] };
    const upstream = vi.fn(async () => sse({ reasoning_content: 'Synthetic approval', tool_calls: [{
      ...tool, function: { name: 'propose_changes', arguments: JSON.stringify(args) },
    }] }, 'tool_calls'));
    vi.stubGlobal('fetch', upstream);
    try {
      const sent = events((await post('/api/chat', { message: '创建任务：' + title, pageContext: { page: 'inbox' }, subscriptionProfileId: id })).text);
      const approval = sent.find(e => e.type === 'approval_required');
      expect(approval?.approvalId).toBeTruthy();
      const approved = await post('/api/agent/approvals/' + approval!.approvalId + '/approve', { expectedProposalRevision: approval!.proposalRevision, previewHash: approval!.previewHash });
      expect(approved.status).toBe(200);
      expect(approved.body.data).toMatchObject({ resumed: false, run: { state: 'completed' } });
      expect(await prisma.task.count({ where: { title } })).toBe(1);
      expect(upstream).toHaveBeenCalledOnce();
    } finally { await prisma.task.deleteMany({ where: { title } }); }
  });

  it('aborts a live upstream on disconnect and refuses even an older paired hub before forwarding', async () => {
    const id = await save();
    const controller = new AbortController();
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      const signal = init.signal!;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        controller.abort();
      });
    });
    vi.stubGlobal('fetch', upstream);
    const seen = [];
    for await (const event of new AgentService().chatStream({ ...chat, requestKey: requestKey() }, ownerActor, { profileId: id, signal: controller.signal })) seen.push(event);
    expect(seen.some(e => e.type === 'error')).toBe(true);
    expect(upstream).toHaveBeenCalledOnce();
    vi.spyOn(replica, 'activeSyncBinding').mockReturnValue({ url: 'https://old-hub.invalid', token: 'synthetic-token', workspaceId: 'synthetic' });
    const forwarded = await post('/api/chat', { ...chat, subscriptionProfileId: id });
    expect(forwarded.status).toBe(409);
    expect(forwarded.body.code).toBe('KIMI_INTERACTIVE_ONLY');
    const sameRoute = await post('/API/CHAT/', { ...chat, subscriptionProfileId: id });
    expect(sameRoute.status).toBe(409);
    expect(sameRoute.body.code).toBe('KIMI_INTERACTIVE_ONLY');
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('refuses background adapters, lost interactive runs and device-token sends before dispatch', async () => {
    const id = await save();
    await expect(new MemoryModelAdapter().prepare()).rejects.toThrow();
    await expect(new ModelAdapter().complete([{ role: 'user', content: 'batch fixture' }])).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });

    // A legacy row or study override cannot smuggle membership credentials into a worker.
    await prisma.appSetting.update({ where: { id: 'default' }, data: { openaiBaseUrl: china, openaiApiKey: fakeKey, openaiModel: profile.model } });
    await expect(new MemoryModelAdapter().prepare()).rejects.toMatchObject({ code: 'MODEL_SOURCE_MISMATCH' });
    await prisma.appSetting.update({ where: { id: 'default' }, data: { openaiBaseUrl: 'https://metered.invalid/v1', openaiApiKey: 'fake-metered', assistantIdentityJson: JSON.stringify({ study: { apiKey: fakeKey } }) } });
    await expect(new ModelAdapter().complete([], undefined, false, [], 'study')).rejects.toMatchObject({ code: 'MODEL_SOURCE_MISMATCH' });
    const abandoned = await startChat({ ...chat, requestKey: requestKey() }, undefined, { id: randomUUID(), profileId: id });
    const background = vi.fn(async function* () { yield { text: 'incorrect fallback' }; });
    await checkAgentRuns(background, new ContextService());
    const seen = [];
    for await (const event of followRun(abandoned.id)) seen.push(event);
    expect(seen.find(e => e.type === 'error')?.code).toBe('KIMI_INTERACTIVE_ONLY');
    expect(background).not.toHaveBeenCalled();
    const device = await pairSyncDevice('synthetic-device');
    try {
      const identity = await syncWorkspaceIdentity();
      const relay = await supertest(app).post('/api/v1/sync/relay/api/chat').set('Authorization', 'Bearer ' + device.token).set('X-Dovun-Workspace-Id', identity.workspaceId).send({ ...chat, subscriptionProfileId: id });
      expect(events(relay.text)[0].code).toBe('KIMI_INTERACTIVE_ONLY');
    } finally { await prisma.syncDevice.delete({ where: { id: device.deviceId } }); }
    const controller = new AbortController();
    controller.abort();
    const turn = new AgentService().chatStream(chat, ownerActor, { profileId: id, signal: controller.signal });
    await expect(turn.next()).rejects.toMatchObject({ name: 'AbortError' });
    expect(noNetwork).not.toHaveBeenCalled();
  });
});
