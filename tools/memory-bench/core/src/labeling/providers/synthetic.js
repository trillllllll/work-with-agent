// Controllable synthetic provider. No network, no model, no credentials.
//
// config (all optional):
//   scripts:  { "<caseId>:<lane>": Label }          fixed output for that job
//   failures: { "<caseId>:<lane>": n }              throw on the first n attempts
//   invalid:  { "<caseId>:<lane>": n }              return malformed output on the first n attempts
//   hang:     ["<caseId>:<lane>", ...]              never answer (exercises the runner timeout)
//   delayMs:  number                                artificial latency per job
// Unscripted jobs fall back to a character-bigram overlap heuristic.
export const name = 'synthetic';
export const version = '1';

function bigrams(text) {
  const s = text.replace(/\s+/g, '');
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

function heuristic(task) {
  let query = task.question;
  // Lane B may use after-context to understand intent; it still only cites candidates.
  if (task.context) query += task.context.map((c) => c.text).join('');
  const q = bigrams(query);
  const scored = task.candidates
    .filter((c) => c.eligible)
    .map((c) => ({ id: c.id, score: [...bigrams(c.text)].filter((g) => q.has(g)).length }))
    .filter((c) => c.score >= 2)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (!scored.length) return { verdict: 'insufficient', evidenceIds: [], reason: 'synthetic: no overlapping eligible candidate' };
  return { verdict: 'supports', evidenceIds: [scored[0].id], reason: 'synthetic: highest bigram overlap' };
}

export async function label(task, meta, config) {
  const key = `${meta.caseId}:${meta.lane}`;
  if (config.delayMs) await new Promise((r) => setTimeout(r, config.delayMs));
  if (config.hang?.includes(key)) await new Promise((r) => setTimeout(r, 1e9));
  if ((config.failures?.[key] ?? 0) >= meta.attempt) throw new Error('synthetic transient failure');
  if ((config.invalid?.[key] ?? 0) >= meta.attempt) return { verdict: 'maybe', evidenceIds: 'x' };
  const scripted = config.scripts?.[key];
  if (scripted) return { verdict: scripted.verdict, evidenceIds: scripted.evidenceIds, reason: scripted.reason ?? '' };
  return heuristic(task);
}
