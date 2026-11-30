import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../infrastructure/prisma.js';
import { AgentService, ModelAdapter, type ModelMessage } from '../agent.js';
import { ContextService } from '../application/conversation.js';
import { resetRunSchedulerState, scheduleRun, stopRun, type ModelStream } from './runs.js';
import { ERROR_BODY_LIMIT, MODEL_LOG_TAG, summarizeRequest } from './model-diagnostics.js';
import { assistantFailure } from './assistant-failure.js';

// Synthetic upstream only. No real provider, conversation or configuration is used.
const BASE_URL = 'https://model.invalid/v1';
const API_KEY = 'sk-synthetic-secret-key-000';
const SECRET_PROMPT = '机密正文-请勿记录';
const SECRET_ARGUMENT = 'secret-argument-value';
const SECRET_RESULT_MARKER = 'secret-tool-result';
const SECRET_UPSTREAM = 'upstream says: your prompt was 机密正文-请勿记录 and key sk-synthetic-secret-key-000';

const settings = { credentials: async () => ({ baseUrl: BASE_URL, model: 'fixture-model', apiKey: API_KEY }) } as any;
const sse = (...chunks: unknown[]) => new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_ok_123456' } });
const textReply = (text: string) => sse({ choices: [{ delta: { content: text } }] }, { choices: [], usage: { prompt_tokens: 11, completion_tokens: 3 } });
const toolReply = (id: string, name: string, args: Record<string, unknown>) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
const http400 = (body: string, headers: Record<string, string> = {}) => new Response(body, { status: 400, headers: { 'content-type': 'application/json', ...headers } });

let logs: string[] = [];
let queue: Array<() => Response | Promise<Response>> = [];
let realFetch: typeof fetch;

beforeEach(() => {
  logs = [];
  queue = [];
  realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(BASE_URL)) return realFetch(input, init);
    const next = queue.shift();
    if (!next) throw new Error('unexpected model call');
    if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return next();
  });
  for (const level of ['info', 'warn'] as const) vi.spyOn(console, level).mockImplementation((line: unknown) => { if (typeof line === 'string' && line.startsWith(MODEL_LOG_TAG)) logs.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });

const records = () => logs.map(line => JSON.parse(line.slice(MODEL_LOG_TAG.length + 1)) as Record<string, any>);
const expectNoSecrets = () => {
  const all = logs.join('\n');
  for (const secret of [SECRET_PROMPT, SECRET_ARGUMENT, SECRET_RESULT_MARKER, API_KEY, 'upstream says', 'Bearer', 'model.invalid', '/chat/completions', '系统提示']) expect(all).not.toContain(secret);
};
const messages: ModelMessage[] = [
  { role: 'system', content: '系统提示' },
  { role: 'user', content: SECRET_PROMPT },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_time', arguments: JSON.stringify({ q: SECRET_ARGUMENT }) } }] },
  { role: 'tool', tool_call_id: 'c1', content: SECRET_RESULT_MARKER },
];
async function drain(adapter: ModelAdapter, trace?: { runId?: string; round?: number; purpose?: string; callId?: string }) {
  const chunks = [];
  for await (const chunk of adapter.stream(messages, undefined, true, [], undefined, trace)) chunks.push(chunk);
  return chunks;
}

