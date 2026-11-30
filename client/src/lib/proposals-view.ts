export type ProposalsView = { mode: 'memory' } | { mode: 'all' } | { mode: 'single'; id: string };

/**
 * `#/proposals` lists memory-only proposals. `#/proposals?scope=all` keeps the full list
 * reachable, and `#/proposals?id=<proposalId>` opens one proposal of any kind.
 */
export function proposalsView(query: Record<string, string>): ProposalsView {
  const id = query.id?.trim();
  if (id) return { mode: 'single', id };
  if (query.scope === 'all') return { mode: 'all' };
  return { mode: 'memory' };
}

export function proposalHash(id: string) {
  return `/proposals?id=${encodeURIComponent(id)}`;
}

/** Request path for the list behind a view. Only the default view asks the server for the memory scope. */
export function proposalsListPath(view: ProposalsView, status: string) {
  if (view.mode === 'single') return `/api/v1/proposals/${encodeURIComponent(view.id)}`;
  return `/api/v1/proposals?status=${encodeURIComponent(status)}${view.mode === 'memory' ? '&scope=memory' : ''}`;
}
