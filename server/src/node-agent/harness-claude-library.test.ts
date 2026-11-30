import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readHarnessLibrary } from './harness-library.js';
import { ClaudeHarnessRuntime } from './harness-claude.js';
import { claudeApiErrorNotice, claudeNotice, listClaudeThreads, readClaudeThread, readClaudeTurns } from './harness-claude-library.js';

it('refuses to start an empty Claude Code session in place of a missing original transcript', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dovun-claude-resume-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'profile'));
  vi.stubEnv('DOVUN_CLAUDE_BIN', join(root, 'missing-claude'));
  const runtime = new ClaudeHarnessRuntime(root, vi.fn(), vi.fn());
  try {
    await expect(runtime.request('thread/resume', {
      threadId: '2b9b642c-df99-47ed-86e6-8cbd19036eb7', requireNativeHistory: true,
    })).rejects.toThrow('找不到 Claude Code 原会话');
    expect(runtime.pid).toBeUndefined();
  } finally {
    await runtime.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it('projects the latest Claude Code tag and its explicit removal without changing thread identity', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'dovun-claude-tags-'));
  try {
    const config = join(await realpath(temporary), 'claude');
    const cwd = join(await realpath(temporary), 'project');
    const directory = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    await Promise.all([mkdir(cwd), mkdir(directory, { recursive: true })]);
    const threadId = '2b9b642c-df99-47ed-86e6-8cbd19036eb7';
    const history = [
      { type: 'user', sessionId: threadId, cwd, message: { content: 'Starting point' } },
      { type: 'tag', sessionId: threadId, tag: 'Older tag' },
      { type: 'assistant', sessionId: threadId, message: { content: 'x'.repeat(140 * 1024) } },
      { type: 'tag', sessionId: threadId, tag: 'Current tag' },
      { type: 'tag', sessionId: 'unrelated-session', tag: 'Unrelated' },
    ];
    const transcript = join(directory, threadId + '.jsonl');
    const save = async () => writeFile(transcript, history.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const read = (organization?: true) => readHarnessLibrary({ kind: 'thread', id: 'read', harness: 'claude', threadId, cwd, organization }, [cwd]);
    await save();
    expect(await read(true)).toMatchObject({ threadId, organization: { tag: 'Current tag' } });
    expect(await read()).toMatchObject({ threadId, organization: undefined });
    history.push({ type: 'tag', sessionId: threadId, tag: '' });
    await save();
    expect(await read(true)).toMatchObject({ threadId, organization: { tag: null } });
  } finally {
    vi.unstubAllEnvs();
    await rm(temporary, { recursive: true, force: true });
  }
});

async function claudeProject(prefix: string) {
  const temporary = await mkdtemp(join(tmpdir(), prefix));
  const config = join(await realpath(temporary), 'claude');
  const cwd = join(await realpath(temporary), 'project');
  const directory = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  await Promise.all([mkdir(cwd), mkdir(directory, { recursive: true })]);
  return { temporary, cwd, directory };
}

