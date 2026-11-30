import { createReadStream } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { assertAllowed } from './git.js';
import { asObject, CodexRejected } from './harness-codex.js';
import { codexItems as items, codexText as text } from './harness-history.js';
import { HARNESS_TEXT_LIMIT } from './harness-protocol.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const transcriptDirectory = () => resolve(process.env.CLAUDE_CONFIG_DIR || resolve(homedir(), '.claude'), 'projects');
const projectKey = (cwd: string) => cwd.replace(/[^a-zA-Z0-9-]/g, '-');

async function* transcript(path: string, prefix = false) {
  const input = createReadStream(path, { encoding: 'utf8', ...(prefix ? { end: 128 * 1024 } : {}) });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row: Record<string, unknown>;
      try { row = asObject(JSON.parse(line)); } catch { continue; }
      if (!row.isSidechain) yield row;
    }
  } finally { lines.close(); input.destroy(); }
}

function content(value: unknown) {
  return typeof value === 'string' ? value : items(value).filter((entry) => entry.type === 'text').map((entry) => text(entry.text)).join('\n');
}

/**
 * Parses `<a>..</a><b>..</b>` with only whitespace between the elements. Every element must be a known,
 * non-repeated child; anything else (prose, code fences, unknown tags) means this is not the native wrapper.
 */
function elements(source: string, allowed: readonly string[], free: readonly string[] = []) {
  const found = new Map<string, string>();
  let at = 0;
  for (;;) {
    while (at < source.length && /\s/.test(source[at])) at++;
    if (at === source.length) return found;
    const open = /^<([a-z][a-z-]*)>/.exec(source.slice(at));
    if (!open || !allowed.includes(open[1]) || found.has(open[1])) return null;
    const close = `</${open[1]}>`, start = at + open[0].length;
    // Free-form children (an agent result) may quote markup; they close at the last matching tag.
    const end = free.includes(open[1]) ? source.lastIndexOf(close) : source.indexOf(close, start);
    if (end < start) return null;
    found.set(open[1], source.slice(start, end));
    at = end + close.length;
  }
}

const taskChildren = ['task-id', 'tool-use-id', 'task-type', 'output-file', 'status', 'summary', 'note', 'result', 'usage'] as const;
const taskStatuses = new Set(['completed', 'failed', 'killed', 'stopped']);
const taskTrailer = /^Read the output file to retrieve the result: [^\n]+$/;

/**
 * Claude Code's background-task wake-up: the whole message is one or more complete `<task-notification>` blocks
 * (each with task-id, a known status and a summary), optionally followed by its fixed read hint. Any prose, fence
 * or unknown child around it keeps the row a user prompt.
 */
function taskNotifications(body: string) {
  const tasks: Array<{ status: string; text: string }> = [];
  let rest = body.trim();
  while (rest.startsWith('<task-notification>')) {
    const end = rest.indexOf('</task-notification>');
    if (end === -1) return null;
    // `result` is free-form agent output and may quote markup, so inside a block it closes at its last tag.
    const fields = elements(rest.slice('<task-notification>'.length, end), taskChildren, ['result']);
    const status = fields?.get('status')?.trim() ?? '';
    if (!fields?.get('task-id')?.trim() || !taskStatuses.has(status) || !fields.get('summary')?.trim()) return null;
    tasks.push({ status, text: [fields.get('summary'), fields.get('result')].join('\n') });
    rest = rest.slice(end + '</task-notification>'.length).trim();
  }
  return tasks.length && (!rest || taskTrailer.test(rest)) ? tasks : null;
}

