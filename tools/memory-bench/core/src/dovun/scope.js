// Scope resolution shared by the exporter and the baseline runner, mirroring assemble.ts buildSystemPrompt:
//   topicId = !cleared && scope.kind === 'topic' ? scope.topicId : null   (scope 'all' and 'inbox' → inbox only)
//   identity policy 'domain' (study) never calls buildMemoryContext, so those turns are not memory-retrieval cases.
// The bench scopeLabel encodes exactly what the runner needs: dovun:<identityId>:inbox | dovun:<identityId>:topic:<topicId>
import { isId } from '../util.js';
import { tieOrder } from './recall.js';
import { readLabels } from './text.js';

const DOMAIN_IDENTITIES = new Set(['study']);

export function resolveScope(identityId, contextJson) {
  let ctx;
  try {
    ctx = JSON.parse(contextJson);
  } catch {
    return { excluded: 'bad_run_context' };
  }
  if (!ctx || typeof ctx !== 'object' || !ctx.scope || typeof ctx.scope.kind !== 'string') return { excluded: 'bad_run_context' };
  if (DOMAIN_IDENTITIES.has(identityId)) return { excluded: 'identity_without_memory_recall' };
  const cleared = ctx.schemaVersion === 3 && ctx.mode === 'cleared';
  const topicId = !cleared && ctx.scope.kind === 'topic' && typeof ctx.scope.topicId === 'string' && ctx.scope.topicId ? ctx.scope.topicId : null;
  if (typeof identityId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(identityId) || (topicId !== null && !isId(topicId))) {
    return { excluded: 'unsupported_id_format' };
  }
  const attachments = ctx.schemaVersion === 3 && Array.isArray(ctx.attachments) ? ctx.attachments.length : 0;
  return { identityId, topicId, attachments, label: scopeLabel(identityId, topicId) };
}

export function scopeLabel(identityId, topicId) {
  return topicId ? `dovun:${identityId}:topic:${topicId}` : `dovun:${identityId}:inbox`;
}

export function parseScopeLabel(label) {
  const m = typeof label === 'string' ? label.match(/^dovun:([A-Za-z0-9._-]{1,64}):(inbox|topic:([A-Za-z0-9._:-]{1,128}))$/) : null;
  if (!m) return null;
  return { identityId: m[1], topicId: m[2] === 'inbox' ? null : m[3] };
}

/** buildMemoryContext's candidate query on asOf state: identity, status active, inbox + current topic, DB order. */
export function candidatePool(stateRows, { identityId, topicId }) {
  return stateRows
    .filter((r) => r.status === 'active' && r.identityId === identityId && (r.topicId === null || (topicId !== null && r.topicId === topicId)))
    .map((r) => ({ id: r.id, revision: r.revision, kind: r.kind, title: r.title, content: r.content, importance: r.importance, labels: readLabels(r.labels), updatedAt: r.updatedAt, topicId: r.topicId }))
    .sort(tieOrder);
}

export function inScope(row, { identityId, topicId }) {
  return row.identityId === identityId && (row.topicId === null || (topicId !== null && row.topicId === topicId));
}