describe('model HTTP boundary diagnostics', () => {
  it('logs a successful call with IDs, timing, model and result counts only', async () => {
    queue.push(() => textReply('你好'));
    const trace = { runId: 'run_fixture', round: 0, purpose: 'chat' } as { runId: string; round: number; purpose: string; callId?: string };
    await drain(new ModelAdapter(settings), trace);
    const [record] = records();
    expect(record).toMatchObject({ event: 'model_call', phase: 'completed', runId: 'run_fixture', round: 0, purpose: 'chat', model: 'fixture-model', stream: true, status: 200, upstreamRequestId: { header: 'x-request-id', value: 'req_ok_123456' }, result: { textChars: 2, toolCalls: 0, inputTokens: 11, outputTokens: 3 } });
    expect(record.callId).toMatch(/^mc_[0-9a-f]{16}$/);
    expect(trace.callId).toBe(record.callId);
    expect(typeof record.durationMs).toBe('number');
    expect(record.request).toBeUndefined();
    expectNoSecrets();
  });

  it('records request ID and safe code/type/param on HTTP 400 without leaking the body', async () => {
    queue.push(() => http400(JSON.stringify({ error: { message: SECRET_UPSTREAM, type: 'invalid_request_error', code: 'invalid_value', param: 'messages[3].tool_call_id' } }), { 'x-request-id': 'req_abc-123.XYZ', 'set-cookie': 'session=secret' }));
    const error = await drain(new ModelAdapter(settings), { runId: 'run_fixture', round: 2 }).catch(caught => caught);
    expect(error).toMatchObject({ code: 'MODEL_HTTP_ERROR', message: '模型服务错误：400', upstreamStatus: 400 });
    const [record] = records();
    expect(error.diagnosticId).toBe(record.callId);
    expect(record).toMatchObject({
      phase: 'http_error', status: 400, round: 2,
      upstreamRequestId: { header: 'x-request-id', value: 'req_abc-123.XYZ' },
      upstreamError: { bodyState: 'json', code: 'invalid_value', type: 'invalid_request_error', param: 'messages[3].tool_call_id' },
      request: { messageCount: 4, roleSequence: 'suat', toolCalls: 1, toolResults: 1, unansweredToolCalls: 0, orphanToolResults: 0, toolResultOutOfOrder: false, toolDefinitions: 0 },
    });
    expect(record.request.requestBytes).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain('session=secret');
    expectNoSecrets();
  });

  it.each([
    ['non-JSON body', () => http400('<html>bad gateway 机密正文-请勿记录</html>', { 'content-type': 'text/html' }), 'not_json'],
    ['oversized body', () => http400(JSON.stringify({ error: { code: 'x', message: 'a'.repeat(ERROR_BODY_LIMIT + 1) } })), 'too_large'],
    ['empty body', () => new Response(null, { status: 400 }), 'empty'],
  ] as const)('records only the body state for a %s', async (_name, response, bodyState) => {
    queue.push(response);
    const error = await drain(new ModelAdapter(settings)).catch(caught => caught);
    expect(error.code).toBe('MODEL_HTTP_ERROR');
    const [record] = records();
    expect(record.upstreamError).toEqual({ bodyState });
    expect(record.upstreamRequestId).toBeUndefined();
    expectNoSecrets();
  });

  it('omits unsafe header values and unsafe error fields', async () => {
    queue.push(() => http400(JSON.stringify({ error: { type: 'bad type with spaces 机密', code: `code-${'x'.repeat(80)}`, param: 'messages[0] content=机密正文-请勿记录', message: SECRET_UPSTREAM } }), { 'x-request-id': 'has spaces and private marker', 'request-id': 'x'.repeat(200) }));
    await drain(new ModelAdapter(settings)).catch(() => undefined);
    const [record] = records();
    expect(record.upstreamRequestId).toBeUndefined();
    expect(record.upstreamError).toEqual({ bodyState: 'json' });
    expectNoSecrets();
  });

  it('drops token-shaped values even when they satisfy an identifier format', async () => {
    const token = 'sk-test-AAABBBccc123456';
    queue.push(() => http400(JSON.stringify({ error: { code: token, type: 'user_private_value', param: 'messages[0].my_private_field' } }), { 'x-request-id': token, 'request-id': 'req_public_123' }));
    await drain(new ModelAdapter(settings)).catch(() => undefined);
    expect(records()[0]).toMatchObject({ upstreamRequestId: { header: 'request-id', value: 'req_public_123' }, upstreamError: { bodyState: 'json' } });
    expect(records()[0].upstreamError).toEqual({ bodyState: 'json' });
    expect(logs.join('\n')).not.toContain(token);
    expect(logs.join('\n')).not.toContain('my_private_field');
  });

  it('does not wait indefinitely for an HTTP error body that never finishes', async () => {
    queue.push(() => new Response(new ReadableStream({ start() {} }), { status: 400 }));
    await expect(drain(new ModelAdapter(settings))).rejects.toMatchObject({ code: 'MODEL_HTTP_ERROR' });
    expect(records()[0].upstreamError).toEqual({ bodyState: 'unreadable' });
  });

  it('accepts the top-level gateway error format and numeric codes', async () => {
    queue.push(() => http400(JSON.stringify({ code: 1214, type: 'invalid_request', msg: SECRET_UPSTREAM }), { 'request-id': 'gw-0001' }));
    await drain(new ModelAdapter(settings)).catch(() => undefined);
    expect(records()[0]).toMatchObject({ upstreamRequestId: { header: 'request-id', value: 'gw-0001' }, upstreamError: { bodyState: 'json', code: '1214', type: 'invalid_request' } });
    expectNoSecrets();
  });

  it('gives consecutive calls in one run different IDs', async () => {
    queue.push(() => textReply('a'), () => textReply('b'));
    const adapter = new ModelAdapter(settings);
    await drain(adapter, { runId: 'run_same', round: 0 });
    await drain(adapter, { runId: 'run_same', round: 1 });
    const [first, second] = records();
    expect(first.runId).toBe('run_same');
    expect(second.runId).toBe('run_same');
    expect(first.callId).not.toBe(second.callId);
    expect([first.round, second.round]).toEqual([0, 1]);
  });

  it('keeps the original error when logging itself fails', async () => {
    vi.mocked(console.warn).mockImplementation(() => { throw new Error('log sink down'); });
    queue.push(() => http400('{}'));
    await expect(drain(new ModelAdapter(settings))).rejects.toMatchObject({ code: 'MODEL_HTTP_ERROR' });
  });

  it('summarizes unmatched tool results and long role sequences without values', () => {
    const summary = summarizeRequest([
      { role: 'user', content: SECRET_PROMPT },
      { role: 'tool', tool_call_id: 'missing', content: SECRET_RESULT_MARKER },
      { role: 'assistant', content: null, tool_calls: [{ id: 'open' }] },
      ...Array.from({ length: 60 }, () => ({ role: 'user', content: 'x' })),
    ], 3, 99);
    expect(summary).toMatchObject({ messageCount: 63, toolCalls: 1, toolResults: 1, unansweredToolCalls: 1, orphanToolResults: 1, toolResultOutOfOrder: true, toolDefinitions: 3, requestBytes: 99 });
    expect(summary.roleSequence.length).toBeLessThanOrEqual(49);
    expect(JSON.stringify(summary)).not.toContain(SECRET_PROMPT);
  });
});