// Claude Code's own wording for exhausted plan or rate limits. A bare HTTP status (403, 429) is not treated as a limit.
const limitWording = /\b(?:usage limit reached|you(?:'|’)ve (?:hit|reached) your (?:[\w-]+ ){0,3}limit|rate_limit_error)\b/i;

export const claudeNotice = {
  taskFailed: 'Claude Code 后台任务失败',
  taskLimited: 'Claude Code 后台任务因用量或速率限制未完成，请稍后再试',
  requestFailed: 'Claude Code 请求失败',
  requestLimited: 'Claude Code 已达到用量或速率限制，请稍后再试',
  requestAuth: 'Claude Code 请求失败：认证无效，请在本机重新登录',
  requestBilling: 'Claude Code 请求失败：账户计费或额度问题',
  requestInvalid: 'Claude Code 请求失败：请求被拒绝',
  requestServer: 'Claude Code 请求失败：服务端错误，请稍后再试',
  requestTooLong: 'Claude Code 请求失败：上下文过长，请压缩或新开会话',
  requestOutput: 'Claude Code 回复超出输出长度上限',
};

// Error kinds Claude Code puts on synthetic assistant messages; each keeps its failure type without the raw upstream text.
const errorKinds: Record<string, string> = {
  rate_limit: claudeNotice.requestLimited, authentication_failed: claudeNotice.requestAuth, billing_error: claudeNotice.requestBilling,
  invalid_request: claudeNotice.requestInvalid, server_error: claudeNotice.requestServer, max_output_tokens: claudeNotice.requestOutput,
};

/** Synthetic assistant error (`isApiErrorMessage` in transcripts, `error` on stream frames) as one safe line; null for normal replies. */
export function claudeApiErrorNotice(row: Record<string, unknown>, body: string) {
  const kind = text(row.error);
  if (row.isApiErrorMessage !== true && !kind) return null;
  const trimmed = body.trim();
  if (/^Claude AI usage limit reached\|\d+$/.test(trimmed) || limitWording.test(trimmed)) return claudeNotice.requestLimited;
  if (/^Prompt is too long\b/i.test(trimmed)) return claudeNotice.requestTooLong;
  return Object.hasOwn(errorKinds, kind) ? errorKinds[kind] : claudeNotice.requestFailed;
}

type UserRow =
  | { kind: 'prompt' | 'command'; text: string }
  | { kind: 'notice'; text: string | null }
  | { kind: 'interrupt' | 'hidden' };

/**
 * Classifies a native `type: user` row; null means it carries no user text (tool results, image-only rows).
 * `afterCommand` is true when the previous user row was a slash command: only then is a bare
 * `<local-command-stdout>` that command's output rather than something the user pasted.
 */
function userRow(row: Record<string, unknown>, afterCommand: boolean): UserRow | null {
  if (row.type !== 'user' || row.toolUseResult) return null;
  const body = content(asObject(row.message).content);
  if (!body.trim()) return null;
  // Flags only Claude Code itself writes (local-command caveat, expanded command prompts, compact summaries).
  if (row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return { kind: 'hidden' };
  const trimmed = body.trim();
  if (trimmed === '[Request interrupted by user]' || trimmed === '[Request interrupted by user for tool use]') return { kind: 'interrupt' };
  const tasks = taskNotifications(body);
  if (tasks) {
    const failed = tasks.filter((task) => task.status === 'failed');
    return { kind: 'notice', text: !failed.length ? null
      : failed.some((task) => limitWording.test(task.text)) ? claudeNotice.taskLimited : claudeNotice.taskFailed };
  }
  if (afterCommand && elements(trimmed, ['local-command-stdout', 'local-command-stderr'])?.size) return { kind: 'hidden' };
  // Native command rows always carry both name and message; the message is the name without its slash.
  const command = elements(trimmed, ['command-name', 'command-message', 'command-args']);
  const name = command?.get('command-name')?.trim() ?? '';
  const bare = name.replace(/^\//, '');
  if (/^\/?[\w:.-]+$/.test(name) && command?.get('command-message')?.trim().startsWith(bare)) {
    return { kind: 'command', text: ['/' + bare, command.get('command-args')?.trim()].filter(Boolean).join(' ') };
  }
  return { kind: 'prompt', text: body };
}

async function sessionTag(path: string, size: number, sessionId: string) {
  const length = Math.min(size, 2 * 1024 * 1024);
  const start = size - length;
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    for (let i = lines.length - 1; i >= (start === 0 ? 0 : 1); i--) {
      if (!lines[i].includes('"tag"')) continue;
      let row: Record<string, unknown>;
      try { row = asObject(JSON.parse(lines[i])); } catch { continue; }
      if (row.type !== 'tag' || row.sessionId !== sessionId || row.isSidechain) continue;
      if (typeof row.tag === 'string') return row.tag.trim().slice(0, 255) || null;
      if (row.tag == null) return null;
    }
    return start === 0 && bytesRead === length ? null : undefined;
  } finally { await file.close(); }
}

async function thread(path: string, id: string, roots: string[], organization = false) {
  const at = await lstat(path).catch(() => null);
  if (!at?.isFile()) return null;
  const verified = await assertAllowed(path, [transcriptDirectory()]).catch(() => null);
  if (!verified) return null;
  // Title: the first real prompt; else the first slash command; else empty so the client shows the project name.
  // A session whose prefix holds only internal rows stays listed and resumable, as before.
  let found: { cwd: string; name: string } | null = null;
  let command = '', afterCommand = false;
  for await (const row of transcript(verified, true)) {
    if (row.type !== 'user' || row.sessionId !== id || typeof row.cwd !== 'string') continue;
    const kind = userRow(row, afterCommand);
    if (!kind) continue;
    if (kind.kind !== 'hidden') afterCommand = kind.kind === 'command';
    const cwd = await assertAllowed(row.cwd, roots).catch(() => null);
    if (!cwd) return null;
    found ??= { cwd, name: '' };
    const name = kind.kind === 'prompt' || kind.kind === 'command' ? kind.text.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    if (kind.kind === 'command') command ||= name;
    if (kind.kind === 'prompt' && name) { found = { cwd, name }; break; }
  }
  if (!found) return null;
  found.name ||= command;
  const tag = organization ? await sessionTag(verified, at.size, id).catch(() => undefined) : undefined;
  return { id, name: found.name, cwd: found.cwd, path: verified, modelProvider: 'claude', updatedAt: Math.floor(at.mtimeMs / 1000), status: { type: 'notLoaded' },
    organization: tag === undefined ? undefined : { tag } };
}

export async function readClaudeThread(id: string, cwd: string, organization = false) {
  if (!uuid.test(id)) return null;
  return thread(resolve(transcriptDirectory(), projectKey(cwd), id + '.jsonl'), id, [cwd], organization);
}

export async function listClaudeThreads(roots: string[], cursor: string | null, cwd?: string, organization = false) {
  const base = transcriptDirectory();
  const dirs = cwd ? [projectKey(cwd)] : (await readdir(base, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const candidates = [];
  for (const dir of dirs) {
    const directory = resolve(base, dir);
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const id = basename(entry.name, '.jsonl');
      if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !uuid.test(id)) continue;
      const path = resolve(directory, entry.name);
      const at = await stat(path).catch(() => null);
      if (at) candidates.push({ path, id, at: at.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  const after = cursor ? /^(\d+(?:\.\d+)?):([0-9a-f-]+)$/i.exec(cursor) : null;
  const offset = after ? candidates.findIndex((row) => row.at < Number(after[1]) || row.at === Number(after[1]) && row.id > after[2]) : 0;
  if (offset === -1) return { data: [], nextCursor: null };
  const page = candidates.slice(offset, offset + 30);
  const data = await Promise.all(page
    .map(async ({ path, id }) => thread(path, id, roots, organization).catch(() => null)));
  const last = page.at(-1);
  return { data: data.filter((row): row is NonNullable<typeof row> => row !== null),
    nextCursor: last && offset + page.length < candidates.length ? `${last.at}:${last.id}` : null };
}

export async function readClaudeTurns(id: string, cwd: string, cursor: string | null, limit: number) {
  const summary = await readClaudeThread(id, cwd);
  if (!summary) return { data: [], nextCursor: null };
  if ((await stat(summary.path)).size > 64 * 1024 * 1024) throw new CodexRejected('这条 Claude Code 历史过大，请在本机查看');
  const turns: Array<{ id: string; status: 'completed' | 'interrupted'; items: Array<Record<string, unknown>> }> = [];
  let current: typeof turns[number] | undefined;
  let foundCursor = !cursor, afterCommand = false;
  for await (const row of transcript(summary.path)) {
    const message = asObject(row.message);
    const key = text(row.uuid);
    const body = content(message.content).slice(0, HARNESS_TEXT_LIMIT);
    if (row.sessionId !== id || !key || !body) continue;
    const user = userRow(row, afterCommand);
    if (user && user.kind !== 'hidden') afterCommand = user.kind === 'command';
    if (user?.kind === 'prompt' || user?.kind === 'command') {
      if (key === cursor) { foundCursor = true; break; }
      const prompt = user.kind === 'prompt' ? body : user.text.slice(0, HARNESS_TEXT_LIMIT);
      current = { id: key, status: 'interrupted', items: [{ id: key, clientId: key, type: 'userMessage', content: [{ type: 'text', text: prompt }] }] };
      turns.push(current);
      if (turns.length > limit + 1) turns.shift();
    } else if (user?.kind === 'interrupt') {
      if (current) current.status = 'interrupted';
    } else if (user?.kind === 'notice') {
      // Background-task wake-ups belong to the turn they report on; only failures leave a one-line status.
      if (current && user.text) current.items.push({ id: key, type: 'agentMessage', phase: 'commentary', text: user.text });
    } else if (row.type === 'assistant' && current) {
      current.status = 'completed';
      const notice = claudeApiErrorNotice(row, body);
      const part = notice ? { id: text(message.id) || key, type: 'agentMessage', phase: 'commentary', text: notice }
        : { id: text(message.id) || key, type: 'agentMessage', text: body };
      const index = current.items.findIndex((item) => item.id === part.id);
      if (index === -1) current.items.push(part); else current.items[index] = part;
    }
  }
  if (!foundCursor) throw new CodexRejected('历史页已变化，请从最新一页重新读取');
  const data = turns.reverse().slice(0, limit);
  return { data, nextCursor: turns.length > limit ? data.at(-1)?.id ?? null : null };
}
