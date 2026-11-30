// Retrieval scoring against one frozen dataset, one retriever version and one K.
//
// 口径 (per case, top-K = first K returned IDs):
//   answerable: walk top-K in order. An ID is "relevant" the first time it hits a gold group that is not yet hit.
//     A repeated ID, or a second member of an already-hit equivalence group, is a duplicate: it adds nothing to
//     recall or precision and is counted separately.
//     precision = relevant / K ; recall = hit groups / gold groups.
//   unanswerable: a false hit = the retriever returned anything in top-K.
// Run level: precisionAtK, recallAtK = mean over answerable cases (null if none);
//   noEvidenceFalsePositiveRate = false hits / unanswerable cases (null if none);
//   duplicateRateAtK = duplicates / returned items over answerable cases (CLI only, not in the HTTP contract);
//   p95Ms = nearest-rank p95 of per-case latency over all cases.
// Results come from the retriever under test (NDJSON {caseId, retrieved: id[], latencyMs}); this module never
// builds them from gold. Only IDs and counts are stored, never source text.
import { tx } from './db.js';
import { loadFrozen } from './freeze.js';
import { BenchError, isId, nowIso, randomId, sha256 } from './util.js';

const RETRIEVER_RE = /^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9._+-]{1,64}$/;

export function parseResults(text) {
  const out = new Map();
  const errors = [];
  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = idx + 1;
    if (!raw.trim()) return;
    let r;
    try {
      r = JSON.parse(raw);
    } catch {
      errors.push({ line, message: '不是合法 JSON' });
      return;
    }
    if (!r || !isId(r.caseId)) return errors.push({ line, message: 'caseId 缺失或格式不对' });
    if (!Array.isArray(r.retrieved) || r.retrieved.length > 1000 || !r.retrieved.every(isId)) {
      return errors.push({ line, message: 'retrieved 必须是 ID 数组（不收原文）' });
    }
    if (typeof r.latencyMs !== 'number' || !Number.isFinite(r.latencyMs) || r.latencyMs < 0) {
      return errors.push({ line, message: 'latencyMs 必须是非负数' });
    }
    if (out.has(r.caseId)) return errors.push({ line, message: `caseId 重复：${r.caseId}` });
    out.set(r.caseId, { retrieved: r.retrieved, latencyMs: r.latencyMs });
  });
  return { results: out, errors };
}

export function scoreCase(frozenCase, result, k) {
  const topK = result.retrieved.slice(0, k);
  const base = { caseId: frozenCase.caseId, decision: frozenCase.decision, returnedInK: topK.length, latencyMs: result.latencyMs };
  if (frozenCase.decision === 'unanswerable') {
    return { ...base, groupCount: 0, groupsHit: 0, relevantInK: 0, duplicatesInK: 0, falseHit: topK.length > 0, precision: null, recall: null };
  }
  const groups = frozenCase.goldEvidenceGroups;
  const groupOf = new Map();
  groups.forEach((g, i) => g.forEach((id) => groupOf.set(id, i)));
  const seenIds = new Set();
  const hit = new Set();
  let relevant = 0;
  let duplicates = 0;
  for (const id of topK) {
    if (seenIds.has(id)) { duplicates += 1; continue; }
    seenIds.add(id);
    const g = groupOf.get(id);
    if (g === undefined) continue;
    if (hit.has(g)) { duplicates += 1; continue; }
    hit.add(g);
    relevant += 1;
  }
  return {
    ...base,
    groupCount: groups.length,
    groupsHit: hit.size,
    relevantInK: relevant,
    duplicatesInK: duplicates,
    falseHit: false,
    precision: relevant / k,
    recall: hit.size / groups.length,
  };
}

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

export function p95(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)];
}

