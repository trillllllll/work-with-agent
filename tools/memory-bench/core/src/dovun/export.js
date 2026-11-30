// Read-only question export: Dovun SQLite snapshot → memory-bench NDJSON snapshot (schemaVersion 1).
//
// Question  = one completed user message whose agent run used the work-style context (memory recall runs there).
// asOf      = the message's created_at. scopeLabel = dovun:<identity>:inbox | dovun:<identity>:topic:<id>.
// Context   = up to N user/assistant messages before and after it in the same conversation. "after" is future text:
//             the labeling rules already restrict it to understanding intent; it is never evidence.
// Candidates = every memory that production's buildMemoryContext would have loaded for that scope at asOf
//             (identity, status active, inbox + current topic), reconstructed from MemoryVersion. The pool is the
//             full scope, never the output of the current ranker, so labels do not inherit the baseline's bias.
// Excluded  = tool/system messages, tool-call payloads, attachments (default), internal harness markup,
//             credential-looking text, cases whose asOf memory state is unknown.
// Preview mode returns counts and IDs only, no text.
import { BenchError, isId, isIsoTime, nowIso } from '../util.js';
import { candidatePool, inScope, resolveScope } from './scope.js';
import { memoryStateLoader } from './source.js';

export const EXPORT_DEFAULTS = Object.freeze({
  identity: 'work',
  limit: 50,
  contextBefore: 2,
  contextAfter: 2,
  maxCandidates: 200,
  minQuestionChars: 2,
});
const HARD_LIMIT = 500;
const MAX_QUESTION = 4000;
const CONTEXT_CLIP = 4000;
const EVIDENCE_CLIP = 20000;

const CREDENTIAL_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(api[_-]?key|secret|password|passwd|token|密码|口令|密钥|验证码)\s*[:=：]\s*\S{4,}/i,
];
const INTERNAL_MARKUP = /^\s*<(system-reminder|local-command-[a-z]+|command-(name|message|args))>/;

export function looksLikeCredential(text) {
  return CREDENTIAL_PATTERNS.some((re) => re.test(text));
}

