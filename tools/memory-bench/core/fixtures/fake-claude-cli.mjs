#!/usr/bin/env node
// Simulated Claude Code CLI for tests. Never contacts any service.
// The test copies this file into a temp dir next to behavior.json, chmods it, and pins its sha256.
// Every invocation appends what it observed (argv, env keys, cwd/HOME and their contents, prompt) to calls.ndjson
// in its own directory, so the test can prove isolation. It refuses to run without the isolation flags.
//
// behavior.json: { "model": "...", "byKey": { "<question>|<lane>": { "mode": "...", "label"?: {...} } } }
// modes: label (default; bigram heuristic or the given label) | fail-first | invalid-first | hang | error-envelope
import { appendFileSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const behavior = JSON.parse(readFileSync(join(here, 'behavior.json'), 'utf8'));
const argv = process.argv.slice(2);

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;

const cwd = process.cwd();
appendFileSync(join(here, 'calls.ndjson'), `${JSON.stringify({
  pid: process.pid,
  argv,
  envKeys: Object.keys(process.env).sort(),
  cwd,
  home: process.env.HOME ?? null,
  homeReal: process.env.HOME ? realpathSync(process.env.HOME) : null,
  cwdEntriesAtStart: readdirSync(cwd),
  prompt: input,
})}\n`);

const has = (...seq) => argv.some((_, i) => seq.every((s, j) => argv[i + j] === s));
const required = [['--print'], ['--output-format', 'json'], ['--no-session-persistence'], ['--tools', ''], ['--strict-mcp-config'],
  ['--mcp-config', '{"mcpServers":{}}'], ['--setting-sources', ''], ['--disable-slash-commands'], ['--json-schema'], ['--system-prompt']];
if (!required.every((seq) => has(...seq)) || ['--resume', '-r', '--continue', '-c', '--session-id'].some((f) => argv.includes(f))) {
  process.stderr.write('fake-claude: isolation flags missing or resume requested\n');
  process.exit(2);
}
const model = argv[argv.indexOf('--model') + 1];
if (model !== behavior.model) process.exit(3);

const task = JSON.parse(input);
const key = `${task.question}|${task.lane}`;
const b = behavior.byKey?.[key] ?? { mode: 'label' };
// Attempt counter shared across processes: one byte appended per call for this key.
const counter = join(here, `count-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`);
appendFileSync(counter, 'x');
const attempt = statSync(counter).size;

const reply = (label, extra = {}) => {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(label), structured_output: label, session_id: `sim-${process.pid}`, ...extra }));
};

function bigrams(text) {
  const s = text.replace(/\s+/g, '');
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}
function heuristic() {
  const q = bigrams(task.question);
  const hit = task.candidates.filter((c) => c.eligible).map((c) => ({ id: c.id, n: [...bigrams(c.text)].filter((g) => q.has(g)).length })).filter((c) => c.n >= 2).sort((x, y) => y.n - x.n || x.id.localeCompare(y.id));
  return hit.length ? { verdict: 'supports', evidenceIds: [hit[0].id], reason: 'sim: overlap' } : { verdict: 'insufficient', evidenceIds: [], reason: 'sim: none' };
}

switch (b.mode) {
  case 'hang':
    setTimeout(() => {}, 1e9);
    break;
  case 'fail-first':
    if (attempt === 1) process.exit(1);
    reply(b.label ?? heuristic());
    break;
  case 'invalid-first':
    if (attempt === 1) reply({ verdict: 'maybe', evidenceIds: 'x' });
    else reply(b.label ?? heuristic());
    break;
  case 'error-envelope':
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }));
    break;
  default:
    reply(b.label ?? heuristic());
}