describe('failed reply persistence', () => {
  const ids: string[] = [];
  const tick = () => new Promise(resolve => setTimeout(resolve, 20));
  async function until(ready: () => Promise<boolean>) { const end = Date.now() + 8000; while (Date.now() < end) { if (await ready()) return; await tick(); } throw new Error('timed out'); }
  async function fixture(stream: ModelStream) {
    const id = randomUUID(); ids.push(id); const timestamp = new Date().toISOString();
    await prisma.conversation.create({ data: { id, createdAt: timestamp, updatedAt: timestamp } });
    const user = await prisma.message.create({ data: { conversationId: id, role: 'user', content: '合成测试', createdAt: timestamp } });
    const run = await prisma.agentRun.create({ data: { conversationId: id, sourceUserMessageId: user.id, requestKey: id, requestHash: id, state: 'queued', modelMessagesJson: JSON.stringify([{ role: 'system', content: '合成系统提示' }, { role: 'user', content: '合成测试' }]), contextJson: JSON.stringify({ schemaVersion: 2, page: 'inbox', scope: { kind: 'all' }, taskId: null, materialId: null, selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', timeZoneSource: 'default', referencedApprovalId: null }), cursorJson: JSON.stringify({ schemaVersion: 1, phase: 'model', round: 0, budgetEndRound: 16, assistantMessageId: null, nextToolIndex: 0 }), createdAt: timestamp, updatedAt: timestamp } });
    await prisma.conversation.update({ where: { id }, data: { activeRunId: run.id } });
    scheduleRun(run.id, stream, new ContextService());
    return { conversationId: id, runId: run.id };
  }
  const adapterStream = (): ModelStream => { const adapter = new ModelAdapter(settings); return (m, s, i, t, identity, trace) => adapter.stream(m, s, i, t, identity, trace); };
  const state = async (runId: string) => (await prisma.agentRun.findUniqueOrThrow({ where: { id: runId } })).state;
  afterEach(async () => {
    resetRunSchedulerState();
    for (const id of ids.splice(0)) {
      await prisma.agentRunEvent.deleteMany({ where: { run: { conversationId: id } } });
      await prisma.agentRun.deleteMany({ where: { conversationId: id } });
      await prisma.conversation.delete({ where: { id } });
    }
  });

  it('after a tool round, the failing call has its own ID shown on reload and in the live error event', async () => {
    queue.push(() => toolReply('t1', 'get_time', {}), () => http400(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_value', message: SECRET_UPSTREAM } }), { 'x-request-id': 'req_after_tools_1' }));
    const { conversationId, runId } = await fixture(adapterStream());
    await until(async () => await state(runId) === 'failed');
    const calls = records().filter(record => record.runId === runId);
    expect(calls.map(record => [record.round, record.phase])).toEqual([[0, 'completed'], [1, 'http_error']]);
    expect(calls[0].callId).not.toBe(calls[1].callId);
    expect(calls[1].request).toMatchObject({ toolCalls: 1, toolResults: 1, unansweredToolCalls: 0, orphanToolResults: 0 });

    const snapshot = await new AgentService().snapshot(conversationId);
    const failed = snapshot.messages.filter(message => message.role === 'assistant').at(-1) as any;
    expect(failed.status).toBe('failed');
    expect(failed.content).toBe('');
    expect(failed.failure).toEqual({ kind: 'error', code: 'MODEL_HTTP_ERROR', message: '模型服务错误：400', diagnosticId: calls[1].callId });
    expect(JSON.stringify(failed.failure)).not.toContain('requestBytes');
    const event = await prisma.agentRunEvent.findFirstOrThrow({ where: { runId, type: 'error' } });
    expect(JSON.parse(event.dataJson)).toMatchObject({ messageId: failed.id, diagnosticId: calls[1].callId });
    // The first, completed round keeps its tool process untouched.
    const firstReply = snapshot.messages.find(message => message.role === 'assistant' && message.toolCalls) as any;
    expect(firstReply.status).toBe('completed');
    expect(firstReply.failure).toBeUndefined();
    expectNoSecrets();
  });

  it('keeps streamed text and citation sources when a later chunk fails', async () => {
    const stream: ModelStream = async function* (_m, _s, _i, _t, _identity, trace) {
      if (trace) trace.callId = 'mc_00000000000000aa';
      yield { text: '已输出的部分' };
      throw Object.assign(new Error('模型返回了无效 SSE JSON'), { code: 'MODEL_INVALID_STREAM' });
    };
    const { conversationId, runId } = await fixture(stream);
    await until(async () => await state(runId) === 'failed');
    const failed = (await new AgentService().snapshot(conversationId)).messages.at(-1) as any;
    expect(failed.content).toBe('已输出的部分');
    expect(failed.runId).toBe(runId);
    expect(Array.isArray(failed.citationSources)).toBe(true);
    expect(failed.failure).toMatchObject({ kind: 'error', code: 'MODEL_INVALID_STREAM', diagnosticId: 'mc_00000000000000aa' });
  });

  it('a user stop is not reported as a model failure', async () => {
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    const { conversationId, runId } = await fixture(async function* () { yield { text: '停止前' }; await held; yield { text: '迟到' }; });
    try {
      await until(async () => Boolean(await prisma.agentRunEvent.findFirst({ where: { runId, type: 'message_delta' } })));
      await stopRun(runId);
    } finally { release(); }
    await tick(); await tick();
    const run = await prisma.agentRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run).toMatchObject({ state: 'paused', pauseReason: 'user_stopped', errorCode: null });
    expect(await prisma.agentRunEvent.count({ where: { runId, type: 'error' } })).toBe(0);
    const last = (await new AgentService().snapshot(conversationId)).messages.at(-1) as any;
    expect(last.content).toBe('停止前');
    expect(last.status).toBe('completed');
    expect(last.failure).toBeUndefined();
    expect(last.partsJson).not.toContain('assistant_error');
  });
});

describe('failure fallback for old records', () => {
  const failedRun = { state: 'failed', pauseReason: null, errorCode: 'MODEL_HTTP_ERROR', errorMessage: '模型服务错误：400' };
  it('uses the run error without an ID for records saved before diagnostics', () => {
    expect(assistantFailure('[{"type":"assistant_citations","runId":"r"}]', failedRun)).toEqual({ kind: 'error', code: 'MODEL_HTTP_ERROR', message: '模型服务错误：400' });
  });
  it('degrades to unknown without run data and on unreadable parts', () => {
    expect(assistantFailure('[]', undefined)).toEqual({ kind: 'unknown' });
    expect(assistantFailure('{oops', undefined)).toEqual({ kind: 'unknown' });
  });
  it('distinguishes user stop and interruption from failure', () => {
    expect(assistantFailure('[]', { state: 'paused', pauseReason: 'user_stopped', errorCode: null, errorMessage: null })).toEqual({ kind: 'stopped' });
    expect(assistantFailure('[]', { state: 'paused', pauseReason: 'interrupted', errorCode: null, errorMessage: null })).toEqual({ kind: 'interrupted' });
  });
  it('drops a malformed stored diagnostic ID', () => {
    expect(assistantFailure(JSON.stringify([{ type: 'assistant_error', code: 'X', message: 'm', diagnosticId: 'not an id <script>' }]), failedRun)).toEqual({ kind: 'error', code: 'X', message: 'm' });
  });
});
