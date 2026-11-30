// Two-lane labeling runner: bounded concurrency, per-attempt timeout, structured validation, retries.
// Every attempt is a fresh `node worker.js` process with env={} and an empty temp cwd.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tx } from '../db.js';
import { BenchError, nowIso, sameIdSet } from '../util.js';
import { PROVIDERS, buildTask, validateLabel } from './adapter.js';
import { claudeProviderId, resolveClaudeConfig, runClaudeAttempt } from './claude-code.js';

const WORKER = fileURLToPath(new URL('./worker.js', import.meta.url));
const MAX_OUTPUT = 256 * 1024;

export function runWorker({ providerPath, config, task, meta, timeoutMs }) {
  return new Promise((resolve) => {
    const cwd = mkdtempSync(join(tmpdir(), 'mb-job-'));
    const child = spawn(process.execPath, ['--disallow-code-generation-from-strings', WORKER], {
      cwd,
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let out = '';
    let size = 0;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      rmSync(cwd, { recursive: true, force: true });
      resolve({ ...result, pid: child.pid ?? null });
    };
    const timer = setTimeout(() => finish({ ok: false, error: `timeout after ${timeoutMs}ms` }), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > MAX_OUTPUT) return finish({ ok: false, error: 'worker output too large' });
      out += d;
    });
    child.on('error', (e) => finish({ ok: false, error: `spawn failed: ${e.message}` }));
    child.on('close', (code) => {
      if (done) return;
      try {
        const msg = JSON.parse(out);
        finish(msg.ok ? { ok: true, label: msg.label } : { ok: false, error: String(msg.error).slice(0, 500) });
      } catch {
        finish({ ok: false, error: `worker exited (${code}) without a result` });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ providerPath, config, task, meta }));
  });
}

export function labelsDisagree(a, b) {
  return a.verdict !== b.verdict || !sameIdSet(a.evidenceIds, b.evidenceIds);
}

function commitSuccess(db, job, provider, label) {
  tx(db, () => {
    const now = nowIso();
    // Model output never overrides human review: only write while the case is unreviewed.
    const caseRow = db.prepare('SELECT review_json FROM cases WHERE id = ?').get(job.case_id);
    if (!caseRow || caseRow.review_json !== null) return;
    db.prepare(
      "UPDATE label_jobs SET status='succeeded', provider=?, result_json=?, last_error=NULL, updated_at=? WHERE case_id=? AND lane=? AND status!='succeeded'",
    ).run(provider, JSON.stringify(label), now, job.case_id, job.lane);
    const lanes = db.prepare("SELECT lane, result_json FROM label_jobs WHERE case_id=? AND status='succeeded'").all(job.case_id);
    if (lanes.length === 2) {
      const a = JSON.parse(lanes.find((l) => l.lane === 'a').result_json);
      const b = JSON.parse(lanes.find((l) => l.lane === 'b').result_json);
      db.prepare('UPDATE cases SET labels_ready=1, disagreement=?, revision=revision+1 WHERE id=? AND labels_ready=0').run(
        labelsDisagree(a, b) ? 1 : 0,
        job.case_id,
      );
    }
  });
}

/**
 * Run queued label jobs.
 * opts: provider ('synthetic'), providerConfig, concurrency, timeoutMs, maxAttempts, retryFailed
 * Returns { jobs, succeeded, failed, attempts }.
 */
export async function runLabeling(db, opts = {}) {
  const { provider = 'synthetic', providerConfig = {}, concurrency = 2, timeoutMs = 5000, maxAttempts = 3, retryFailed = false } = opts;
  for (const [k, v, lo, hi] of [['concurrency', concurrency, 1, 16], ['timeoutMs', timeoutMs, 100, 600000], ['maxAttempts', maxAttempts, 1, 10]]) {
    if (!Number.isInteger(v) || v < lo || v > hi) throw new BenchError('BAD_OPTION', `${k} 必须是 ${lo}..${hi} 的整数`);
  }
  // Pick the executor. Every check happens here, before any job is touched or any process is spawned.
  let execute;
  let providerId;
  if (provider === 'claude-code') {
    const cfg = resolveClaudeConfig(opts.claude ?? {});
    providerId = claudeProviderId(cfg);
    execute = ({ task }) => runClaudeAttempt(cfg, { task, timeoutMs });
  } else {
    const providerPath = PROVIDERS[provider];
    if (!providerPath) throw new BenchError('UNKNOWN_PROVIDER', `未注册的 provider：${provider}（可选 synthetic、claude-code）`);
    providerId = `${provider}@1`;
    execute = ({ task, meta }) => runWorker({ providerPath, config: providerConfig, task, meta, timeoutMs });
  }
  const now = nowIso();
  // Crash recovery: anything left "running" by a dead process goes back to the queue.
  db.prepare("UPDATE label_jobs SET status='queued', updated_at=? WHERE status='running'").run(now);
  if (retryFailed) {
    db.prepare("UPDATE label_jobs SET status='queued', attempts=0, last_error=NULL, updated_at=? WHERE status='failed'").run(now);
  }
  const jobs = db
    .prepare(
      `SELECT j.case_id, j.lane, j.attempts FROM label_jobs j JOIN cases c ON c.id = j.case_id
       WHERE j.status='queued' AND c.review_json IS NULL ORDER BY j.case_id, j.lane`,
    )
    .all();

  const summary = { jobs: jobs.length, succeeded: 0, failed: 0, attempts: 0 };
  const getCase = db.prepare('SELECT * FROM cases WHERE id = ?');
  const markRunning = db.prepare("UPDATE label_jobs SET status='running', attempts=?, updated_at=? WHERE case_id=? AND lane=?");
  const markFailed = db.prepare("UPDATE label_jobs SET status='failed', last_error=?, updated_at=? WHERE case_id=? AND lane=?");
  const logAttempt = db.prepare(
    `INSERT INTO label_attempts (case_id, lane, attempt, provider, outcome, error, worker_pid, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  async function processJob(job) {
    const task = buildTask(getCase.get(job.case_id), job.lane);
    let attempt = job.attempts;
    let lastError = 'no attempts left';
    while (attempt < maxAttempts) {
      attempt += 1;
      summary.attempts += 1;
      markRunning.run(attempt, nowIso(), job.case_id, job.lane);
      const t0 = Date.now();
      const r = await execute({ task, meta: { caseId: job.case_id, lane: job.lane, attempt } });
      let label = null;
      let error = r.ok ? null : r.error;
      if (r.ok) {
        const v = validateLabel(r.label, task);
        if (v.error) error = `invalid output: ${v.error}`;
        else label = v.label;
      }
      logAttempt.run(job.case_id, job.lane, attempt, providerId, label ? 'succeeded' : 'failed', error, r.pid, Date.now() - t0, nowIso());
      if (label) {
        commitSuccess(db, job, providerId, label);
        summary.succeeded += 1;
        return;
      }
      lastError = error;
    }
    markFailed.run(lastError, nowIso(), job.case_id, job.lane);
    summary.failed += 1;
  }

  let next = 0;
  const lane = async () => {
    while (next < jobs.length) await processJob(jobs[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, lane));
  return summary;
}

export function labelingStatus(db) {
  return db.prepare('SELECT lane, status, COUNT(*) AS n FROM label_jobs GROUP BY lane, status ORDER BY lane, status').all();
}
