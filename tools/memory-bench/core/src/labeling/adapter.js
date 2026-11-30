// Labeling adapter contract (task-level).
//
// A provider is an ES module exporting:
//   export const name: string;
//   export const version: string;
//   export async function label(task: LabelTask, meta: {caseId, lane, attempt}, config: object): Promise<Label>
//
// The runner calls it inside a brand-new Node process per (case, lane, attempt) with an empty env and an
// empty temp cwd, so a provider cannot see other cases, earlier attempts, local memory or credentials.
// Output is validated here before it is stored; invalid output counts as a failed attempt.
//
// Only providers registered in PROVIDERS run through this worker; only the controllable synthetic provider is
// registered. The optional Claude Code executor (claude-code.js) is a separate path with its own opt-in and
// isolation, selected by the runner with provider 'claude-code'. Its output goes through the same validateLabel.
import { fileURLToPath } from 'node:url';
import { isId } from '../util.js';

export const PROVIDERS = Object.freeze({
  synthetic: fileURLToPath(new URL('./providers/synthetic.js', import.meta.url)),
});

export const VERDICTS = ['supports', 'irrelevant', 'insufficient'];
export const TASK_SCHEMA = 'memory-bench.label-task.v1';

/**
 * Build the isolated input for one lane.
 * Lane A: question + candidates only.
 * Lane B: same candidates + question, plus before/after context to judge intent.
 */
export function buildTask(caseRow, lane) {
  const evidence = JSON.parse(caseRow.evidence_json);
  const task = {
    schema: TASK_SCHEMA,
    lane,
    question: caseRow.question,
    asOf: caseRow.as_of,
    candidates: evidence.map((e) => ({ id: e.id, text: e.text, occurredAt: e.occurredAt, eligible: e.eligible })),
    rules: [
      '只依据候选原文判断；当前事实截至 asOf。',
      'eligible=false 的候选晚于 asOf，不能作为当时可用的证据引用。',
      lane === 'b' ? 'context 里的 after 只用于理解提问意图，不能当作证据。' : '没有上下文，只按问题字面判断。',
    ],
  };
  if (lane === 'b') {
    task.context = JSON.parse(caseRow.context_json).map((c) => ({ phase: c.phase, text: c.text }));
  }
  return task;
}

/** Validate a provider's structured result against the task. Returns {label} or {error}. */
export function validateLabel(out, task) {
  if (!out || typeof out !== 'object' || Array.isArray(out)) return { error: 'result must be an object' };
  const extra = Object.keys(out).filter((k) => !['verdict', 'evidenceIds', 'reason'].includes(k));
  if (extra.length) return { error: `unexpected fields: ${extra.join(',')}` };
  if (!VERDICTS.includes(out.verdict)) return { error: 'verdict must be supports|irrelevant|insufficient' };
  if (!Array.isArray(out.evidenceIds) || !out.evidenceIds.every(isId)) return { error: 'evidenceIds must be an id array' };
  if (new Set(out.evidenceIds).size !== out.evidenceIds.length) return { error: 'evidenceIds has duplicates' };
  if (typeof out.reason !== 'string' || out.reason.length > 2000) return { error: 'reason must be a string (<=2000)' };
  const byId = new Map(task.candidates.map((c) => [c.id, c]));
  for (const id of out.evidenceIds) {
    const c = byId.get(id);
    if (!c) return { error: `evidenceId not among candidates: ${id}` };
    if (!c.eligible) return { error: `evidenceId is later than asOf and not usable: ${id}` };
  }
  if (out.verdict === 'supports' && out.evidenceIds.length === 0) return { error: 'supports requires evidenceIds' };
  return { label: { verdict: out.verdict, evidenceIds: [...out.evidenceIds], reason: out.reason } };
}
