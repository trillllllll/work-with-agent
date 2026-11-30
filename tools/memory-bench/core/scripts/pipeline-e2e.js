// Offline end-to-end check of the real-data pipeline, on synthetic data only:
// synthetic Dovun SQLite → read-only export (preview, filters, exclusions) → bench import →
// Claude Code label adapter against a simulated CLI (isolation, retries, timeout, validation, refusal) →
// review → freeze → export-queries → current-retrieval baseline (asOf/scope, drift guard, gold refusal) →
// evaluate (out-of-pool reporting). No network, no real CLI, no production data. Temp files are removed.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { submitReview } from '../src/cases.js';
import { CORE_DIR, openDb } from '../src/db.js';
import { REPO_ROOT, parseQueries, runBaseline, resultsNdjson } from '../src/dovun/baseline.js';
import { buildExport, toNdjson } from '../src/dovun/export.js';
import { SOURCE_FILES, checkParity } from '../src/dovun/parity.js';
import { assertSnapshotPath, openDovunSnapshot } from '../src/dovun/source.js';
import { evaluateRun } from '../src/evaluate.js';
import { exportQueries, freezeDataset } from '../src/freeze.js';
import { CLAUDE_ISOLATION_ARGS, PASS_ENV_ALLOWED } from '../src/labeling/claude-code.js';
import { runLabeling } from '../src/labeling/runner.js';
import { importSnapshot } from '../src/snapshot.js';
import { sha256 } from '../src/util.js';
import { Q, buildSyntheticDovun } from './lib/synthetic-dovun.js';

let step = 0;
const ok = (msg) => process.stdout.write(`ok ${++step} - ${msg}\n`);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const dq = (m) => `dq-${m}`;