it('keeps Claude Code internal rows out of imported titles and user bubbles', async () => {
  const { temporary, cwd, directory } = await claudeProject('dovun-claude-notices-');
  try {
    const threadId = '2b9b642c-df99-47ed-86e6-8cbd19036eb7';
    const notification = (status: string, summary: string, result = '') => [
      '<task-notification>', '<task-id>bsynth01</task-id>', '<tool-use-id>toolu_SYNTHETIC</tool-use-id>',
      `<output-file>${cwd}/tasks/bsynth01.output</output-file>`, `<status>${status}</status>`, `<summary>${summary}</summary>`,
      '<note>A task-notification fires each time this agent stops; synthetic note text.</note>',
      ...(result ? [`<result>${result}</result>`] : []),
      '</task-notification>', `Read the output file to retrieve the result: ${cwd}/tasks/bsynth01.output`,
    ].join('\n');
    const pastedStdout = '<local-command-stdout>my own pasted output</local-command-stdout>';
    const pastedCaveat = '<local-command-caveat>pasted caveat</local-command-caveat>';
    const pastedXml = '```xml\n<task-notification><task-id>x</task-id><status>failed</status></task-notification>\n```';
    const pastedBare = '<task-notification>\n<task-id>x</task-id>\n<status>failed</status>\n</task-notification>\nWhy does my hook print this?';
    const user = (uuid: string, content: unknown, extra: Record<string, unknown> = {}) =>
      ({ type: 'user', uuid, sessionId: threadId, cwd, message: { role: 'user', content }, ...extra });
    const assistant = (uuid: string, id: string, content: string, extra: Record<string, unknown> = {}) =>
      ({ type: 'assistant', uuid, sessionId: threadId, message: { id, role: 'assistant', content: [{ type: 'text', text: content }] }, ...extra });
    const history = [
      user('u-caveat', '<local-command-caveat>Caveat: generated by local commands.</local-command-caveat>', { isMeta: true }),
      user('u-model', '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>'),
      user('u-stdout', '<local-command-stdout>Set model to synthetic</local-command-stdout>'),
      user('u-first', [{ type: 'text', text: 'Run the tests in the background' }]),
      assistant('a-1', 'msg_1', 'Started.'),
      user('u-ok', notification('completed', 'Background command "npm test" completed (exit code 0)')),
      assistant('a-2', 'msg_2', 'Tests passed.'),
      user('u-fail', notification('failed', 'Background command failed: API Error: 403 {"error":"forbidden"} toolu_SYNTHETIC')),
      user('u-limit', notification('failed', 'Agent "review" failed', "You've reached your 5-hour usage limit. <b>quoted</b> markup")),
      user('u-paste', pastedXml),
      assistant('a-3', 'msg_3', 'API Error: 403 {"type":"error","error":{"message":"synthetic forbidden"}}', { isApiErrorMessage: true }),
      user('u-bare', pastedBare),
      user('u-stdout2', pastedStdout),
      user('u-caveat2', pastedCaveat),
      user('u-next', 'Try again'),
      assistant('a-4', 'msg_4', 'Claude AI usage limit reached|1700000000', { isApiErrorMessage: true, error: 'rate_limit' }),
      user('u-stop', [{ type: 'text', text: '[Request interrupted by user]' }]),
    ];
    await writeFile(join(directory, threadId + '.jsonl'), history.map((row) => JSON.stringify(row)).join('\n') + '\n');
    expect(await readClaudeThread(threadId, cwd)).toMatchObject({ id: threadId, name: 'Run the tests in the background' });

    const page = await readClaudeTurns(threadId, cwd, null, 20);
    const turns = page.data.slice().reverse();
    expect(turns.map((turn) => turn.id)).toEqual(['u-model', 'u-first', 'u-paste', 'u-bare', 'u-stdout2', 'u-caveat2', 'u-next']);
    expect(turns.map((turn) => (turn.items[0].content as Array<{ text: string }>)[0].text))
      .toEqual(['/model', 'Run the tests in the background', pastedXml, pastedBare, pastedStdout, pastedCaveat, 'Try again']);
    expect(turns[1].items.slice(1)).toEqual([
      { id: 'msg_1', type: 'agentMessage', text: 'Started.' },
      { id: 'msg_2', type: 'agentMessage', text: 'Tests passed.' },
      { id: 'u-fail', type: 'agentMessage', phase: 'commentary', text: claudeNotice.taskFailed },
      { id: 'u-limit', type: 'agentMessage', phase: 'commentary', text: claudeNotice.taskLimited },
    ]);
    expect(turns[2].items[1]).toEqual({ id: 'msg_3', type: 'agentMessage', phase: 'commentary', text: claudeNotice.requestFailed });
    expect(turns[6]).toMatchObject({ status: 'interrupted', items: [{}, { phase: 'commentary', text: claudeNotice.requestLimited }] });
    // Pasted user content is kept verbatim; only the native internal rows are checked for leaks.
    const serialized = JSON.stringify(page.data.filter((turn) => !['u-paste', 'u-bare', 'u-stdout2', 'u-caveat2'].includes(turn.id)));
    for (const leak of ['toolu_SYNTHETIC', 'tasks/bsynth01', 'synthetic note', '5-hour', 'forbidden', 'API Error', 'local-command',
      '<command-name>', 'task-notification', 'Request interrupted']) {
      expect(serialized).not.toContain(leak);
    }

    // Only real prompt rows become turns, so cursors stay stable across pages.
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof readClaudeTurns>> = await readClaudeTurns(threadId, cwd, cursor, 3);
      ids.push(...page.data.map((turn) => turn.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids).toEqual(['u-next', 'u-caveat2', 'u-stdout2', 'u-bare', 'u-paste', 'u-first', 'u-model']);
  } finally {
    vi.unstubAllEnvs();
    await rm(temporary, { recursive: true, force: true });
  }
});

it('maps Claude Code synthetic errors to a one-line status that keeps the failure type', () => {
  const error = (body: string, extra: Record<string, unknown>) => claudeApiErrorNotice(extra, body);
  expect(error('Normal reply', {})).toBeNull();
  expect(error('API Error: 403 {"error":"forbidden"}', { isApiErrorMessage: true })).toBe(claudeNotice.requestFailed);
  expect(error('API Error: 429 slow down', { isApiErrorMessage: true })).toBe(claudeNotice.requestFailed);
  expect(error("You've reached your 5-hour usage limit.", { isApiErrorMessage: true })).toBe(claudeNotice.requestLimited);
  expect(error('anything', { error: 'rate_limit' })).toBe(claudeNotice.requestLimited);
  expect(error('Invalid API key · Please run /login', { error: 'authentication_failed' })).toBe(claudeNotice.requestAuth);
  expect(error('Credit balance is too low', { error: 'billing_error' })).toBe(claudeNotice.requestBilling);
  expect(error('API Error: 500 overloaded', { error: 'server_error' })).toBe(claudeNotice.requestServer);
  expect(error('Prompt is too long', { isApiErrorMessage: true, error: 'invalid_request' })).toBe(claudeNotice.requestTooLong);
  expect(error('API Error: 400 bad', { error: 'invalid_request' })).toBe(claudeNotice.requestInvalid);
  expect(error('???', { error: 'unknown' })).toBe(claudeNotice.requestFailed);
});

it('titles a Claude Code session from its first slash command, or leaves it blank, without dropping it', async () => {
  const { temporary, cwd, directory } = await claudeProject('dovun-claude-title-');
  try {
    const commandOnly = '2b9b642c-df99-47ed-86e6-8cbd19036eb7', internalOnly = '3c9b642c-df99-47ed-86e6-8cbd19036eb7';
    const row = (sessionId: string, uuid: string, content: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: 'user', uuid, sessionId, cwd, message: { content }, ...extra });
    await writeFile(join(directory, commandOnly + '.jsonl'), [
      row(commandOnly, 'c1', '<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true }),
      row(commandOnly, 'c2', '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>main</command-args>'),
    ].join('\n') + '\n');
    await writeFile(join(directory, internalOnly + '.jsonl'), [
      row(internalOnly, 'i1', '<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true }),
      row(internalOnly, 'i2', '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command completed</summary>\n</task-notification>'),
    ].join('\n') + '\n');
    expect(await readClaudeThread(commandOnly, cwd)).toMatchObject({ name: '/review main' });
    expect(await readClaudeThread(internalOnly, cwd)).toMatchObject({ id: internalOnly, name: '' });
    const listed = await listClaudeThreads([cwd], null, cwd);
    expect(listed.data.map((thread) => thread.id).sort()).toEqual([commandOnly, internalOnly]);
  } finally {
    vi.unstubAllEnvs();
    await rm(temporary, { recursive: true, force: true });
  }
});
