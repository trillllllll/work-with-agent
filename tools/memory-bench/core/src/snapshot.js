// 离线导入版本化、只读导出的 NDJSON 快照。全有或全无：任何错误都不写库。
// 报告只含 ID、行号和计数，不回显原文。
import { tx } from './db.js';
import { BenchError, canonicalJson, isId, isIsoTime, nowIso, sha256 } from './util.js';

export const SNAPSHOT_SCHEMA_VERSION = 1;
const MAX_TEXT = 20000;
const MAX_QUESTION = 4000;
const MAX_ITEMS = 500;

function str(v, max) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max;
}

function validateHeader(obj, line, errors) {
  if (obj.type !== 'snapshot') {
    errors.push({ line, message: '第一条记录必须是 type=snapshot 的头部' });
    return null;
  }
  if (obj.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) errors.push({ line, message: `schemaVersion 必须为 ${SNAPSHOT_SCHEMA_VERSION}` });
  if (!isId(obj.snapshotVersion)) errors.push({ line, message: 'snapshotVersion 缺失或格式不对' });
  if (!isIsoTime(obj.exportedAt)) errors.push({ line, message: 'exportedAt 必须为 ISO 时间' });
  if (obj.readOnly !== true) errors.push({ line, message: '快照必须标记 readOnly=true（只读导出）' });
  return { snapshotVersion: obj.snapshotVersion, exportedAt: obj.exportedAt };
}

function validateCase(obj, line, errors, duplicates) {
  const before = errors.length;
  const err = (message) => errors.push({ line, caseId: isId(obj.id) ? obj.id : undefined, message });
  if (obj.type !== 'case') err('记录 type 必须为 case');
  if (!isId(obj.id)) err('id 缺失或格式不对');
  if (!str(obj.question, MAX_QUESTION)) err('question 必须为非空字符串');
  if (!isIsoTime(obj.asOf)) err('asOf 必须为 ISO 时间');
  if (!str(obj.scopeLabel, 200)) err('scopeLabel（清单/身份范围）必须为非空字符串');
  if (!Array.isArray(obj.context) || obj.context.length > MAX_ITEMS) err('context 必须为数组');
  if (!Array.isArray(obj.evidence) || obj.evidence.length > MAX_ITEMS) err('evidence 必须为数组');
  if (errors.length > before) return null;

  const asOfMs = Date.parse(obj.asOf);
  const ctxIds = new Set();
  const seqs = new Set();
  const context = [];
  for (const [i, c] of obj.context.entries()) {
    if (!c || typeof c !== 'object') { err(`context[${i}] 不是对象`); continue; }
    if (!isId(c.id)) err(`context[${i}].id 格式不对`);
    else if (ctxIds.has(c.id)) err(`context id 重复：${c.id}`);
    ctxIds.add(c.id);
    if (c.phase !== 'before' && c.phase !== 'after') err(`context[${i}].phase 必须为 before|after`);
    if (!Number.isInteger(c.seq) || c.seq < 0) err(`context[${i}].seq 必须为非负整数（顺序）`);
    else if (seqs.has(c.seq)) err(`context seq 重复：${c.seq}`);
    seqs.add(c.seq);
    if (c.occurredAt !== undefined && !isIsoTime(c.occurredAt)) err(`context[${i}].occurredAt 必须为 ISO 时间`);
    if (!str(c.text, MAX_TEXT)) err(`context[${i}].text 必须为非空字符串`);
    context.push({ id: c.id, phase: c.phase, seq: c.seq, occurredAt: c.occurredAt ?? null, text: c.text });
  }
  // before 必须都在 after 之前
  const maxBefore = Math.max(-1, ...context.filter((c) => c.phase === 'before').map((c) => c.seq));
  const minAfter = Math.min(Infinity, ...context.filter((c) => c.phase === 'after').map((c) => c.seq));
  if (maxBefore >= minAfter) err('context 顺序不一致：before 的 seq 必须小于 after');
  context.sort((x, y) => x.seq - y.seq);

  const evIds = new Set();
  const evTexts = new Map();
  const evidence = [];
  for (const [i, e] of obj.evidence.entries()) {
    if (!e || typeof e !== 'object') { err(`evidence[${i}] 不是对象`); continue; }
    if (!isId(e.id)) err(`evidence[${i}].id 格式不对`);
    else if (evIds.has(e.id)) err(`evidence id 重复：${e.id}`);
    evIds.add(e.id);
    if (!str(e.text, MAX_TEXT)) err(`evidence[${i}].text 必须为非空字符串`);
    if (!isIsoTime(e.occurredAt)) err(`evidence[${i}].occurredAt 必须为 ISO 时间`);
    const loc = e.locator;
    if (!loc || !str(loc.source, 200) || !str(loc.ref, 500)) err(`evidence[${i}].locator 需要 source 和 ref（证据定位）`);
    if (typeof e.text === 'string') {
      const key = e.text.trim();
      if (evTexts.has(key)) duplicates.push({ kind: 'evidence_text', caseId: obj.id, ids: [evTexts.get(key), e.id] });
      else evTexts.set(key, e.id);
    }
    evidence.push({
      id: e.id,
      text: e.text,
      occurredAt: e.occurredAt,
      // 当前事实截至 asOf；更晚的原文只供理解意图，不能作为金证据或“当时可用”的依据。
      eligible: isIsoTime(e.occurredAt) && Date.parse(e.occurredAt) <= asOfMs,
      locator: loc ? { source: loc.source, ref: loc.ref } : null,
    });
  }
  if (errors.length > before) return null;
  return { id: obj.id, question: obj.question, asOf: obj.asOf, scopeLabel: obj.scopeLabel, context, evidence };
}