export function aggregate(scored, k) {
  const ans = scored.filter((s) => s.decision === 'answerable');
  const un = scored.filter((s) => s.decision === 'unanswerable');
  const returned = ans.reduce((a, s) => a + s.returnedInK, 0);
  return {
    precisionAtK: mean(ans.map((s) => s.precision)),
    recallAtK: mean(ans.map((s) => s.recall)),
    noEvidenceFalsePositiveRate: un.length ? un.filter((s) => s.falseHit).length / un.length : null,
    duplicateRateAtK: returned ? ans.reduce((a, s) => a + s.duplicatesInK, 0) / returned : null,
    p95Ms: p95(scored.map((s) => s.latencyMs)),
    caseCount: scored.length,
    k,
  };
}

export function evaluateRun(db, { datasetVersion, retriever, k, resultsText, strictPool = false }) {
  if (typeof retriever !== 'string' || !RETRIEVER_RE.test(retriever)) {
    throw new BenchError('BAD_REQUEST', 'retriever 必须为 name@version', 400);
  }
  if (!Number.isInteger(k) || k < 1 || k > 100) throw new BenchError('BAD_REQUEST', 'k 必须为 1..100 的整数', 400);
  const ds = loadFrozen(db, datasetVersion);
  const { results, errors } = parseResults(resultsText);
  const frozenIds = new Set(ds.cases.map((c) => c.caseId));
  for (const id of results.keys()) if (!frozenIds.has(id)) errors.push({ line: 0, message: `结果包含冻结集之外的题：${id}` });
  for (const c of ds.cases) if (!results.has(c.caseId)) errors.push({ line: 0, message: `缺少题的检索结果：${c.caseId}` });
  if (errors.length) throw new BenchError('INVALID_RESULTS', `检索结果无效：${errors.length} 个错误`, 400, { errors });

  const poolCheck = checkPool(db, ds.cases, results, k);
  if (strictPool && poolCheck.cases.length) {
    throw new BenchError('OUT_OF_POOL', `检索结果的 top-${k} 含候选池之外或晚于 asOf 的 ID（${poolCheck.cases.length} 题）`, 400, { errors: poolCheck.cases });
  }
  const scored = ds.cases.map((c) => scoreCase(c, results.get(c.caseId), k));
  const metrics = aggregate(scored, k);
  const run = {
    id: randomId('run'),
    datasetVersion,
    retriever,
    createdAt: nowIso(),
    status: 'completed',
    metrics,
  };
  tx(db, () => {
    db.prepare(
      `INSERT INTO runs (id, dataset_version, retriever, k, created_at, status, results_hash, precision_at_k, recall_at_k,
        no_evidence_fp_rate, duplicate_rate_at_k, p95_ms, case_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      run.id, datasetVersion, retriever, k, run.createdAt, run.status, sha256(resultsText),
      metrics.precisionAtK, metrics.recallAtK, metrics.noEvidenceFalsePositiveRate, metrics.duplicateRateAtK, metrics.p95Ms, metrics.caseCount,
    );
    const ins = db.prepare(
      `INSERT INTO run_case_results (run_id, case_id, decision, group_count, groups_hit, relevant_in_k, duplicates_in_k, returned_in_k, latency_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const s of scored) {
      ins.run(run.id, s.caseId, s.decision, s.groupCount, s.groupsHit, s.relevantInK, s.duplicatesInK, s.returnedInK, s.latencyMs);
    }
    const insPool = db.prepare('INSERT INTO run_pool_findings (run_id, case_id, out_of_pool_json, ineligible_json) VALUES (?, ?, ?, ?)');
    for (const f of poolCheck.cases) insPool.run(run.id, f.caseId, JSON.stringify(f.outOfPool), JSON.stringify(f.ineligible));
  });
  // CLI-only detail (not part of GET /runs). Out-of-pool IDs stay in top-K and score as misses; they are never dropped.
  return { ...run, poolCheck };
}

/**
 * Compare each case's top-K with the candidate pool the case was labeled on (cases.evidence_json).
 * outOfPool: IDs the labelers never saw (pool mismatch: different snapshot, exporter exclusion, retriever bug).
 * ineligible: IDs in the pool but later than asOf.
 */
export function checkPool(db, frozenCases, results, k) {
  const get = db.prepare('SELECT evidence_json FROM cases WHERE id = ?');
  const cases = [];
  let outOfPoolIds = 0;
  let ineligibleIds = 0;
  for (const c of frozenCases) {
    const row = get.get(c.caseId);
    const evidence = new Map(row ? JSON.parse(row.evidence_json).map((e) => [e.id, e]) : []);
    const topK = [...new Set(results.get(c.caseId).retrieved.slice(0, k))];
    const outOfPool = topK.filter((id) => !evidence.has(id));
    const ineligible = topK.filter((id) => evidence.has(id) && !evidence.get(id).eligible);
    if (outOfPool.length || ineligible.length) cases.push({ caseId: c.caseId, outOfPool, ineligible });
    outOfPoolIds += outOfPool.length;
    ineligibleIds += ineligible.length;
  }
  return { outOfPoolIds, ineligibleIds, cases };
}

function runRow(db, id) {
  const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  if (!r) throw new BenchError('NOT_FOUND', `运行不存在：${id}`, 404);
  return r;
}

/** Contract shape for GET /runs. */
export function listRuns(db) {
  return {
    items: db
      .prepare('SELECT * FROM runs ORDER BY created_at DESC, id DESC')
      .all()
      .map((r) => ({
        id: r.id,
        datasetVersion: r.dataset_version,
        retriever: r.retriever,
        createdAt: r.created_at,
        status: r.status,
        metrics: {
          precisionAtK: r.precision_at_k,
          recallAtK: r.recall_at_k,
          noEvidenceFalsePositiveRate: r.no_evidence_fp_rate,
          p95Ms: r.p95_ms,
          caseCount: r.case_count,
          k: r.k,
        },
      })),
  };
}

function binomTwoSided(wins, losses) {
  const n = wins + losses;
  if (n === 0) return null;
  const m = Math.min(wins, losses);
  let tail = 0;
  let c = 1; // C(n,0)
  for (let i = 0; i <= m; i++) {
    tail += c;
    c = (c * (n - i)) / (i + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

/**
 * Paired comparison of two runs on the same frozen dataset and K.
 * Per answerable case: recall delta (B - A), wins/losses/ties, exact two-sided sign test.
 * Per unanswerable case: discordant false hits.
 */
export function compareRuns(db, runIdA, runIdB) {
  const a = runRow(db, runIdA);
  const b = runRow(db, runIdB);
  if (a.dataset_version !== b.dataset_version || a.k !== b.k) {
    throw new BenchError('NOT_COMPARABLE', '成对比较要求同一冻结集和同一 K', 409);
  }
  const rows = (id) => new Map(db.prepare('SELECT * FROM run_case_results WHERE run_id = ?').all(id).map((r) => [r.case_id, r]));
  const ra = rows(a.id);
  const rb = rows(b.id);
  let wins = 0, losses = 0, ties = 0, aOnly = 0, bOnly = 0, nUn = 0;
  const deltas = [];
  for (const [caseId, x] of ra) {
    const y = rb.get(caseId);
    if (x.decision === 'answerable') {
      const d = y.groups_hit / y.group_count - x.groups_hit / x.group_count;
      deltas.push(d);
      if (d > 0) wins += 1;
      else if (d < 0) losses += 1;
      else ties += 1;
    } else {
      nUn += 1;
      const fa = x.returned_in_k > 0;
      const fb = y.returned_in_k > 0;
      if (fa && !fb) aOnly += 1;
      if (fb && !fa) bOnly += 1;
    }
  }
  return {
    datasetVersion: a.dataset_version,
    k: a.k,
    a: { id: a.id, retriever: a.retriever },
    b: { id: b.id, retriever: b.retriever },
    answerable: { n: deltas.length, meanRecallDelta: mean(deltas), bWins: wins, bLosses: losses, ties, signTestP: binomTwoSided(wins, losses) },
    unanswerable: { n: nUn, falseHitOnlyA: aOnly, falseHitOnlyB: bOnly },
  };
}
