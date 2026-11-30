// Freeze: an immutable dataset version holding only currently reviewed, evaluable cases.
// needs_clarification and pending cases are excluded. Later reviews never change a frozen version
// (frozen_* tables reject UPDATE/DELETE via triggers).
import { tx } from './db.js';
import { BenchError, canonicalJson, compactStamp, isId, nowIso, sha256 } from './util.js';

export function freezeDataset(db, { version } = {}) {
  if (version !== undefined && !isId(version)) throw new BenchError('BAD_REQUEST', 'version 格式不对', 400);
  return tx(db, () => {
    const rows = db.prepare('SELECT * FROM cases WHERE labels_ready = 1 ORDER BY id').all();
    const entries = [];
    let needsClarification = 0;
    let pending = 0;
    for (const row of rows) {
      if (!row.review_json) { pending += 1; continue; }
      const review = JSON.parse(row.review_json);
      if (review.decision === 'needs_clarification') { needsClarification += 1; continue; }
      const eligible = new Set(JSON.parse(row.evidence_json).filter((e) => e.eligible).map((e) => e.id));
      for (const g of review.goldEvidenceGroups) {
        for (const id of g) {
          if (!eligible.has(id)) throw new BenchError('INVALID_GOLD_EVIDENCE', `题 ${row.id} 的金证据不可用：${id}`, 422);
        }
      }
      entries.push({
        caseId: row.id,
        caseRevision: row.revision,
        question: row.question,
        asOf: row.as_of,
        scopeLabel: row.scope_label,
        decision: review.decision,
        goldEvidenceGroups: review.goldEvidenceGroups,
      });
    }
    if (entries.length === 0) throw new BenchError('NOTHING_TO_FREEZE', '没有已审核且可评的题', 409);
    const contentHash = sha256(canonicalJson(entries));
    const v = version ?? `fd-${compactStamp()}-${contentHash.slice(0, 8)}`;
    if (db.prepare('SELECT 1 FROM frozen_datasets WHERE version = ?').get(v)) {
      throw new BenchError('DATASET_EXISTS', `冻结版本已存在：${v}`, 409);
    }
    db.prepare('INSERT INTO frozen_datasets (version, created_at, content_hash, case_count) VALUES (?, ?, ?, ?)').run(
      v, nowIso(), contentHash, entries.length,
    );
    const ins = db.prepare(
      `INSERT INTO frozen_cases (dataset_version, case_id, case_revision, question, as_of, scope_label, decision, gold_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of entries) {
      ins.run(v, e.caseId, e.caseRevision, e.question, e.asOf, e.scopeLabel, e.decision, JSON.stringify(e.goldEvidenceGroups));
    }
    return { version: v, caseCount: entries.length, contentHash, excluded: { needsClarification, pending } };
  });
}

export function loadFrozen(db, version) {
  const ds = db.prepare('SELECT * FROM frozen_datasets WHERE version = ?').get(version);
  if (!ds) throw new BenchError('NOT_FOUND', `冻结版本不存在：${version}`, 404);
  const cases = db
    .prepare('SELECT * FROM frozen_cases WHERE dataset_version = ? ORDER BY case_id')
    .all(version)
    .map((r) => ({
      caseId: r.case_id,
      caseRevision: r.case_revision,
      question: r.question,
      asOf: r.as_of,
      scopeLabel: r.scope_label,
      decision: r.decision,
      goldEvidenceGroups: JSON.parse(r.gold_json),
    }));
  return { version: ds.version, createdAt: ds.created_at, contentHash: ds.content_hash, cases };
}

/** Queries for the retriever under test. Deliberately carries no gold evidence or decision. */
export function exportQueries(db, version) {
  return loadFrozen(db, version).cases.map((c) => ({
    datasetVersion: version,
    caseId: c.caseId,
    question: c.question,
    asOf: c.asOf,
    scopeLabel: c.scopeLabel,
  }));
}

export function listDatasets(db) {
  return db.prepare('SELECT version, created_at AS createdAt, case_count AS caseCount, content_hash AS contentHash FROM frozen_datasets ORDER BY created_at').all();
}