const root = mkdtempSync(join(tmpdir(), 'memory-bench-pipeline-'));
const dovunFile = join(root, 'dovun-copy.db');
const simDir = join(root, 'sim');
let bench;
const savedEnv = { DOVUN_DATA_DIR: process.env.DOVUN_DATA_DIR, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, MB_SHOULD_NOT_PASS: process.env.MB_SHOULD_NOT_PASS };
try {
  buildSyntheticDovun(dovunFile);

  // 1. Snapshot guards: live data dir and inconsistent copies are refused; the input file is never modified.
  const live = join(root, 'live');
  mkdirSync(live);
  copyFileSync(dovunFile, join(live, 'dovun.db'));
  process.env.DOVUN_DATA_DIR = live;
  assert.throws(() => assertSnapshotPath(join(live, 'dovun.db')), (e) => e.code === 'LIVE_DATA_REFUSED');
  if (savedEnv.DOVUN_DATA_DIR === undefined) delete process.env.DOVUN_DATA_DIR;
  else process.env.DOVUN_DATA_DIR = savedEnv.DOVUN_DATA_DIR;
  const walCopy = join(root, 'wal-copy.db');
  copyFileSync(dovunFile, walCopy);
  writeFileSync(`${walCopy}-wal`, '');
  assert.throws(() => openDovunSnapshot(walCopy), (e) => e.code === 'SNAPSHOT_NOT_CONSISTENT');
  assert.throws(() => openDovunSnapshot(join(root, 'missing.db')), (e) => e.code === 'NOT_FOUND');
  const inputHash = sha256(readFileSync(dovunFile));
  ok('snapshot: live data dir refused, -wal sidecar refused, missing file refused');

  // 2. Export: preview has no text; filters, limit and exclusions; candidate pool = full scope at asOf.
  const snap = openDovunSnapshot(dovunFile);
  let built;
  try {
    const preview = buildExport(snap, {}).report;
    assert.ok(!JSON.stringify(preview).includes('团子'), 'preview must not carry source text');
    assert.deepEqual(preview.cases.map((c) => c.caseId), [Q.cat, Q.backupOld, Q.backupNew, Q.trivial, Q.office, Q.allScope, Q.cleared].map(dq));
    assert.deepEqual(preview.excluded, { has_attachments: 1, no_run_context: 1, credential_in_candidate: 1, memory_state_unknown_at_asof: 1 });
    assert.equal(preview.droppedContextMessages.credential, 1);
    assert.equal(preview.droppedContextMessages.internal_markup, 1);
    assert.equal(preview.droppedContextMessages.empty, 1);
    assert.deepEqual(preview.credentialMemoryIds, ['mem-secret']);
    assert.deepEqual(preview.unknownStateMemoryIds, ['mem-nohist']);
    const limited = buildExport(snap, { limit: 2 }).report;
    assert.equal(limited.selected, 2);
    assert.equal(limited.excluded.over_limit, 7, 'cap applies before per-case checks: 9 candidates - 2');
    assert.deepEqual(buildExport(snap, { topic: 'syn-topic-a' }).report.cases.map((c) => c.caseId), [dq(Q.backupOld), dq(Q.backupNew)]);
    assert.equal(buildExport(snap, { identity: 'study' }).report.excluded.identity_without_memory_recall, 1);
    assert.throws(() => buildExport(snap, { limit: 501 }), /limit/);

    built = buildExport(snap, {}, { snapshotVersion: 'syn-export-1' });
    const byId = new Map(built.cases.map((c) => [c.id, c]));
    const ev = (m) => byId.get(dq(m)).evidence;
    const text = (m, id) => ev(m).find((e) => e.id === id)?.text;
    assert.match(text(Q.backupOld, 'mem-backup'), /两点/, 'asOf before the edit sees revision 1');
    assert.match(text(Q.backupNew, 'mem-backup'), /三点/, 'asOf after the edit sees revision 2');
    assert.equal(ev(Q.backupOld).find((e) => e.id === 'mem-backup').locator.ref, 'mem-backup@r1');
    assert.ok(!ev(Q.cat).some((e) => ['mem-retired', 'mem-late', 'mem-study', 'mem-other-topic', 'mem-backup'].includes(e.id)), 'scope, status and asOf filters');
    assert.ok(!ev(Q.cleared).some((e) => e.id === 'mem-backup'), 'cleared context drops the topic, like assemble.ts');
    assert.ok(!ev(Q.allScope).some((e) => e.id === 'mem-backup'), 'scope all = inbox only');
    assert.equal(ev(Q.cat).length, 8, 'inbox pool: cat, rule, 6 fillers');
    const office = byId.get(dq(Q.office));
    assert.ok(office.context.some((c) => c.phase === 'after' && c.text.includes('十二层')), 'future context kept for intent');
    assert.ok(!office.evidence.some((e) => e.id === 'mem-late'), 'memory created after asOf is not a candidate');
    const all = JSON.stringify(built.cases);
    for (const banned of ['hunter2xyz', 'sk-synthetic', 'system-reminder', 'memory_read', 'att-1', 'matches']) assert.ok(!all.includes(banned), `export must not contain ${banned}`);
  } finally {
    snap.close();
  }
  assert.equal(sha256(readFileSync(dovunFile)), inputHash, 'snapshot file unchanged');
  for (const s of ['-wal', '-shm', '-journal']) assert.ok(!existsSync(dovunFile + s), `no ${s} created next to the snapshot`);
  ok('export: preview without text, filters/limit, exclusions, asOf revisions, scope semantics, input untouched');

  // 3. Import into the bench.
  bench = openDb(join(root, 'bench.sqlite'));
  const rep = importSnapshot(bench, toNdjson(built));
  assert.equal(rep.status, 'imported', JSON.stringify(rep.errors));
  assert.equal(rep.imported, 7);
  ok('bench import of the exported snapshot');

  // 4. Claude Code adapter: refusal first (nothing spawned), then a simulated CLI.
  mkdirSync(simDir);
  const cli = join(simDir, 'claude');
  copyFileSync(join(CORE_DIR, 'fixtures', 'fake-claude-cli.mjs'), cli);
  chmodSync(cli, 0o700);
  const cliSha256 = sha256(readFileSync(cli));
  const model = 'sim-model-1';
  const behavior = {
    model,
    byKey: {
      '数据库备份几点开始？|a': { mode: 'fail-first' },
      '数据库备份现在几点？|b': { mode: 'invalid-first' },
      '新办公室在哪里？|a': { mode: 'hang' },
      '好的|b': { mode: 'error-envelope' },
    },
  };
  writeFileSync(join(simDir, 'behavior.json'), JSON.stringify(behavior));
  const claude = { externalSend: true, cli, cliSha256, model, passEnv: ['ANTHROPIC_API_KEY'] };
  const refused = async (c, re) => assert.rejects(runLabeling(bench, { provider: 'claude-code', claude: c }), (e) => e.code === 'EXTERNAL_SEND_REFUSED' && re.test(e.message));
  await refused({ ...claude, externalSend: false }, /默认拒绝/);
  await refused({ ...claude, externalSend: undefined }, /默认拒绝/);
  await refused({ ...claude, cli: 'claude' }, /绝对路径/);
  await refused({ ...claude, cliSha256: '0'.repeat(64) }, /哈希/);
  await refused({ ...claude, model: undefined }, /model/);
  await refused({ ...claude, passEnv: ['HOME'] }, /pass-env/);
  assert.ok(!existsSync(join(simDir, 'calls.ndjson')), 'refused runs must not start the CLI');
  assert.equal(bench.prepare("SELECT COUNT(*) n FROM label_jobs WHERE status != 'queued'").get().n, 0);
  ok('claude-code: refused without explicit send, absolute path, pinned sha256, model, allowlisted env; nothing spawned');

  process.env.ANTHROPIC_API_KEY = 'sim-not-a-real-key';
  process.env.MB_SHOULD_NOT_PASS = 'leak';
  const s1 = await runLabeling(bench, { provider: 'claude-code', claude, concurrency: 3, timeoutMs: 1500, maxAttempts: 2 });
  assert.deepEqual(s1, { jobs: 14, succeeded: 12, failed: 2, attempts: 18 });
  const failed = bench.prepare("SELECT case_id || ':' || lane AS k, last_error FROM label_jobs WHERE status='failed' ORDER BY k").all();
  assert.deepEqual(failed.map((f) => f.k), [`${dq(Q.trivial)}:b`, `${dq(Q.office)}:a`]);
  assert.match(failed[0].last_error, /cli reported error/);
  assert.match(failed[1].last_error, /timeout/);
  const attemptErr = (m, lane) => bench.prepare('SELECT error FROM label_attempts WHERE case_id=? AND lane=? AND attempt=1').get(dq(m), lane).error;
  assert.match(attemptErr(Q.backupOld, 'a'), /cli exited \(1\)/);
  assert.match(attemptErr(Q.backupNew, 'b'), /^invalid output/);
  writeFileSync(join(simDir, 'behavior.json'), JSON.stringify({ model, byKey: {} }));
  const s2 = await runLabeling(bench, { provider: 'claude-code', claude, timeoutMs: 1500, maxAttempts: 2, retryFailed: true });
  assert.deepEqual(s2, { jobs: 2, succeeded: 2, failed: 0, attempts: 2 });
  assert.match(bench.prepare('SELECT provider FROM label_attempts LIMIT 1').get().provider, /^claude-code@sim-model-1\+cli\.[0-9a-f]{12}$/);

  const calls = readFileSync(join(simDir, 'calls.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 20, 'one process per attempt, retries included');
  assert.equal(new Set(calls.map((c) => c.pid)).size, 20);
  assert.equal(new Set(calls.map((c) => c.cwd)).size, 20, 'fresh cwd per attempt');
  const questions = built.cases.map((c) => c.question);
  const allowedEnv = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', ...PASS_ENV_ALLOWED]);
  for (const c of calls) {
    assert.equal(c.homeReal, c.cwd, 'HOME is the fresh temp dir: no ~/.claude settings, memory, skills or sessions');
    assert.deepEqual(c.cwdEntriesAtStart, [], 'cwd starts empty');
    assert.ok(!existsSync(c.cwd), 'temp dir removed after the attempt');
    assert.ok(c.envKeys.includes('ANTHROPIC_API_KEY'), 'allowlisted credential passed');
    assert.ok(!c.envKeys.includes('MB_SHOULD_NOT_PASS'), 'other env not passed');
    for (const k of c.envKeys) assert.ok(allowedEnv.has(k) || k.startsWith('__CF'), `unexpected env ${k}`);
    for (let i = 0; i < CLAUDE_ISOLATION_ARGS.length; i++) assert.equal(c.argv[i], CLAUDE_ISOLATION_ARGS[i]);
    assert.ok(!c.argv.some((a) => ['--resume', '--continue', '-c', '-r'].includes(a)));
    assert.ok(!c.argv.some((a) => questions.some((q) => a.includes(q))), 'task text never in argv');
    const task = JSON.parse(c.prompt);
    assert.ok(!c.prompt.includes('dq-'), 'no case IDs or other bookkeeping in the prompt');
    if (task.lane === 'a') {
      assert.equal(task.context, undefined, 'lane A sees no context');
      assert.deepEqual(Object.keys(task).sort(), ['asOf', 'candidates', 'lane', 'question', 'rules', 'schema']);
      assert.ok(questions.filter((q) => c.prompt.includes(q)).length === 1, 'lane A prompt carries only its own question');
    } else {
      assert.deepEqual(Object.keys(task).sort(), ['asOf', 'candidates', 'context', 'lane', 'question', 'rules', 'schema']);
    }
  }
  ok('claude-code: fresh process/cwd/HOME per attempt, isolation flags, env allowlist, timeout, retry, schema validation');

  // 5. Review → freeze → queries.
  const review = (m, decision, groups) => submitReview(bench, dq(m), { expectedRevision: 2, requestId: `req-${m}-0001`, decision, goldEvidenceGroups: groups, note: '' });
  review(Q.cat, 'answerable', [['mem-cat']]);
  review(Q.backupOld, 'answerable', [['mem-backup']]);
  review(Q.backupNew, 'answerable', [['mem-backup']]);
  review(Q.trivial, 'needs_clarification', []);
  review(Q.office, 'unanswerable', []);
  review(Q.allScope, 'answerable', [['mem-cat']]);
  review(Q.cleared, 'unanswerable', []);
  const fz = freezeDataset(bench, { version: 'syn-frozen-1' });
  assert.equal(fz.caseCount, 6);
  const queriesText = `${exportQueries(bench, fz.version).map((q) => JSON.stringify(q)).join('\n')}\n`;
  ok('review and freeze');

  // 6. Baseline: drift guard, gold refusal, then the run.
  const parity = checkParity(REPO_ROOT);
  assert.ok(parity.ok, `port must match the TS source:\n${parity.problems.join('\n')}`);
  const drifted = join(root, 'drifted');
  for (const rel of Object.values(SOURCE_FILES)) {
    mkdirSync(join(drifted, dirname(rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(drifted, rel));
  }
  const recallTs = join(drifted, SOURCE_FILES.recall);
  writeFileSync(recallTs, readFileSync(recallTs, 'utf8').replace('export const RECALL_TOP_K = 5;', 'export const RECALL_TOP_K = 6;'));
  const snap2 = openDovunSnapshot(dovunFile);
  let base;
  try {
    assert.throws(() => runBaseline(snap2, queriesText, { repoRoot: drifted }), (e) => e.code === 'RETRIEVER_DRIFT' && e.extra.errors.some((p) => p.includes('RECALL_TOP_K')));
    const withGold = queriesText.replace('"scopeLabel"', '"goldEvidenceGroups":[["mem-cat"]],"scopeLabel"');
    assert.throws(() => runBaseline(snap2, withGold), (e) => e.code === 'GOLD_INPUT_REFUSED');
    assert.throws(() => parseQueries('{"caseId":"x","question":"q","asOf":"2026-10-10T00:00:00Z","scopeLabel":"dovun:work:inbox","decision":"answerable"}'), (e) => e.code === 'GOLD_INPUT_REFUSED');
    assert.throws(() => runBaseline(snap2, '{"caseId":"x","question":"q","asOf":"2026-10-10T00:00:00Z","scopeLabel":"some-label"}'), (e) => e.code === 'INVALID_QUERIES');
    base = runBaseline(snap2, queriesText);
  } finally {
    snap2.close();
  }
  const r = new Map(base.results.map((x) => [x.caseId, x]));
  assert.deepEqual(r.get(dq(Q.cat)).retrieved, ['mem-cat', 'mem-rule']);
  assert.deepEqual(r.get(dq(Q.cat)).coreIds, ['mem-rule']);
  assert.equal(r.get(dq(Q.cat)).skipped, null, 'filler makes the pool exceed the budget, so ranking runs');
  assert.deepEqual(r.get(dq(Q.backupOld)).retrieved, ['mem-backup', 'mem-rule']);
  assert.deepEqual(r.get(dq(Q.allScope)).retrieved, ['mem-rule'], '团子 alone is one 2-char hit, below the gate');
  assert.deepEqual(r.get(dq(Q.cleared)).retrieved, ['mem-rule']);
  assert.match(base.meta.retriever, /^dovun-recall@port1\+src\.[0-9a-f]{12}$/);
  assert.equal(base.meta.snapshotSha256, inputHash);
  assert.equal(base.meta.datasetVersion, fz.version);
  assert.ok(base.meta.equivalence.claim.includes('不是线上实测'));
  ok('baseline: parity with TS source, drift refused, gold input refused, asOf/scope results');

  // 7. Evaluate, with out-of-pool reporting.
  const run = evaluateRun(bench, { datasetVersion: fz.version, retriever: base.meta.retriever, k: 5, resultsText: resultsNdjson(base.results) });
  close(run.metrics.recallAtK, 0.75);
  close(run.metrics.precisionAtK, 0.15);
  close(run.metrics.noEvidenceFalsePositiveRate, 1);
  assert.equal(run.metrics.caseCount, 6);
  assert.deepEqual(run.poolCheck, { outOfPoolIds: 0, ineligibleIds: 0, cases: [] });
  const tampered = base.results.map((x) => (x.caseId === dq(Q.cat) ? { ...x, retrieved: ['mem-other-topic', ...x.retrieved] } : x));
  const run2 = evaluateRun(bench, { datasetVersion: fz.version, retriever: 'tampered@1', k: 5, resultsText: resultsNdjson(tampered) });
  assert.deepEqual(run2.poolCheck.cases, [{ caseId: dq(Q.cat), outOfPool: ['mem-other-topic'], ineligible: [] }]);
  close(run2.metrics.precisionAtK, 0.15);
  assert.equal(bench.prepare('SELECT COUNT(*) n FROM run_pool_findings WHERE run_id = ?').get(run2.id).n, 1);
  assert.throws(() => evaluateRun(bench, { datasetVersion: fz.version, retriever: 'tampered@2', k: 5, resultsText: resultsNdjson(tampered), strictPool: true }), (e) => e.code === 'OUT_OF_POOL');
  ok('evaluate: metrics on the baseline, out-of-pool IDs reported and stored, --strict-pool rejects');

  process.stdout.write(`\npipeline e2e passed (${step} checks)\n`);
} finally {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  bench?.close();
  rmSync(root, { recursive: true, force: true });
}
