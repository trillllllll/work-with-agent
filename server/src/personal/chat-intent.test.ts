import { expect, it, vi } from 'vitest';
import type { ModelMessage } from '../agent.js';
import { proposeBranch, readIntentResponse } from './chat-intent.js';
import type { ContextOutput } from './context/contracts.js';

const signal = new AbortController().signal;
const proposal = { kind: 'read_branch', request: '帮我查一下', project: '甲 (A)', device: '办公室 Mac' };
function context(current: string, recent: string[] = []): ContextOutput {
  return { messages: [{ role: 'system', content: '应用说明' }, ...recent.map(text => ({
    role: 'user' as const, content: JSON.stringify({ kind: 'recent', parts: [{ role: 'user', text }] }),
  })), { role: 'user', content: current }], sourceRefs: [], recentSeqs: [],
  evidence: { budgetTokens: 5000, estimatedTokens: 100, clipped: false } };
}

it('uses bounded recent terms for a current request and never sends facts or older history to the classifier', async () => {
  const current = '你能帮我查一下那个项目的分支吗？';
  const ctx = context(current, ['第一条', '第二条', '第三条', '项目甲 (A) 在办公室 Mac 上']);
  ctx.messages.splice(-1, 0, { role: 'user', content: JSON.stringify({ kind: 'fact', parts: [{ text: '私有笔记' }] }) });
  const decide = vi.fn(async (_messages: ModelMessage[]) => proposal);
  expect(await proposeBranch(ctx, decide, signal)).toEqual({ project: proposal.project, device: proposal.device });
  const input = decide.mock.calls[0][0];
  expect(input.at(-1)?.content).toBe(current);
  expect(JSON.stringify(input)).toContain('项目甲 (A) 在办公室 Mac 上');
  expect(JSON.stringify(input)).not.toMatch(/第一条|私有笔记|应用说明/);
});

it('preserves a project display name containing a locative word', async () => {
  const project = '海上书房 (A)';
  expect(await proposeBranch(context('能帮我查一下' + project + '的分支吗？'), async () => ({
    kind: 'read_branch', request: '帮我查一下', project, device: null,
  }), signal)).toEqual({ project, device: null });
});

it.each([
  ['聊点别的。', proposal],
  ['你能帮我查一下乙项目的当前分支吗？', proposal],
  ['帮我查一下办公室 Mac 上甲 (A) 的天气', proposal],
  ['在办公室 Mac 上，帮我查一下甲 (A) 的分支', { ...proposal, device: 'Mac' }],
  ['帮我查一下办公室 Mac 上甲 (A) 的分支', { ...proposal, request: '帮我查一下办公室 Mac 上甲 (A) 的分支', device: null }],
  ['我只是了解功能，你能帮我查一下办公室 Mac 上甲 (A) 的分支吗？', proposal],
  ['你能帮我查一下办公室 Mac 上甲 (A) 的分支吗？', { ...proposal, device: 'Mac' }],
  ['你能帮我查一下办公室 Mac 上甲 (A) 的分支吗？', { ...proposal, device: null }],
  ['帮我查一下办公室 Mac 上甲 (A) 的分支', { ...proposal, project: '无关项目' }],
  ['帮我查一下办公室 Mac 上甲 (A) 的分支', { ...proposal, nodeId: 'untrusted' }],
  ['帮我查一下办公室 Mac 上甲 (A) 的分支', { kind: 'execute', command: 'git branch' }],
] as const)('rejects an ungrounded or unsupported proposal for %s', async (current, value) => {
  expect(await proposeBranch(context(current, ['之前说过帮我查一下办公室 Mac 上甲 (A) 的分支']), async () => value, signal)).toBeUndefined();
});

it.each([
  { finish_reason: null }, { finish_reason: 'length' }, { index: 1 },
  { message: { role: 'assistant', content: JSON.stringify(proposal), tool_calls: [] } },
  { message: { role: 'assistant', content: JSON.stringify(proposal).slice(0, -1) } },
])('never accepts a partial or ambiguous non-streaming choice', async patch => {
  const choice = { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(proposal) }, ...patch };
  const result = await proposeBranch(context('帮我查一下办公室 Mac 上甲 (A) 的分支'),
    () => readIntentResponse(Response.json({ choices: [choice] })), signal);
  expect(result).toBeUndefined();
});
