// Case read model and human review (optimistic concurrency + idempotent requestId).
import { tx } from './db.js';
import { BenchError, canonicalJson, isId, nowIso, sha256 } from './util.js';

export const FILTERS = ['disagreement', 'pending', 'reviewed', 'all'];
export const DECISIONS = ['answerable', 'unanswerable', 'needs_clarification'];
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

const WHERE = {
  disagreement: 'labels_ready = 1 AND review_json IS NULL AND disagreement = 1',
  pending: 'labels_ready = 1 AND review_json IS NULL',
  reviewed: 'labels_ready = 1 AND review_json IS NOT NULL',
  all: 'labels_ready = 1',
};

function loadLabels(db, caseId) {
  const rows = db.prepare("SELECT lane, result_json FROM label_jobs WHERE case_id = ? AND status = 'succeeded'").all(caseId);
  const labels = {};
  for (const r of rows) labels[r.lane] = JSON.parse(r.result_json);
  return labels;
}

/** Shape a DB row into the contract Case. Lists omit context/evidence/labels. */
export function toCase(db, row, { full = true } = {}) {
  const c = {
    id: row.id,
    question: row.question,
    asOf: row.as_of,
    scopeLabel: row.scope_label,
    revision: row.revision,
    status: row.review_json ? 'reviewed' : 'pending',
    disagreement: row.disagreement === 1,
  };
  if (full) {
    c.context = JSON.parse(row.context_json).map((x) => ({ id: x.id, phase: x.phase, text: x.text }));
    c.evidence = JSON.parse(row.evidence_json).map((e) => ({ id: e.id, text: e.text, occurredAt: e.occurredAt, eligible: e.eligible }));
    const labels = loadLabels(db, row.id);
    c.labels = { a: labels.a, b: labels.b };
  }
  c.review = row.review_json ? JSON.parse(row.review_json) : null;
  return c;
}

function encodeCursor(id) {
  return Buffer.from(JSON.stringify({ v: 1, after: id })).toString('base64url');
}

function decodeCursor(cursor) {
  try {
    const obj = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (obj?.v === 1 && isId(obj.after)) return obj.after;
  } catch {
    /* fallthrough */
  }
  throw new BenchError('BAD_REQUEST', 'cursor 无效', 400);
}

export function listCases(db, { filter = 'disagreement', limit = 50, cursor } = {}) {
  if (!FILTERS.includes(filter)) throw new BenchError('BAD_REQUEST', 'filter 必须为 disagreement|pending|reviewed|all', 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BenchError('BAD_REQUEST', 'limit 必须为 1..200 的整数', 400);
  const after = cursor ? decodeCursor(cursor) : '';
  const rows = db.prepare(`SELECT * FROM cases WHERE ${WHERE[filter]} AND id > ? ORDER BY id LIMIT ?`).all(after, limit + 1);
  const page = rows.slice(0, limit);
  const result = { items: page.map((r) => toCase(db, r, { full: false })) };
  if (rows.length > limit) result.nextCursor = encodeCursor(page[page.length - 1].id);
  return result;
}

function readyRow(db, id) {
  const row = db.prepare('SELECT * FROM cases WHERE id = ?').get(id);
  if (!row || row.labels_ready !== 1) throw new BenchError('NOT_FOUND', '题目不存在或双路标注尚未完成', 404);
  return row;
}

export function getCase(db, id) {
  return toCase(db, readyRow(db, id));
}

function validateReviewShape(body) {
  const bad = (m) => new BenchError('BAD_REQUEST', m, 400);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('请求体必须是 JSON 对象');
  const allowed = ['expectedRevision', 'requestId', 'decision', 'goldEvidenceGroups', 'note'];
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length) throw bad(`不支持的字段：${extra.join(',')}`);
  if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) throw bad('expectedRevision 必须为正整数');
  if (typeof body.requestId !== 'string' || !REQUEST_ID_RE.test(body.requestId)) throw bad('requestId 必须为 8..128 位 [A-Za-z0-9_-]');
  if (!DECISIONS.includes(body.decision)) throw bad('decision 必须为 answerable|unanswerable|needs_clarification');
  if (!Array.isArray(body.goldEvidenceGroups) || body.goldEvidenceGroups.length > 100) throw bad('goldEvidenceGroups 必须为数组');
  for (const g of body.goldEvidenceGroups) {
    if (!Array.isArray(g) || g.length === 0 || g.length > 100 || !g.every(isId)) throw bad('每个证据组必须是非空的 ID 数组');
  }
  if (typeof body.note !== 'string' || body.note.length > 4000) throw bad('note 必须为字符串（<=4000）');
}

