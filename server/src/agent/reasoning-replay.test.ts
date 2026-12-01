import { describe, expect, it } from 'vitest';
import type { ModelMessage } from '../agent.js';
import { messageTokens } from './context-budget.js';
import { isReasoningReplayRoute, prepareReplayForUpstream, type ReasoningReplayScope } from './reasoning-replay.js';

const route = 'https://api.deepseek.com';
const scope: ReasoningReplayScope = { route, model: 'deepseek-flash', identityId: 'work' };
const replay = (messages: ModelMessage[], overrides: Partial<{ includeTools: boolean; baseUrl: string; model: string; identityId: string }> = {}) =>
  prepareReplayForUpstream(messages, { includeTools: true, baseUrl: route, model: scope.model, identityId: scope.identityId, ...overrides });
const prepared = (...args: Parameters<typeof replay>) => replay(...args).messages;
const call = (id: string, name = 'query_tasks') => ({ id, type: 'function' as const, function: { name, arguments: '{}' } });
const toolRow = (id: string, data: string): ModelMessage => ({
  role: 'tool',
  tool_call_id: id,
  content: JSON.stringify({ toolName: 'query_tasks', toolCallId: id, success: true, data: { text: data } }),
});
const owned = (fields: Partial<ModelMessage>): Partial<ModelMessage> => ({ reasoning_route: scope.route, reasoning_model: scope.model, reasoning_identity: scope.identityId, ...fields });

