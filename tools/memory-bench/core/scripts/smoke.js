// Offline end-to-end smoke: synthetic data only, temp DB outside the repo, loopback server on an ephemeral port.
// import → two-lane labeling (retry/timeout/invalid) → disagreement queue → review (idempotency, 409) →
// freeze → evaluate two retrievers → paired compare → GET /runs.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewHistory } from '../src/cases.js';
import { CORE_DIR, openDb } from '../src/db.js';
import { compareRuns, evaluateRun } from '../src/evaluate.js';
import { exportQueries, freezeDataset, loadFrozen } from '../src/freeze.js';
import { buildTask } from '../src/labeling/adapter.js';
import { runLabeling } from '../src/labeling/runner.js';
import { importSnapshot } from '../src/snapshot.js';
import { startServer } from '../src/server.js';

const fixture = (name) => readFileSync(join(CORE_DIR, 'fixtures', name), 'utf8');
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
let step = 0;
const ok = (msg) => process.stdout.write(`ok ${++step} - ${msg}\n`);

function http(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* static/plain */
          }
          resolve({ status: res.statusCode, headers: res.headers, json, text });
        });
      },
    );
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

const dir = mkdtempSync(join(tmpdir(), 'memory-bench-smoke-'));
const db = openDb(join(dir, 'bench.sqlite'));
let server;
try {
  // 1. Import
  const snap = fixture('synthetic-snapshot.ndjson');
  const rep = importSnapshot(db, snap);
  assert.equal(rep.status, 'imported', JSON.stringify(rep.errors));
  assert.equal(rep.imported, 6);
  assert.ok(rep.duplicates.some((d) => d.kind === 'evidence_text' && d.caseId === 'c02'));
  assert.ok(rep.duplicates.some((d) => d.kind === 'question' && d.caseIds.join() === 'c03,c06'));
  assert.ok(!JSON.stringify(rep).includes('花生'), 'report must not echo source text');
  assert.equal(importSnapshot(db, snap).status, 'unchanged');
  const tampered = snap.replace('我家猫叫团子。', '我家猫叫豆豆。');
  assert.equal(importSnapshot(db, tampered).status, 'rejected');
  const bad = importSnapshot(db, '{"type":"snapshot","schemaVersion":1,"snapshotVersion":"bad-1","exportedAt":"2026-01-01T00:00:00Z","readOnly":true}\n{"type":"case","id":"z1"}\n{oops');
  assert.equal(bad.status, 'rejected');
  assert.ok(bad.errors.length >= 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM snapshots WHERE version='bad-1'").get().n, 0);
  const c01row = db.prepare("SELECT evidence_json FROM cases WHERE id='c01'").get();
  assert.equal(JSON.parse(c01row.evidence_json).find((e) => e.id === 'c01-e3').eligible, false);
  ok('import: validation, duplicate report, immutable snapshot version, asOf eligibility');

  // 2. Lane isolation in task inputs
  const row = db.prepare("SELECT * FROM cases WHERE id='c01'").get();
  const ta = buildTask(row, 'a');
  const tb = buildTask(row, 'b');
  assert.equal(ta.context, undefined);
  assert.equal(tb.context.length, 2);
  assert.deepEqual(ta.candidates, tb.candidates);
  ok('lane A sees question+candidates only; lane B adds context');

  // 3. Labeling with transient failure, invalid output and a hang (timeout)
  const providerConfig = JSON.parse(fixture('synthetic-provider.json'));
  const s1 = await runLabeling(db, { providerConfig, concurrency: 3, timeoutMs: 1500, maxAttempts: 2 });
  assert.deepEqual(s1, { jobs: 12, succeeded: 11, failed: 1, attempts: 15 });
  const failed = db.prepare("SELECT case_id, lane, last_error FROM label_jobs WHERE status='failed'").all();
  assert.equal(failed.length, 1);
  assert.equal(`${failed[0].case_id}:${failed[0].lane}`, 'c06:a');
  assert.match(failed[0].last_error, /timeout/);
  const pids = db.prepare('SELECT worker_pid FROM label_attempts').all().map((r) => r.worker_pid);
  assert.equal(new Set(pids).size, pids.length, 'each attempt must run in a fresh process');
  assert.ok(db.prepare("SELECT error FROM label_attempts WHERE case_id='c05' AND lane='a' AND attempt=1").get().error.startsWith('invalid output'));
  const s2 = await runLabeling(db, { providerConfig: { ...providerConfig, hang: [] }, timeoutMs: 1500, maxAttempts: 2, retryFailed: true });
  assert.deepEqual(s2, { jobs: 1, succeeded: 1, failed: 0, attempts: 1 });
  ok('labeling: fresh process per attempt, timeout, validation, retry, retry-failed');

  // 4. API
  server = await startServer({ db, host: '127.0.0.1', port: 0 });
  const { port } = server.address();

  const dis = await http(port, 'GET', '/api/v1/cases');
  assert.equal(dis.status, 200);
  assert.equal(dis.headers['cache-control'], 'no-store');
  assert.deepEqual(dis.json.items.map((c) => c.id), ['c01', 'c02', 'c05']);
  assert.equal(dis.json.items[0].evidence, undefined);
  const pend = await http(port, 'GET', '/api/v1/cases?filter=pending&limit=4');
  assert.equal(pend.json.items.length, 4);
  const pend2 = await http(port, 'GET', `/api/v1/cases?filter=pending&limit=4&cursor=${pend.json.nextCursor}`);
  assert.deepEqual(pend2.json.items.map((c) => c.id), ['c05', 'c06']);
  assert.equal(pend2.json.nextCursor, undefined);
  assert.equal((await http(port, 'GET', '/api/v1/cases?filter=bogus')).json.error.code, 'BAD_REQUEST');

  const det = await http(port, 'GET', '/api/v1/cases/c01');
  const c01 = det.json.case;
  assert.equal(c01.revision, 2);
  assert.equal(c01.status, 'pending');
  assert.equal(c01.disagreement, true);
  assert.equal(c01.labels.a.verdict, 'supports');
  assert.equal(c01.context.length, 2);
  assert.equal(c01.evidence.length, 3);
  ok('API: disagreement queue default, filters, cursor paging, full detail, no-store');

  // Bad host / origin / media type
  assert.equal((await http(port, 'GET', '/api/v1/cases', { headers: { Host: 'evil.example' } })).status, 403);
  const review1 = { expectedRevision: 2, requestId: 'req-alice-0001', decision: 'answerable', goldEvidenceGroups: [['c01-e1', 'c01-e2']], note: '两条等价' };
  assert.equal((await http(port, 'PUT', '/api/v1/cases/c01/review', { body: review1, headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await http(port, 'PUT', '/api/v1/cases/c01/review', { body: JSON.stringify(review1), headers: { 'Content-Type': 'text/plain' } })).status, 415);
  // Future evidence cannot be gold
  const future = await http(port, 'PUT', '/api/v1/cases/c01/review', { body: { ...review1, requestId: 'req-alice-bad1', goldEvidenceGroups: [['c01-e3']] } });
  assert.equal(future.status, 422);
  assert.equal(future.json.error.code, 'INVALID_GOLD_EVIDENCE');
  ok('API: host/origin/content-type guards; ineligible gold rejected');

  // Review, idempotent retry, conflict
  const r1 = await http(port, 'PUT', '/api/v1/cases/c01/review', { body: review1 });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.case.revision, 3);
  assert.equal(r1.json.case.status, 'reviewed');
  assert.equal(r1.json.case.labels.b.evidenceIds.length, 2, 'model labels are kept after review');
  const r1again = await http(port, 'PUT', '/api/v1/cases/c01/review', { body: review1 });
  assert.equal(r1again.status, 200);
  assert.equal(r1again.json.case.revision, 3);
  const reuse = await http(port, 'PUT', '/api/v1/cases/c01/review', { body: { ...review1, note: '改了内容' } });
  assert.equal(reuse.status, 422);
  assert.equal(reuse.json.error.code, 'IDEMPOTENCY_KEY_REUSED');
  const bob = await http(port, 'PUT', '/api/v1/cases/c01/review', {
    body: { expectedRevision: 2, requestId: 'req-bob-0001', decision: 'unanswerable', goldEvidenceGroups: [], note: '' },
  });
  assert.equal(bob.status, 409);
  assert.equal(bob.json.error.code, 'REVISION_CONFLICT');
  assert.equal(bob.json.current.revision, 3);
  assert.equal(bob.json.current.review.decision, 'answerable');
  assert.equal(reviewHistory(db, 'c01').length, 1);
  ok('review: expectedRevision + requestId idempotency, second writer gets 409 with current');

  // Review the rest
  const put = async (id, rev, rid, decision, groups) => {
    const r = await http(port, 'PUT', `/api/v1/cases/${id}/review`, { body: { expectedRevision: rev, requestId: rid, decision, goldEvidenceGroups: groups, note: '' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.case;
  };
  await put('c02', 2, 'req-c02-00001', 'answerable', [['c02-e1'], ['c02-e2']]);
  await put('c03', 2, 'req-c03-00001', 'unanswerable', []);
  await put('c04', 2, 'req-c04-00001', 'answerable', [['c04-e1']]);
  await put('c05', 2, 'req-c05-00001', 'needs_clarification', []);
  // c06 stays pending.
  assert.equal((await http(port, 'GET', '/api/v1/cases?filter=reviewed')).json.items.length, 5);
  ok('remaining reviews accepted');

  // 5. Freeze
  const fz = freezeDataset(db);
  assert.equal(fz.caseCount, 4);
  assert.deepEqual(fz.excluded, { needsClarification: 1, pending: 1 });
  const frozenBefore = JSON.stringify(loadFrozen(db, fz.version).cases);
  await put('c04', 3, 'req-c04-00002', 'unanswerable', []);
  assert.equal(JSON.stringify(loadFrozen(db, fz.version).cases), frozenBefore, 'later reviews must not change a frozen version');
  assert.equal(reviewHistory(db, 'c04').length, 2);
  assert.throws(() => db.prepare("UPDATE frozen_cases SET decision='unanswerable'").run(), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM review_events').run(), /immutable/);
  const queries = exportQueries(db, fz.version);
  assert.equal(queries.length, 4);
  assert.ok(queries.every((q) => !('goldEvidenceGroups' in q) && !('decision' in q)));
  ok('freeze: evaluable reviewed cases only, immutable, history kept, queries carry no gold');

  // 6. Evaluate
  const base = evaluateRun(db, { datasetVersion: fz.version, retriever: 'baseline@1', k: 3, resultsText: fixture('retrieval-baseline.ndjson') });
  close(base.metrics.precisionAtK, 2 / 9);
  close(base.metrics.recallAtK, 0.5);
  close(base.metrics.noEvidenceFalsePositiveRate, 0);
  close(base.metrics.duplicateRateAtK, 1 / 9);
  assert.equal(base.metrics.p95Ms, 40);
  const vari = evaluateRun(db, { datasetVersion: fz.version, retriever: 'variant@1', k: 3, resultsText: fixture('retrieval-variant.ndjson') });
  close(vari.metrics.precisionAtK, 4 / 9);
  close(vari.metrics.recallAtK, 1);
  close(vari.metrics.noEvidenceFalsePositiveRate, 1);
  assert.equal(vari.metrics.p95Ms, 30);
  assert.throws(
    () => evaluateRun(db, { datasetVersion: fz.version, retriever: 'partial@1', k: 3, resultsText: '{"caseId":"c01","retrieved":[],"latencyMs":1}' }),
    /检索结果无效/,
  );
  const cmp = compareRuns(db, base.id, vari.id);
  assert.deepEqual([cmp.answerable.bWins, cmp.answerable.bLosses, cmp.answerable.ties], [2, 0, 1]);
  close(cmp.answerable.signTestP, 0.5);
  assert.deepEqual(cmp.unanswerable, { n: 1, falseHitOnlyA: 0, falseHitOnlyB: 1 });
  ok('evaluate: P@K/R@K with equivalence groups, duplicates separate, no-evidence false hits, p95, paired compare');

  const runs = await http(port, 'GET', '/api/v1/runs');
  assert.equal(runs.json.items.length, 2);
  assert.deepEqual(Object.keys(runs.json.items[0].metrics).sort(), ['caseCount', 'k', 'noEvidenceFalsePositiveRate', 'p95Ms', 'precisionAtK', 'recallAtK']);
  assert.ok(!runs.text.includes('团子'), 'runs must not carry source text');
  assert.throws(() => db.prepare('UPDATE runs SET status = ?').run('x'), /immutable/);
  ok('GET /runs: contract shape, no source text, immutable');

  process.stdout.write(`\nsmoke passed (${step} checks)\n`);
} finally {
  if (server) await new Promise((r) => server.close(r));
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