function clip(text, max) {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`;
}

function intOpt(v, name, lo, hi) {
  if (!Number.isInteger(v) || v < lo || v > hi) throw new BenchError('BAD_OPTION', `${name} 必须是 ${lo}..${hi} 的整数`);
  return v;
}

export function normalizeExportOptions(raw = {}) {
  const o = { ...EXPORT_DEFAULTS, ...Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined)) };
  intOpt(o.limit, 'limit', 1, HARD_LIMIT);
  intOpt(o.contextBefore, 'context-before', 0, 20);
  intOpt(o.contextAfter, 'context-after', 0, 20);
  intOpt(o.maxCandidates, 'max-candidates', 1, 500);
  intOpt(o.minQuestionChars, 'min-question-chars', 1, 1000);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(o.identity)) throw new BenchError('BAD_OPTION', 'identity 格式不对');
  if (o.topic !== undefined && o.topic !== 'inbox' && !isId(o.topic)) throw new BenchError('BAD_OPTION', 'topic 格式不对（清单 ID 或 inbox）');
  for (const k of ['since', 'until']) if (o[k] !== undefined && !isIsoTime(o[k])) throw new BenchError('BAD_OPTION', `${k} 必须为 ISO 时间`);
  o.includeAttachments = o.includeAttachments === true;
  o.allowIncompleteHistory = o.allowIncompleteHistory === true;
  return o;
}

function usableMessage(m) {
  if (m.role !== 'user' && m.role !== 'assistant') return 'role';
  if (m.status !== 'completed') return 'status';
  if (!m.content || !m.content.trim()) return 'empty';
  if (INTERNAL_MARKUP.test(m.content)) return 'internal_markup';
  if (looksLikeCredential(m.content)) return 'credential';
  return null;
}

/**
 * Build cases from an opened snapshot ({db, sha256}). Returns { header, cases, report }.
 * report never contains source text.
 */
export function buildExport(snapshot, rawOptions, { snapshotVersion } = {}) {
  const o = normalizeExportOptions(rawOptions);
  if (snapshotVersion !== undefined && !isId(snapshotVersion)) throw new BenchError('BAD_OPTION', 'snapshot-version 格式不对');
  const { db } = snapshot;
  const stateAt = memoryStateLoader(db);
  const runContext = new Map(db.prepare('SELECT source_user_message_id AS id, context_json AS ctx FROM agent_runs').all().map((r) => [r.id, r.ctx]));
  const identities = new Map(db.prepare('SELECT id, identity_id FROM conversations').all().map((r) => [r.id, r.identity_id]));
  const byConversation = new Map();
  for (const m of db.prepare('SELECT id, conversation_id, role, content, status, created_at FROM messages ORDER BY conversation_id, created_at, id').all()) {
    if (!byConversation.has(m.conversation_id)) byConversation.set(m.conversation_id, []);
    byConversation.get(m.conversation_id).push(m);
  }

  const excluded = {};
  const bump = (k) => { excluded[k] = (excluded[k] ?? 0) + 1; };
  const droppedContext = {};
  const credentialMemories = new Set();
  const unknownMemories = new Set();
  const candidates = [];
  let scanned = 0;

  for (const [conversationId, msgs] of byConversation) {
    const identityId = identities.get(conversationId);
    if (identityId !== o.identity) continue;
    const usable = msgs.filter((m) => {
      const why = usableMessage(m);
      if (why && m.role !== 'tool' && m.role !== 'system') droppedContext[why] = (droppedContext[why] ?? 0) + 1;
      return !why;
    });
    for (let i = 0; i < usable.length; i += 1) {
      const m = usable[i];
      if (m.role !== 'user') continue;
      if (o.since && Date.parse(m.created_at) < Date.parse(o.since)) continue;
      if (o.until && Date.parse(m.created_at) > Date.parse(o.until)) continue;
      scanned += 1;
      if (!isIsoTime(m.created_at)) { bump('bad_timestamp'); continue; }
      const caseId = `dq-${m.id}`;
      if (!isId(caseId)) { bump('unsupported_id_format'); continue; }
      if ([...m.content.trim()].length < o.minQuestionChars) { bump('question_too_short'); continue; }
      if ([...m.content].length > MAX_QUESTION) { bump('question_too_long'); continue; }
      const ctx = runContext.get(m.id);
      if (!ctx) { bump('no_run_context'); continue; }
      const scope = resolveScope(identityId, ctx);
      if (scope.excluded) { bump(scope.excluded); continue; }
      if (o.topic !== undefined && (o.topic === 'inbox' ? scope.topicId !== null : scope.topicId !== o.topic)) continue;
      if (scope.attachments > 0 && !o.includeAttachments) { bump('has_attachments'); continue; }
      candidates.push({ m, i, usable, scope, caseId });
    }
  }
  // Oldest first, then cap. Deterministic and independent of any retriever.
  candidates.sort((a, b) => (a.m.created_at < b.m.created_at ? -1 : a.m.created_at > b.m.created_at ? 1 : a.m.id < b.m.id ? -1 : 1));

  const cases = [];
  const previews = [];
  for (const c of candidates) {
    if (cases.length >= o.limit) { bump('over_limit'); continue; }
    const { rows, unknown } = stateAt(c.m.created_at);
    const unknownInScope = unknown.filter((u) => inScope(u, c.scope));
    if (unknownInScope.length && !o.allowIncompleteHistory) {
      unknownInScope.forEach((u) => unknownMemories.add(u.id));
      bump('memory_state_unknown_at_asof');
      continue;
    }
    const pool = candidatePool(rows, c.scope);
    if (!pool.length) { bump('empty_candidate_pool'); continue; }
    if (pool.length > o.maxCandidates) { bump('candidate_pool_too_large'); continue; }
    const leaking = pool.filter((e) => looksLikeCredential(`${e.title}\n${e.content}`));
    if (leaking.length) {
      leaking.forEach((e) => credentialMemories.add(e.id));
      bump('credential_in_candidate');
      continue;
    }
    const before = c.usable.slice(Math.max(0, c.i - o.contextBefore), c.i);
    const after = c.usable.slice(c.i + 1, c.i + 1 + o.contextAfter);
    let seq = 0;
    const context = [
      ...before.map((x) => ({ id: `m-${x.id}`, phase: 'before', seq: seq++, occurredAt: x.created_at, text: clip(x.content, CONTEXT_CLIP) })),
      ...after.map((x) => ({ id: `m-${x.id}`, phase: 'after', seq: seq++, occurredAt: x.created_at, text: clip(x.content, CONTEXT_CLIP) })),
    ].filter((x) => isId(x.id) && isIsoTime(x.occurredAt));
    const evidence = pool.map((e) => ({
      id: e.id,
      text: clip(`${e.title}\n${e.content}`, EVIDENCE_CLIP),
      occurredAt: e.updatedAt,
      locator: { source: 'dovun:Memory', ref: `${e.id}@r${e.revision}` },
    }));
    if (!evidence.every((e) => isId(e.id) && isIsoTime(e.occurredAt))) { bump('unsupported_id_format'); continue; }
    cases.push({ type: 'case', id: c.caseId, question: c.m.content, asOf: c.m.created_at, scopeLabel: c.scope.label, context, evidence });
    previews.push({
      caseId: c.caseId,
      asOf: c.m.created_at,
      scopeLabel: c.scope.label,
      questionChars: [...c.m.content].length,
      contextBefore: context.filter((x) => x.phase === 'before').length,
      contextAfter: context.filter((x) => x.phase === 'after').length,
      candidates: evidence.length,
    });
  }

  const exportedAt = nowIso();
  const header = {
    type: 'snapshot',
    schemaVersion: 1,
    snapshotVersion: snapshotVersion ?? `dovun-${snapshot.sha256.slice(0, 12)}-${exportedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`,
    exportedAt,
    readOnly: true,
    source: { kind: 'dovun-sqlite-snapshot', sha256: snapshot.sha256 },
    filters: { ...o },
  };
  const report = {
    snapshotSha256: snapshot.sha256,
    snapshotVersion: header.snapshotVersion,
    filters: { ...o },
    scannedQuestions: scanned,
    selected: cases.length,
    excluded,
    droppedContextMessages: droppedContext,
    credentialMemoryIds: [...credentialMemories].sort(),
    unknownStateMemoryIds: [...unknownMemories].sort(),
    cases: previews,
  };
  return { header, cases, report };
}

export function toNdjson({ header, cases }) {
  return `${[header, ...cases].map((x) => JSON.stringify(x)).join('\n')}\n`;
}
