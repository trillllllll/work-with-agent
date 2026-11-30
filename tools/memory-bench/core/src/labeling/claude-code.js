// Optional Claude Code label executor. Sends one lane of one case to a Claude Code CLI the caller pinned explicitly.
//
// Refused unless ALL of these are given: externalSend === true, an absolute CLI path, the CLI file's sha256
// (pinned, so a swapped binary is refused), and an explicit model id. Nothing is spawned before these checks pass.
//
// Isolation per attempt (every retry is a new attempt):
//   - a brand-new process; never --resume/--continue; --no-session-persistence
//   - fresh empty temp dir used as both cwd and HOME → no ~/.claude settings, CLAUDE.md memory, skills, MCP config,
//     project files or earlier sessions are visible; the dir is deleted afterwards
//   - --tools "" (no tools), --strict-mcp-config with an empty server list, --setting-sources "" , --disable-slash-commands
//   - env is rebuilt from scratch: PATH (system + this node's dir), HOME/TMPDIR = the temp dir, telemetry off, plus only
//     the credential variable names listed in passEnv (allowlisted names, values never logged)
//   - the prompt carries only this lane's task (buildTask output) on stdin, never in argv
// Output: --output-format json (+ --json-schema). The label is validated by validateLabel like any provider.
// Flag names follow the Claude Code CLI as documented at the time of writing; verify them with `claude --help`
// on the installed version before a real run (see README). An unknown flag makes the CLI exit before any request.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { BenchError, sha256 } from '../util.js';
import { VERDICTS } from './adapter.js';

export const PASS_ENV_ALLOWED = Object.freeze(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']);
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_OUTPUT = 512 * 1024;

export const LABEL_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'evidenceIds', 'reason'],
  properties: {
    verdict: { type: 'string', enum: VERDICTS },
    evidenceIds: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string', maxLength: 2000 },
  },
});

export const SYSTEM_PROMPT = [
  '你是检索评测的标注员。输入是一道题的 JSON：question、asOf、candidates（候选记忆），可能还有 context。',
  '判断候选里有没有能回答问题的证据。只能引用 candidates 里 eligible=true 的 id；context 只用于理解提问意图，不是证据。',
  'verdict 取 supports（有证据，evidenceIds 非空）、irrelevant（候选与问题无关）、insufficient（相关但不足以回答）。',
  '只输出一个 JSON 对象 {"verdict","evidenceIds","reason"}，不要输出其它文字。不要调用工具。',
].join('\n');

export const CLAUDE_ISOLATION_ARGS = Object.freeze([
  '--print',
  '--output-format', 'json',
  '--no-session-persistence',
  '--tools', '',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
  '--setting-sources', '',
  '--disable-slash-commands',
]);

/** Validate the opt-in. Returns a frozen executor config; throws before anything is spawned. */
export function resolveClaudeConfig(opts = {}) {
  const refuse = (m) => new BenchError('EXTERNAL_SEND_REFUSED', m, 400);
  if (opts.externalSend !== true) throw refuse('claude-code 会把题目原文发给外部模型；默认拒绝。确认后需显式传 --allow-external-send');
  if (typeof opts.cli !== 'string' || !isAbsolute(opts.cli)) throw refuse('需要 --claude-cli <绝对路径>');
  if (typeof opts.cliSha256 !== 'string' || !SHA_RE.test(opts.cliSha256)) throw refuse('需要 --claude-cli-sha256 <64 位小写十六进制>，用于钉住受信 CLI');
  if (typeof opts.model !== 'string' || !MODEL_RE.test(opts.model)) throw refuse('需要显式 --model <模型 ID>');
  let real;
  try {
    real = realpathSync(opts.cli);
  } catch {
    throw refuse('CLI 路径不存在');
  }
  const st = statSync(real);
  if (!st.isFile()) throw refuse('CLI 路径不是文件');
  if ((st.mode & 0o002) !== 0) throw refuse('CLI 文件对所有用户可写，不受信');
  const actual = sha256(readFileSync(real));
  if (actual !== opts.cliSha256) throw refuse('CLI 文件哈希与 --claude-cli-sha256 不一致，拒绝运行');
  const passEnv = [...new Set(opts.passEnv ?? [])];
  for (const name of passEnv) if (!PASS_ENV_ALLOWED.includes(name)) throw refuse(`--pass-env 只允许 ${PASS_ENV_ALLOWED.join('、')}`);
  return Object.freeze({ cli: opts.cli, realCli: real, cliSha256: actual, model: opts.model, passEnv: Object.freeze(passEnv) });
}

export function claudeProviderId(cfg) {
  return `claude-code@${cfg.model.replace(/[^A-Za-z0-9._-]/g, '_')}+cli.${cfg.cliSha256.slice(0, 12)}`;
}

export function claudeArgs(cfg) {
  return [...CLAUDE_ISOLATION_ARGS, '--model', cfg.model, '--system-prompt', SYSTEM_PROMPT, '--json-schema', JSON.stringify(LABEL_JSON_SCHEMA)];
}

function buildEnv(cfg, home) {
  const env = {
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: home,
    TMPDIR: home,
    LANG: 'en_US.UTF-8',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  for (const name of cfg.passEnv) if (typeof process.env[name] === 'string') env[name] = process.env[name];
  return env;
}

/** Pull the label object out of the CLI's JSON envelope. */
export function parseClaudeOutput(stdout) {
  let env;
  try {
    env = JSON.parse(stdout);
  } catch {
    return { error: 'cli output is not JSON' };
  }
  if (!env || typeof env !== 'object') return { error: 'cli output is not an object' };
  if (env.is_error === true || (env.subtype && env.subtype !== 'success')) return { error: `cli reported error (${String(env.subtype ?? 'is_error').slice(0, 40)})` };
  if (env.structured_output && typeof env.structured_output === 'object') return { label: env.structured_output };
  if (typeof env.result === 'string') {
    const text = env.result.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      return { label: JSON.parse(text) };
    } catch {
      return { error: 'cli result is not a JSON label' };
    }
  }
  return { error: 'cli output has no result' };
}

/** One attempt = one new process with its own empty HOME/cwd. Resolves {ok,label}|{ok:false,error}, plus pid. */
export function runClaudeAttempt(cfg, { task, timeoutMs }) {
  return new Promise((resolve) => {
    const home = mkdtempSync(join(tmpdir(), 'mb-claude-'));
    const child = spawn(cfg.cli, claudeArgs(cfg), { cwd: home, env: buildEnv(cfg, home), stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    let out = '';
    let size = 0;
    let done = false;
    const kill = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    };
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) kill();
      rmSync(home, { recursive: true, force: true });
      resolve({ ...r, pid: child.pid ?? null });
    };
    const timer = setTimeout(() => finish({ ok: false, error: `timeout after ${timeoutMs}ms` }), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > MAX_OUTPUT) return finish({ ok: false, error: 'cli output too large' });
      out += d;
    });
    child.on('error', (e) => finish({ ok: false, error: `spawn failed: ${e.code ?? 'error'}` }));
    child.on('close', (code, signal) => {
      if (done) return;
      // stderr is deliberately not captured: it could echo prompt text into the bench DB.
      if (code !== 0) return finish({ ok: false, error: `cli exited (${code ?? signal})` });
      const p = parseClaudeOutput(out);
      finish(p.error ? { ok: false, error: p.error } : { ok: true, label: p.label });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(task));
  });
}
