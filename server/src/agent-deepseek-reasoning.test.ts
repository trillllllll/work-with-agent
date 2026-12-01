import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentService, ModelAdapter } from './agent.js';
import { ContextService } from './application/conversation.js';
import { followRun, resetRunSchedulerState, resumeRun } from './agent/runs.js';
import { prisma } from './infrastructure/prisma.js';

/**
 * Synthetic upstream for the DeepSeek thinking-mode tool contract. No network,
 * no production data: every message below is generated in this test.
 *
 * The mock enforces the documented rule (https://api-docs.deepseek.com/guides/thinking_mode/):
 * a thinking-mode request carrying tools must return the full `reasoning_content` of every
 * assistant tool-call turn, and no route may invent an empty reasoning string.
 */
type WireMessage = {
  role: string;
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: Array<{ id: string; type?: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
};

function sse(frames: unknown[]) {
  const payload = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(payload)); controller.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function upstream400(param: string) {
  return new Response(JSON.stringify({ error: { message: 'synthetic rejection', type: 'invalid_request_error', param } }), {
    status: 400, headers: { 'Content-Type': 'application/json' },
  });
}

/** Returns the first structural violation, or undefined when the body is valid. */
function deepseekViolation(body: { tools?: unknown; messages?: WireMessage[]; thinking?: { type: string } }) {
  if (!Array.isArray(body.tools) || !body.messages) return undefined;
  // Local acceptance rule for a normal continuation (not a Beta prefix request).
  if (body.messages.at(-1)?.role === 'assistant') return 'messages';
  for (const [index, message] of body.messages.entries()) {
    if (body.thinking?.type !== 'disabled' && message.role === 'assistant' && message.tool_calls?.length) {
      if (typeof message.reasoning_content !== 'string' || message.reasoning_content.length === 0) return `messages[${index}].reasoning_content`;
    }
    if (message.role !== 'assistant' && 'reasoning_content' in message) return `messages[${index}].reasoning_content`;
    if ('reasoning_content' in message && message.reasoning_content === '') return `messages[${index}].reasoning_content`;
  }
  return undefined;
}

function toolCall(index: number, id: string, name: string, args: Record<string, unknown>) {
  return { index, id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

const conversationIds: string[] = [];
let savedSetting: Awaited<ReturnType<typeof prisma.appSetting.findUnique>> = null;

async function useModel(baseUrl: string, model = 'deepseek-flash') {
  const timestamp = new Date().toISOString();
  await prisma.appSetting.upsert({
    where: { id: 'default' },
    create: { id: 'default', openaiBaseUrl: baseUrl, openaiApiKey: 'sk-synthetic-local-test', openaiModel: model, createdAt: timestamp, updatedAt: timestamp },
    update: { openaiBaseUrl: baseUrl, openaiApiKey: 'sk-synthetic-local-test', openaiModel: model, updatedAt: timestamp },
  });
}

async function restoreModel() {
  if (savedSetting) {
    await prisma.appSetting.deleteMany({ where: { id: 'default' } });
    await prisma.appSetting.create({ data: savedSetting });
  } else {
    await prisma.appSetting.deleteMany({ where: { id: 'default' } });
  }
}

beforeEach(async () => {
  resetRunSchedulerState();
  savedSetting = await prisma.appSetting.findUnique({ where: { id: 'default' } });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetRunSchedulerState();
  const ids = conversationIds.splice(0);
  if (ids.length) {
    await prisma.autoMemoryTurn.deleteMany({ where: { conversationId: { in: ids } } });
    await prisma.approval.deleteMany({ where: { conversationId: { in: ids } } });
    await prisma.agentRun.deleteMany({ where: { conversationId: { in: ids } } });
    await prisma.message.deleteMany({ where: { conversationId: { in: ids } } });
    await prisma.conversation.deleteMany({ where: { id: { in: ids } } });
  }
  await restoreModel();
  await prisma.task.deleteMany({ where: { title: { contains: 'DeepSeek 审批任务' } } });
});

describe('DeepSeek Flash thinking mode tool continuation', () => {
  it('continues study after load_tools with reasoning and learning_read without reasoning', async () => {
    await useModel('https://api.deepseek.com');
    const at = new Date().toISOString();
    const detail = '合成观测值为 73。笔记原文：“请确认写入”。';
    const map = await prisma.learningMap.create({ data: { title: '合成地图', goal: '', createdAt: at, updatedAt: at } });
    try {
      const node = await prisma.learningNode.create({ data: { mapId: map.id, kind: 'item', title: '样本', detail, createdAt: at, updatedAt: at } });
      const reasoning = '验'.repeat(115);
      const requests: Array<{ messages: WireMessage[]; tools: unknown[]; thinking?: { type: string } }> = [];
      vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as typeof requests[number];
        requests.push(body);
        const violation = deepseekViolation(body);
        if (violation) return upstream400(violation);
        if (requests.length === 1) return sse([{ choices: [{ delta: { reasoning_content: reasoning, tool_calls: [
          toolCall(0, 'load', 'load_tools', { groups: ['learning_write'] }),
        ] }, finish_reason: 'tool_calls' }] }]);
        if (requests.length === 2) return sse([{ choices: [{ delta: { tool_calls: [
          toolCall(0, 'read', 'learning_read', { action: 'node', nodeId: node.id }),
        ] }, finish_reason: 'tool_calls' }] }]);
        return sse([{ choices: [{ delta: { content: '读取完成。' }, finish_reason: 'stop' }] }]);
      }));

      const result = await new AgentService().chat({ identityId: 'study', message: '读一下这个知识点' });
      conversationIds.push(result.conversationId!);
      expect(requests).toHaveLength(3);
      const [first, second, third] = requests;
      expect(third.tools).toHaveLength(10);
      expect(third.messages.map(m => m.role[0]).join('')).toBe('ssuatat');
      expect(first.thinking).toBeUndefined();
      expect(second.thinking).toBeUndefined();
      expect(third.thinking).toEqual({ type: 'disabled' });
      expect(third.messages.slice(-4, -2)).toEqual(second.messages.slice(-2));
      expect(third.messages.at(-4)).toMatchObject({ reasoning_content: reasoning, tool_calls: [{ id: 'load' }] });
      expect(third.messages.at(-3)).toMatchObject({ role: 'tool', tool_call_id: 'load' });
      expect(third.messages.at(-2)).toMatchObject({ tool_calls: [{ id: 'read', function: { name: 'learning_read' } }] });
      expect(third.messages.at(-2)).not.toHaveProperty('reasoning_content');
      const tail = third.messages.at(-1)!;
      expect(tail).toMatchObject({ role: 'tool', tool_call_id: 'read' });
      expect(JSON.parse(String(tail.content))).toMatchObject({ success: true, data: { node: { id: node.id, detail } } });
      expect(JSON.stringify(third.messages.slice(0, -1))).not.toContain(detail);
      expect(result.events.filter(e => e.type === 'tool_result').map(e => [e.toolName, e.result?.success])).toEqual([
        ['load_tools', true], ['learning_read', true],
      ]);
      const run = await prisma.agentRun.findFirstOrThrow({ where: { conversationId: result.conversationId } });
      expect(run.state, run.errorMessage ?? '').toBe('completed');
      const snapshot = JSON.parse(run.modelMessagesJson) as WireMessage[];
      const read = snapshot.find(m => m.tool_calls?.[0]?.id === 'read');
      expect(read).toBeDefined();
      expect(read).not.toHaveProperty('reasoning_content');
      expect(tail.content).toBe(snapshot.find(m => m.tool_call_id === 'read')?.content);
    } finally {
      await prisma.learningNode.deleteMany({ where: { mapId: map.id } });
      await prisma.learningMap.delete({ where: { id: map.id } });
    }
  });

  it.each([true, false])('continues with a new tool when the middle step has reasoning = %s', async (complete) => {
    await useModel('https://api.deepseek.com');
    const calls = [
      toolCall(0, 'load', 'load_tools', { groups: ['tasks'] }),
      toolCall(0, 'time', 'get_time', {}),
      toolCall(0, 'tasks', 'query_tasks', { action: 'list' }),
    ];
    const reasons = ['先加载。', complete ? '读取时间。' : undefined, complete ? '再读取任务。' : undefined];
    const requests: Array<{ messages: WireMessage[]; thinking?: { type: string } }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as typeof requests[number];
      const index = requests.length;
      requests.push(body);
      const violation = deepseekViolation(body);
      if (violation) return upstream400(violation);
      const call = calls[index];
      return call
        ? sse([{ choices: [{ delta: { tool_calls: [call], reasoning_content: reasons[index] }, finish_reason: 'tool_calls' }] }])
        : sse([{ choices: [{ delta: { content: '完成。' }, finish_reason: 'stop' }] }]);
    }));
    const result = await new AgentService().chat({ message: '读取时间和任务', pageContext: { page: 'inbox' } });
    conversationIds.push(result.conversationId!);
    expect(requests).toHaveLength(4);
    expect(requests.map(r => r.thinking?.type)).toEqual(complete
      ? [undefined, undefined, undefined, undefined]
      : [undefined, undefined, 'disabled', 'disabled']);
    expect(requests[3].messages.slice(-6, -2)).toEqual(requests[2].messages.slice(-4));
    for (const [index, call] of calls.entries()) {
      const [assistant, tool] = requests[3].messages.slice(-6).slice(2 * index);
      expect(assistant.tool_calls?.map(c => c.id)).toEqual([call.id]);
      expect(assistant.reasoning_content).toBe(reasons[index]);
      expect(tool).toMatchObject({ role: 'tool', tool_call_id: call.id });
    }
    expect(result.events.filter(e => e.type === 'tool_result').map(e => [e.toolName, e.result?.success])).toEqual(
      calls.map(c => [c.function.name, true]),
    );
    expect(result.events.some(e => e.type === 'done')).toBe(true);
  });

  it('keeps full reasoning and two matched tool results in order for the same round', async () => {
    await useModel('https://api.deepseek.com');
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const violation = deepseekViolation(body);
      if (violation) return upstream400(violation);
      if (!body.messages.some((message) => message.role === 'tool')) {
        return sse([
          { choices: [{ delta: { reasoning_content: '先确认时间，' }, finish_reason: null }] },
          { choices: [{ delta: { reasoning_content: '再读取任务。' }, finish_reason: null }] },
          { choices: [{ delta: { content: '我先查两件事。' }, finish_reason: null }] },
          { choices: [{ delta: { tool_calls: [toolCall(0, 'call_clock', 'get_time', {})] }, finish_reason: null }] },
          { choices: [{ delta: { tool_calls: [toolCall(1, 'call_tasks', 'query_tasks', { action: 'list' })] }, finish_reason: 'tool_calls' }] },
        ]);
      }
      return sse([{ choices: [{ delta: { content: '两件事都查完了。' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const agent = new AgentService();
    const result = await agent.chat({ message: '查一下时间和任务', pageContext: { page: 'inbox' } });
    conversationIds.push(result.conversationId ?? '');
    expect(result.events.some((event) => event.type === 'done')).toBe(true);
    expect(requests).toHaveLength(2);

    const second = requests[1];
    const assistantAt = second.messages.findIndex((message) => message.role === 'assistant' && message.tool_calls?.length);
    const assistant = second.messages[assistantAt];
    expect(assistant.content).toBe('我先查两件事。');
    expect(assistant.reasoning_content).toBe('先确认时间，再读取任务。');
    expect(assistant.tool_calls?.map((call) => [call.id, call.function.name])).toEqual([
      ['call_clock', 'get_time'],
      ['call_tasks', 'query_tasks'],
    ]);
    const results = second.messages.slice(assistantAt + 1, assistantAt + 3);
    expect(results.map((message) => [message.role, message.tool_call_id])).toEqual([
      ['tool', 'call_clock'],
      ['tool', 'call_tasks'],
    ]);
    for (const message of results) {
      const parsed = JSON.parse(String(message.content)) as { success?: boolean };
      expect(parsed.success).toBe(true);
      expect(String(message.content).length).toBeGreaterThan(2);
    }
    // No system/user/tool message may carry private reasoning.
    expect(second.messages.filter((message) => message.role !== 'assistant').every((message) => !('reasoning_content' in message))).toBe(true);

    // Private run snapshot keeps the full value; normal messages and events do not.
    const run = await prisma.agentRun.findFirstOrThrow({ where: { conversationId: result.conversationId }, orderBy: { createdAt: 'asc' } });
    expect(run.modelMessagesJson).toContain('先确认时间，再读取任务。');
    const reasoningRows = await prisma.messageReasoningReplay.findMany({ where: { conversationId: result.conversationId } });
    expect(reasoningRows).toHaveLength(1);
    expect(reasoningRows[0]).toMatchObject({ route: 'https://api.deepseek.com', model: 'deepseek-flash', identityId: 'work', content: '先确认时间，再读取任务。' });
    const stored = await prisma.message.findMany({ where: { conversationId: result.conversationId } });
    expect(stored.every((message) => !message.partsJson.includes('reasoning_content'))).toBe(true);
    const events = await prisma.agentRunEvent.findMany({ where: { runId: run.id } });
    expect(events.every((event) => !event.dataJson.includes('reasoning_content'))).toBe(true);
  });

  it('replays reasoning beyond the display cap without truncation', async () => {
    await useModel('https://api.deepseek.com');
    const reasoning = '推理过程。'.repeat(14_000);
    expect(reasoning.length).toBeGreaterThan(65_536);
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const violation = deepseekViolation(body);
      if (violation) return upstream400(violation);
      if (!body.messages.some((message) => message.role === 'tool')) {
        return sse([
          { choices: [{ delta: { reasoning_content: reasoning }, finish_reason: null }] },
          { choices: [{ delta: { tool_calls: [toolCall(0, 'call_tasks', 'query_tasks', { action: 'list' })] }, finish_reason: 'tool_calls' }] },
        ]);
      }
      return sse([{ choices: [{ delta: { content: '长推理之后已经继续。' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const agent = new AgentService();
    const result = await agent.chat({ message: '查一下任务', pageContext: { page: 'inbox' } });
    conversationIds.push(result.conversationId ?? '');
    expect(requests).toHaveLength(2);
    const assistant = requests[1].messages.find((message) => message.tool_calls?.length);
    expect(assistant?.reasoning_content).toBe(reasoning);
    // The display copy stays capped and flagged; the private snapshot keeps the whole value.
    const assistantRow = await prisma.message.findFirstOrThrow({ where: { conversationId: result.conversationId, role: 'assistant' } });
    expect(assistantRow.partsJson).toContain('"truncated":true');
    const run = await prisma.agentRun.findFirstOrThrow({ where: { conversationId: result.conversationId } });
    expect(JSON.parse(run.modelMessagesJson).find((message: WireMessage) => message.tool_calls?.length)?.reasoning_content).toBe(reasoning);
    const reasoningRow = await prisma.messageReasoningReplay.findFirstOrThrow({ where: { conversationId: result.conversationId } });
    expect(reasoningRow.content).toBe(reasoning);
  });

  it('replays a normal assistant reply across a new user message after a fresh AgentService', async () => {
    await useModel('https://api.deepseek.com');
    // The repro value is just above the 65,536 display cap, so a request that
    // came from the truncated UI copy cannot equal it.
    const reasoning = `${'跨轮推理青鸟。'.repeat(9_370)}X`;
    expect(reasoning).toHaveLength(65_591);
    const logs: string[] = [];
    vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const users = body.messages.filter((message) => message.role === 'user' && !String(message.content).startsWith('[更早对话的背景'));
      if (users.length === 1) {
        return sse([
          { choices: [{ delta: { reasoning_content: reasoning }, finish_reason: null }] },
          { choices: [{ delta: { content: '第一条回答' }, finish_reason: 'stop' }] },
        ]);
      }
      const previous = body.messages.find((message) => message.role === 'assistant' && message.content === '第一条回答');
      if (!previous || previous.reasoning_content !== reasoning) return upstream400('messages[assistant].reasoning_content');
      return sse([{ choices: [{ delta: { content: '第二条回答' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const first = await new AgentService().chat({ message: '第一个问题', pageContext: { page: 'inbox' } });
    const conversationId = first.conversationId ?? '';
    conversationIds.push(conversationId);
    expect(first.events.some((event) => event.type === 'done')).toBe(true);
    const firstAssistant = await prisma.message.findFirstOrThrow({ where: { conversationId, role: 'assistant' } });
    expect(firstAssistant.partsJson).toContain('"truncated":true');
    const stored = await prisma.messageReasoningReplay.findFirstOrThrow({ where: { conversationId } });
    expect(stored).toMatchObject({ route: 'https://api.deepseek.com', model: 'deepseek-flash', identityId: 'work', content: reasoning });

    // A brand-new service instance (same SQLite) must still replay the full value.
    const second = await new AgentService().chat({ conversationId, message: '第二个问题', pageContext: { page: 'inbox' } });
    expect(second.events.some((event) => event.type === 'done')).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1].tools).toBeTruthy();
    const replayed = requests[1].messages.find((message) => message.role === 'assistant' && message.content === '第一条回答');
    expect(replayed?.reasoning_content).toBe(reasoning);

    // Private replay data stays out of normal message reads, snapshots, events and logs.
    const snapshot = await new AgentService().snapshot(conversationId);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).toContain('第一条回答');
    expect(serialized).not.toContain('reasoning_content');
    expect(serialized).not.toContain('reasoning_route');
    expect(serialized).not.toContain('reasoning_model');
    expect(serialized).not.toContain('reasoning_identity');
    const events = await prisma.agentRunEvent.findMany({ where: { run: { conversationId } } });
    expect(events.every((event) => !event.dataJson.includes('reasoning_content'))).toBe(true);
    expect(logs.join('\n')).not.toContain('跨轮推理青鸟。');
    expect(logs.join('\n')).not.toContain('reasoning_content');
  });

  it('replays a tool-call turn across a new user message naturally loaded from history', async () => {
    await useModel('https://api.deepseek.com');
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const violation = deepseekViolation(body);
      if (violation) return upstream400(violation);
      const users = body.messages.filter((message) => message.role === 'user' && !String(message.content).startsWith('[更早对话的背景'));
      if (users.length === 1) {
        if (!body.messages.some((message) => message.role === 'tool')) {
          return sse([
            { choices: [{ delta: { reasoning_content: '工具轮推理' }, finish_reason: null }] },
            { choices: [{ delta: { content: '我先查任务。' }, finish_reason: null }] },
            { choices: [{ delta: { tool_calls: [toolCall(0, 'call_cross', 'query_tasks', { action: 'list' })] }, finish_reason: 'tool_calls' }] },
          ]);
        }
        return sse([
          { choices: [{ delta: { reasoning_content: '总结轮推理' }, finish_reason: null }] },
          { choices: [{ delta: { content: '第一轮完成。' }, finish_reason: 'stop' }] },
        ]);
      }
      return sse([{ choices: [{ delta: { content: '第二轮完成。' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const first = await new AgentService().chat({ message: '查一下任务', pageContext: { page: 'inbox' } });
    const conversationId = first.conversationId ?? '';
    conversationIds.push(conversationId);
    const second = await new AgentService().chat({ conversationId, message: '继续上一轮', pageContext: { page: 'inbox' } });
    expect(second.events.some((event) => event.type === 'done')).toBe(true);
    expect(requests).toHaveLength(3);

    const cross = requests[2];
    expect(cross.tools).toBeTruthy();
    const toolAssistant = cross.messages.find((message) => message.content === '我先查任务。');
    expect(toolAssistant).toMatchObject({ role: 'assistant', reasoning_content: '工具轮推理' });
    expect(toolAssistant?.tool_calls?.[0]?.id).toBe('call_cross');
    const toolAt = cross.messages.indexOf(toolAssistant!);
    expect(cross.messages[toolAt + 1]).toMatchObject({ role: 'tool', tool_call_id: 'call_cross' });
    const answer = cross.messages.find((message) => message.content === '第一轮完成。');
    expect(answer).toMatchObject({ role: 'assistant', reasoning_content: '总结轮推理' });
  });

  it('strips old reasoning after a route switch instead of sending it to a gateway', async () => {
    await useModel('https://api.deepseek.com');
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const users = body.messages.filter((message) => message.role === 'user' && !String(message.content).startsWith('[更早对话的背景'));
      if (users.length === 1) {
        return sse([
          { choices: [{ delta: { reasoning_content: '官方路由推理' }, finish_reason: null }] },
          { choices: [{ delta: { content: '官方回答' }, finish_reason: 'stop' }] },
        ]);
      }
      return sse([{ choices: [{ delta: { content: '网关回答' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const first = await new AgentService().chat({ message: '第一个问题', pageContext: { page: 'inbox' } });
    const conversationId = first.conversationId ?? '';
    conversationIds.push(conversationId);
    await useModel('https://gateway.example.com/v1');
    const second = await new AgentService().chat({ conversationId, message: '第二个问题', pageContext: { page: 'inbox' } });
    expect(second.events.some((event) => event.type === 'done')).toBe(true);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages)).not.toContain('reasoning_content');
    expect(requests[1].messages.find((message) => message.role === 'assistant' && message.content === '官方回答')).toBeTruthy();
    expect(await prisma.messageReasoningReplay.count({ where: { conversationId } })).toBe(1);
  });

  it('removes private reasoning rows with the conversation', async () => {
    await useModel('https://api.deepseek.com');
    vi.stubGlobal('fetch', vi.fn(async () => sse([
      { choices: [{ delta: { reasoning_content: '生命周期推理' }, finish_reason: null }] },
      { choices: [{ delta: { content: '生命周期回答' }, finish_reason: 'stop' }] },
    ])) as typeof fetch);
    const result = await new AgentService().chat({ message: '单个问题', pageContext: { page: 'inbox' } });
    const conversationId = result.conversationId ?? '';
    conversationIds.push(conversationId);
    expect(await prisma.messageReasoningReplay.count({ where: { conversationId } })).toBe(1);
    await prisma.conversation.delete({ where: { id: conversationId } });
    expect(await prisma.messageReasoningReplay.count({ where: { conversationId } })).toBe(0);
    expect(await prisma.message.count({ where: { conversationId } })).toBe(0);
  });

  it.each(['需要新建任务，先提交方案等待确认。', ''])('continues after an approval with captured reasoning %j', async (reasoning) => {
    await useModel('https://api.deepseek.com');
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const violation = deepseekViolation(body);
      if (violation) return upstream400(violation);
      if (!body.messages.some((message) => message.role === 'tool')) {
        return sse([
          { choices: [{ delta: { reasoning_content: reasoning }, finish_reason: null }] },
          { choices: [{ delta: { tool_calls: [toolCall(0, 'call_approval', 'propose_changes', {
            summary: '创建任务',
            operations: [{ family: 'workspace', command: { kind: 'task.create', clientRef: 'created', input: { title: 'DeepSeek 审批任务' } } }],
          })] }, finish_reason: 'tool_calls' }] },
        ]);
      }
      return sse([{ choices: [{ delta: { content: '审批已经完成，任务已创建。' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const agent = new AgentService();
    const result = await agent.chat({ message: '创建任务：DeepSeek 审批任务', pageContext: { page: 'inbox' } });
    conversationIds.push(result.conversationId ?? '');
    const approval = result.events.find((event) => event.type === 'approval_required') as
      | { approvalId: string; proposalRevision: number; previewHash: string }
      | undefined;
    const runId = result.events.find((event) => event.runId)?.runId;
    expect(approval?.approvalId).toBeTruthy();
    expect(runId).toBeTruthy();
    await agent.approve(approval!.approvalId, { expectedProposalRevision: approval!.proposalRevision, previewHash: approval!.previewHash });
    for await (const _event of followRun(runId!)) { /* wait for the resumed run */ }

    const run = await prisma.agentRun.findUniqueOrThrow({ where: { id: runId! } });
    expect(run.state, run.errorMessage ?? '').toBe('completed');
    expect(requests).toHaveLength(2);
    const assistantAt = requests[1].messages.findIndex((message) => message.role === 'assistant' && message.tool_calls?.length);
    expect(assistantAt).toBeGreaterThan(-1);
    expect(requests[1].messages[assistantAt].reasoning_content).toBe(reasoning || undefined);
    if (reasoning) expect(requests[1]).not.toHaveProperty('thinking');
    else expect(requests[1]).toHaveProperty('thinking.type', 'disabled');
    expect(requests[1].messages[assistantAt + 1]).toMatchObject({ role: 'tool', tool_call_id: 'call_approval' });
    expect(String(requests[1].messages[assistantAt + 1].content)).toContain('"success":true');
    expect(await prisma.task.count({ where: { title: 'DeepSeek 审批任务' } })).toBe(1);
  });

  it('does not send reasoning to another route and keeps its native tool calls', async () => {
    await useModel('https://gateway.example.com/v1');
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      if (!body.messages.some((message) => message.role === 'tool')) {
        return sse([
          { choices: [{ delta: { reasoning_content: '网关这一侧也有推理。' }, finish_reason: null }] },
          { choices: [{ delta: { content: '我先查两件事。' }, finish_reason: null }] },
          { choices: [{ delta: { tool_calls: [toolCall(0, 'call_clock', 'get_time', {})] }, finish_reason: null }] },
          { choices: [{ delta: { tool_calls: [toolCall(1, 'call_tasks', 'query_tasks', { action: 'list' })] }, finish_reason: 'tool_calls' }] },
        ]);
      }
      return sse([{ choices: [{ delta: { content: '两件事都查完了。' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const agent = new AgentService();
    const result = await agent.chat({ message: '查一下时间和任务', pageContext: { page: 'inbox' } });
    conversationIds.push(result.conversationId ?? '');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages)).not.toContain('reasoning_content');
    const assistant = requests[1].messages.find((message) => message.role === 'assistant' && message.tool_calls?.length);
    expect(assistant?.tool_calls?.map((call) => call.id)).toEqual(['call_clock', 'call_tasks']);
    const assistantAt = requests[1].messages.indexOf(assistant!);
    expect(requests[1].messages.slice(assistantAt + 1, assistantAt + 3).map((message) => message.tool_call_id)).toEqual(['call_clock', 'call_tasks']);
    const run = await prisma.agentRun.findFirstOrThrow({ where: { conversationId: result.conversationId } });
    expect(run.modelMessagesJson).not.toContain('reasoning_content');
    expect(await prisma.messageReasoningReplay.count({ where: { conversationId: result.conversationId } })).toBe(0);
  });

  it('continues an old conversation by folding unreplayable tool turns into text', async () => {
    await useModel('https://api.deepseek.com');
    const stamp = Date.now();
    const at = (offset: number) => new Date(stamp - 10_000 + offset).toISOString();
    const conversation = await prisma.conversation.create({ data: { identityId: 'work', createdAt: at(0), updatedAt: at(0) } });
    conversationIds.push(conversation.id);
    await prisma.message.createMany({ data: [
      { id: `${conversation.id}-old-u`, conversationId: conversation.id, role: 'user', content: '旧会话问题', status: 'completed', createdAt: at(1000) },
      { id: `${conversation.id}-old-a`, conversationId: conversation.id, role: 'assistant', content: '旧回答里的结论', status: 'completed', createdAt: at(2000),
        toolCalls: JSON.stringify([
          { id: 'call_old', type: 'function', function: { name: 'query_tasks', arguments: '{"action":"list"}' } },
          { id: 'old_without_result', type: 'function', function: { name: 'get_time', arguments: '{}' } },
        ]) },
      { id: `${conversation.id}-old-t`, conversationId: conversation.id, role: 'tool', status: 'completed', createdAt: at(3000), toolCallId: 'call_old',
        content: JSON.stringify({ toolName: 'query_tasks', toolCallId: 'call_old', success: true, data: { items: ['旧结果青鸟'] } }) },
      { id: `${conversation.id}-old-b`, conversationId: conversation.id, role: 'assistant', content: '旧回答结尾', status: 'completed', createdAt: at(4000) },
    ] });
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const violation = deepseekViolation(body);
      if (violation) return upstream400(violation);
      return sse([{ choices: [{ delta: { content: '旧会话已经接上。' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const agent = new AgentService();
    const result = await agent.chat({ conversationId: conversation.id, message: '继续旧会话', pageContext: { page: 'inbox' } });
    expect(result.events.some((event) => event.type === 'done')).toBe(true);
    expect(requests).toHaveLength(1);
    const serialized = JSON.stringify(requests[0].messages);
    expect(serialized).not.toContain('reasoning_content');
    expect(serialized).not.toContain('"tool_call_id"');
    expect(serialized).not.toContain('old_without_result');
    expect(requests[0]).not.toHaveProperty('thinking');
    expect(requests[0].messages.some((message) => message.role === 'tool')).toBe(false);
    const merged = requests[0].messages.find((message) => message.role === 'assistant' && String(message.content).includes('旧结果青鸟'));
    expect(merged).toBeTruthy();
    expect(String(merged!.content)).toContain('旧回答里的结论');
    expect(result.events.some((event) => event.type === 'tool_call')).toBe(false);
    const run = await prisma.agentRun.findFirstOrThrow({ where: { conversationId: conversation.id }, orderBy: { createdAt: 'desc' } });
    expect(run.state, run.errorMessage ?? '').toBe('completed');
  });
});

describe('paused run recovery', () => {
  async function seedPausedRun(assistant: Record<string, unknown>) {
    const stamp = new Date().toISOString();
    const conversation = await prisma.conversation.create({ data: { identityId: 'work', createdAt: stamp, updatedAt: stamp } });
    conversationIds.push(conversation.id);
    const user = await prisma.message.create({ data: { conversationId: conversation.id, role: 'user', content: '恢复运行', status: 'completed', createdAt: stamp } });
    const run = await prisma.agentRun.create({ data: {
      conversationId: conversation.id,
      sourceUserMessageId: user.id,
      requestKey: `resume-${randomUUID()}`,
      requestHash: 'synthetic',
      state: 'paused',
      pauseReason: 'interrupted',
      contextJson: JSON.stringify({ schemaVersion: 2, page: 'inbox', scope: { kind: 'all' }, taskId: null, materialId: null, selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', timeZoneSource: 'default', referencedApprovalId: null }),
      modelMessagesJson: JSON.stringify([
        { role: 'user', content: '恢复运行' },
        assistant,
        { role: 'tool', tool_call_id: 'call_resume', content: JSON.stringify({ toolName: 'query_tasks', toolCallId: 'call_resume', success: true, data: { items: ['断点结果'] } }) },
      ]),
      cursorJson: JSON.stringify({ schemaVersion: 1, phase: 'model', round: 1, budgetEndRound: 16, assistantMessageId: null, nextToolIndex: 0, toolGroups: ['tasks'] }),
      createdAt: stamp,
      updatedAt: stamp,
    } });
    return run;
  }

  async function resumeAndWait(runId: string) {
    const adapter = new ModelAdapter();
    await resumeRun(runId, (messages, signal, includeTools, tools, identityId, trace) => adapter.stream(messages, signal, includeTools, tools, identityId, trace), new ContextService());
    for await (const _event of followRun(runId)) { /* wait for completion */ }
    return prisma.agentRun.findUniqueOrThrow({ where: { id: runId } });
  }

  it('replays the snapshot reasoning when a run resumes after an interruption', async () => {
    await useModel('https://api.deepseek.com');
    const run = await seedPausedRun({
      role: 'assistant', content: '我先查任务。', reasoning_content: '断点前的推理',
      reasoning_route: 'https://api.deepseek.com', reasoning_model: 'deepseek-flash', reasoning_identity: 'work',
      tool_calls: [{ id: 'call_resume', type: 'function', function: { name: 'query_tasks', arguments: '{"action":"list"}' } }],
    });
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const violation = deepseekViolation(body);
      if (violation) return upstream400(violation);
      return sse([{ choices: [{ delta: { content: '断点已经恢复。' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const finished = await resumeAndWait(run.id);
    expect(finished.state, finished.errorMessage ?? '').toBe('completed');
    expect(requests).toHaveLength(1);
    expect(requests[0].messages.find((message) => message.tool_calls?.length)?.reasoning_content).toBe('断点前的推理');
  });

  it('resumes a legacy paused run without fabricating empty reasoning', async () => {
    await useModel('https://api.deepseek.com');
    const run = await seedPausedRun({
      role: 'assistant', content: '我先查任务。',
      tool_calls: [{ id: 'call_resume', type: 'function', function: { name: 'query_tasks', arguments: '{"action":"list"}' } }],
    });
    const requests: Array<{ tools?: unknown; messages: WireMessage[] }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tools?: unknown; messages: WireMessage[] };
      requests.push(body);
      const violation = deepseekViolation(body);
      if (violation) return upstream400(violation);
      return sse([{ choices: [{ delta: { content: '旧断点按旧记录继续。' }, finish_reason: 'stop' }] }]);
    }) as typeof fetch);

    const finished = await resumeAndWait(run.id);
    expect(finished.state, finished.errorMessage ?? '').toBe('completed');
    expect(requests).toHaveLength(1);
    const serialized = JSON.stringify(requests[0].messages);
    expect(serialized).not.toContain('reasoning_content');
    expect(serialized).toContain('断点结果');
    expect(requests[0]).toHaveProperty('thinking.type', 'disabled');
    expect(requests[0].messages.slice(-2)).toMatchObject([
      { role: 'assistant', tool_calls: [{ id: 'call_resume' }] }, { role: 'tool', tool_call_id: 'call_resume' },
    ]);
    expect(await prisma.agentRunEvent.count({ where: { runId: run.id, type: 'tool_call' } })).toBe(0);
  });
});