function validateGold(body, row) {
  const invalid = (m) => new BenchError('INVALID_GOLD_EVIDENCE', m, 422);
  const groups = body.goldEvidenceGroups;
  if (body.decision === 'answerable' && groups.length === 0) throw invalid('answerable 至少需要一个金证据组');
  if (body.decision !== 'answerable' && groups.length > 0) throw invalid(`${body.decision} 不能带金证据组`);
  const evidence = new Map(JSON.parse(row.evidence_json).map((e) => [e.id, e]));
  const seen = new Set();
  for (const g of groups) {
    for (const id of g) {
      const e = evidence.get(id);
      if (!e) throw invalid(`证据不属于本题：${id}`);
      if (!e.eligible) throw invalid(`证据晚于 asOf，不能作为金证据：${id}`);
      if (seen.has(id)) throw invalid(`同一证据不能出现在多个位置：${id}`);
      seen.add(id);
    }
  }
}

/**
 * PUT /cases/:id/review.
 * - Same requestId + same content: returns the current case, writes nothing.
 * - Same requestId + different content: 422 IDEMPOTENCY_KEY_REUSED.
 * - expectedRevision != current revision: 409 REVISION_CONFLICT with current case.
 * Each accepted write appends one immutable review_events row.
 */
export function submitReview(db, id, body) {
  validateReviewShape(body);
  const payloadHash = sha256(
    canonicalJson({
      caseId: id,
      expectedRevision: body.expectedRevision,
      decision: body.decision,
      goldEvidenceGroups: body.goldEvidenceGroups,
      note: body.note,
    }),
  );
  return tx(db, () => {
    const prior = db.prepare('SELECT case_id, payload_hash FROM review_events WHERE request_id = ?').get(body.requestId);
    if (prior) {
      if (prior.case_id === id && prior.payload_hash === payloadHash) return { case: getCase(db, id), replayed: true };
      throw new BenchError('IDEMPOTENCY_KEY_REUSED', 'requestId 已用于不同内容的提交', 422);
    }
    const row = readyRow(db, id);
    if (row.revision !== body.expectedRevision) {
      throw new BenchError('REVISION_CONFLICT', '该题已被其他人更新，请对照最新版本后重新提交', 409, { current: toCase(db, row) });
    }
    validateGold(body, row);
    const review = {
      decision: body.decision,
      goldEvidenceGroups: body.goldEvidenceGroups,
      note: body.note,
      reviewedAt: nowIso(),
    };
    const reviewJson = JSON.stringify(review);
    const res = db.prepare('UPDATE cases SET review_json = ?, revision = revision + 1 WHERE id = ? AND revision = ?').run(
      reviewJson,
      id,
      body.expectedRevision,
    );
    if (res.changes !== 1) {
      throw new BenchError('REVISION_CONFLICT', '该题已被其他人更新', 409, { current: getCase(db, id) });
    }
    db.prepare(
      `INSERT INTO review_events (case_id, request_id, payload_hash, revision_before, revision_after, review_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, body.requestId, payloadHash, body.expectedRevision, body.expectedRevision + 1, reviewJson, review.reviewedAt);
    return { case: getCase(db, id), replayed: false };
  });
}

export function reviewHistory(db, id) {
  return db
    .prepare('SELECT request_id, revision_before, revision_after, review_json, created_at FROM review_events WHERE case_id = ? ORDER BY id')
    .all(id)
    .map((r) => ({
      requestId: r.request_id,
      revisionBefore: r.revision_before,
      revisionAfter: r.revision_after,
      review: JSON.parse(r.review_json),
      createdAt: r.created_at,
    }));
}