export function parseSnapshot(text) {
  const errors = [];
  const duplicates = [];
  let header = null;
  let headerSeen = false;
  const cases = [];
  const firstLineById = new Map();
  const questionKeys = new Map();

  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = idx + 1;
    if (!raw.trim()) return;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      errors.push({ line, message: '不是合法 JSON' });
      return;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      errors.push({ line, message: '每行必须是 JSON 对象' });
      return;
    }
    if (!headerSeen) {
      headerSeen = true;
      header = validateHeader(obj, line, errors);
      return;
    }
    const c = validateCase(obj, line, errors, duplicates);
    if (!c) return;
    if (firstLineById.has(c.id)) {
      duplicates.push({ kind: 'case_id', id: c.id, lines: [firstLineById.get(c.id), line] });
      errors.push({ line, caseId: c.id, message: '快照内 case id 重复' });
      return;
    }
    firstLineById.set(c.id, line);
    const qKey = `${c.scopeLabel}\u0000${c.question.trim()}`;
    if (questionKeys.has(qKey)) duplicates.push({ kind: 'question', caseIds: [questionKeys.get(qKey), c.id] });
    else questionKeys.set(qKey, c.id);
    cases.push(c);
  });

  if (!headerSeen) errors.push({ line: 0, message: '快照为空' });
  return { header, cases, errors, duplicates };
}

/**
 * Import a snapshot. Returns a report; status is "imported" | "unchanged" | "rejected".
 * Rejected imports write nothing.
 */
export function importSnapshot(db, text) {
  const { header, cases, errors, duplicates } = parseSnapshot(text);
  const report = {
    status: 'rejected',
    snapshotVersion: header?.snapshotVersion ?? null,
    imported: 0,
    skippedExisting: [],
    duplicates,
    errors,
  };
  if (errors.length || !header) return report;

  const contentHash = sha256(canonicalJson({ header, cases }));
  const existing = db.prepare('SELECT content_hash FROM snapshots WHERE version = ?').get(header.snapshotVersion);
  if (existing) {
    if (existing.content_hash === contentHash) {
      report.status = 'unchanged';
      return report;
    }
    report.errors.push({ line: 1, message: '该 snapshotVersion 已导入且内容不同；快照版本不可变，请换新版本号' });
    return report;
  }

  const findCase = db.prepare('SELECT snapshot_version FROM cases WHERE id = ?');
  const fresh = [];
  for (const c of cases) {
    const prev = findCase.get(c.id);
    if (prev) {
      report.skippedExisting.push(c.id);
      duplicates.push({ kind: 'existing_case', id: c.id, existingSnapshot: prev.snapshot_version });
    } else fresh.push(c);
  }

  const now = nowIso();
  tx(db, () => {
    db.prepare('INSERT INTO snapshots (version, content_hash, exported_at, imported_at, case_count) VALUES (?, ?, ?, ?, ?)').run(
      header.snapshotVersion, contentHash, header.exportedAt, now, fresh.length,
    );
    const insCase = db.prepare(
      `INSERT INTO cases (id, snapshot_version, question, as_of, scope_label, context_json, evidence_json, revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    );
    const insJob = db.prepare("INSERT INTO label_jobs (case_id, lane, status, attempts, updated_at) VALUES (?, ?, 'queued', 0, ?)");
    for (const c of fresh) {
      insCase.run(c.id, header.snapshotVersion, c.question, c.asOf, c.scopeLabel, JSON.stringify(c.context), JSON.stringify(c.evidence), now);
      insJob.run(c.id, 'a', now);
      insJob.run(c.id, 'b', now);
    }
  });
  report.status = 'imported';
  report.imported = fresh.length;
  return report;
}

export function assertImported(report) {
  if (report.status === 'rejected') {
    throw new BenchError('SNAPSHOT_REJECTED', `快照未导入：${report.errors.length} 个错误`, 400, { report });
  }
  return report;
}