describe('DeepSeek reasoning replay boundary', () => {
  it('recognizes only the official endpoint, not gateways or look-alike hosts', () => {
    expect(isReasoningReplayRoute('https://api.deepseek.com')).toBe(true);
    expect(isReasoningReplayRoute('https://api.deepseek.com/v1')).toBe(true);
    expect(isReasoningReplayRoute('https://API.DeepSeek.com./')).toBe(true);
    expect(isReasoningReplayRoute('https://gateway.example.com/v1')).toBe(false);
    expect(isReasoningReplayRoute('https://api.deepseek.com.evil.example')).toBe(false);
    expect(isReasoningReplayRoute('https://api.deepseek.com.cn')).toBe(false);
    expect(isReasoningReplayRoute('http://api.deepseek.com')).toBe(false);
    expect(isReasoningReplayRoute('http://127.0.0.1:3016/v1')).toBe(false);
    expect(isReasoningReplayRoute('not a url')).toBe(false);
  });

  it('keeps the exact captured reasoning and the call/result order on the official route', () => {
    const reasoning = '先看时间，\n再读任务。  ';
    const messages: ModelMessage[] = [
      { role: 'user', content: '查两件事' },
      { role: 'assistant', content: '我先查。', reasoning_content: reasoning, ...owned({}), tool_calls: [call('call_a', 'get_time'), call('call_b')] },
      toolRow('call_a', '第一份结果'),
      toolRow('call_b', '第二份结果'),
    ];
    const outgoing = prepared(messages);
    expect(outgoing).toHaveLength(4);
    const assistant = outgoing[1];
    expect(assistant.reasoning_content).toBe(reasoning);
    expect(assistant.reasoning_route).toBeUndefined();
    expect(assistant.reasoning_model).toBeUndefined();
    expect(assistant.reasoning_identity).toBeUndefined();
    expect(assistant.tool_calls?.map((item) => item.id)).toEqual(['call_a', 'call_b']);
    expect(outgoing.slice(2).map((message) => message.tool_call_id)).toEqual(['call_a', 'call_b']);
  });

  it('keeps reasoning on a normal assistant turn across a user message', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: '第一个问题' },
      { role: 'assistant', content: '第一个回答', reasoning_content: '第一条完整推理', ...owned({}) },
      { role: 'user', content: '第二个问题' },
    ];
    const outgoing = prepared(messages);
    expect(outgoing[1]).toMatchObject({ role: 'assistant', content: '第一个回答', reasoning_content: '第一条完整推理' });
    expect(JSON.stringify(outgoing[1])).not.toContain('reasoning_route');
  });

  it('does not replay reasoning attributed to another model or identity', () => {
    const messages: ModelMessage[] = [
      { role: 'assistant', content: '旧回答', reasoning_content: '旧推理', ...owned({ reasoning_model: 'deepseek-v4-pro' }) },
      { role: 'user', content: '新问题' },
    ];
    expect(prepared(messages)[0]).toEqual({ role: 'assistant', content: '旧回答' });
    const otherIdentity = prepared([{ role: 'assistant', content: '旧回答', reasoning_content: '旧推理', ...owned({ reasoning_identity: 'study' }) }]);
    expect(otherIdentity[0]).toEqual({ role: 'assistant', content: '旧回答' });
  });

  it('does not replay an un-attributed reasoning value', () => {
    const messages: ModelMessage[] = [
      { role: 'assistant', content: '旧回答', reasoning_content: '没有归属的推理' },
      { role: 'user', content: '新问题' },
    ];
    expect(prepared(messages)[0]).toEqual({ role: 'assistant', content: '旧回答' });
  });

  it('folds a legacy tool turn instead of inventing empty reasoning', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答开头', tool_calls: [call('call_old_a'), call('call_old_b')] },
      toolRow('call_old_a', '旧结果甲'),
      toolRow('call_old_b', '旧结果乙'),
      { role: 'user', content: '继续' },
    ];
    const outgoing = prepared(messages);
    expect(outgoing.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(outgoing[1].tool_calls).toBeUndefined();
    expect(outgoing[1].reasoning_content).toBeUndefined();
    const text = String(outgoing[1].content);
    expect(text.startsWith('旧回答开头')).toBe(true);
    expect(text).toContain('旧结果甲');
    expect(text).toContain('旧结果乙');
    expect(text.indexOf('旧结果甲')).toBeLessThan(text.indexOf('旧结果乙'));
    expect(JSON.stringify(outgoing)).not.toContain('"reasoning_content":""');
    // The snapshot handed in is not rewritten.
    expect(messages[1].tool_calls).toHaveLength(2);
  });

  it('folds a tool turn whose reasoning belongs to a different model or identity', () => {
    const messages: ModelMessage[] = [
      { role: 'assistant', content: '旧回答', reasoning_content: '旧推理', ...owned({ reasoning_model: 'deepseek-v4-pro' }), tool_calls: [call('call_old')] },
      toolRow('call_old', '旧结果'),
      { role: 'user', content: '继续' },
    ];
    const outgoing = prepared(messages);
    expect(outgoing[0].tool_calls).toBeUndefined();
    expect(outgoing[0].reasoning_content).toBeUndefined();
    expect(String(outgoing[0].content)).toContain('旧结果');
  });

  it.each(['', ' \n '])('continues the active chain when reasoning is blank (%j)', (reasoning_content) => {
    const messages: ModelMessage[] = [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: null, reasoning_content, ...owned({}), tool_calls: [call('call_empty'), call('unfinished')] },
      toolRow('call_empty', '结果'),
    ];
    const incomplete = { role: 'assistant', content: null, tool_calls: [call('call_empty')] };
    const active = [messages[0], incomplete, messages[2]];
    expect(replay(messages)).toEqual({ messages: active, thinking: { type: 'disabled' } });
    const next = { role: 'assistant' as const, content: null, reasoning_content: '  新推理\n', ...owned({}), tool_calls: [call('next')] };
    const subsequent = [...messages, next, toolRow('next', '新的结果')];
    expect(replay(subsequent)).toEqual({ thinking: { type: 'disabled' }, messages: [
      ...active, { role: 'assistant', content: null, tool_calls: next.tool_calls, reasoning_content: next.reasoning_content }, subsequent.at(-1),
    ] });
    expect(replay([...subsequent, { role: 'user', content: '新问题' }])).not.toHaveProperty('thinking');
  });

  it('does not present unfinished attempts as executed calls or as an assistant prefix', () => {
    expect(prepared([
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '尝试读取。', tool_calls: [call('call_unfinished')] },
      { role: 'assistant', content: null, tool_calls: [call('call_lost')] },
    ])).toEqual([{ role: 'user', content: '问题' }]);
  });

  it('strips the private field on other routes and keeps native tool calls', () => {
    const messages: ModelMessage[] = [
      { role: 'assistant', content: '查询中。', reasoning_content: '别的模型推理', ...owned({}), tool_calls: [call('call_gateway')] },
      toolRow('call_gateway', '网关结果'),
    ];
    const request = replay(messages, { baseUrl: 'https://gateway.example.com/v1' });
    expect(request).not.toHaveProperty('thinking');
    const outgoing = request.messages;
    expect(JSON.stringify(outgoing)).not.toContain('reasoning');
    expect(outgoing[0].tool_calls?.map((item) => item.id)).toEqual(['call_gateway']);
    expect(outgoing[1]).toMatchObject({ role: 'tool', tool_call_id: 'call_gateway' });
  });

  it('does not expose another scope\'s reasoning even in an active non-thinking continuation', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: '继续' },
      { role: 'assistant', content: null, reasoning_content: '旧身份私有值', ...owned({ reasoning_identity: 'study' }), tool_calls: [call('read')] },
      toolRow('read', '真实结果'),
    ];
    expect(replay(messages)).toEqual({ thinking: { type: 'disabled' }, messages: [
      messages[0], { role: 'assistant', content: null, tool_calls: [call('read')] }, messages[2],
    ] });
  });

  it('also strips the private field when the request does not carry tools', () => {
    const messages: ModelMessage[] = [
      { role: 'assistant', content: '只做摘要', reasoning_content: '推理内容', ...owned({}) },
    ];
    expect(prepared(messages, { includeTools: false })).toEqual([{ role: 'assistant', content: '只做摘要' }]);
  });

  it('counts replayed reasoning in the packing budget instead of under-reporting it', () => {
    const message: ModelMessage = { role: 'assistant', content: null, reasoning_content: '推理'.repeat(200), ...owned({}), tool_calls: [call('call_budget')] };
    const without = { ...message, reasoning_content: undefined };
    expect(messageTokens(message)).toBeGreaterThan(messageTokens(without));
  });
});
