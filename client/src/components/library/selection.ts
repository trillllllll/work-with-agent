// Pure state helpers for the library list: selection mode, filter summary and paging.

export type PageSelection = 'none' | 'some' | 'all';

export function toggleId(ids: string[], id: string, on: boolean): string[] {
  if (on) return ids.includes(id) ? ids : [...ids, id];
  return ids.filter((item) => item !== id);
}

/** Select or clear every row on the current page without touching selections on other pages. */
export function togglePage(ids: string[], pageIds: string[], on: boolean): string[] {
  if (on) return [...new Set([...ids, ...pageIds])];
  const page = new Set(pageIds);
  return ids.filter((id) => !page.has(id));
}

export function pageSelection(ids: string[], pageIds: string[]): PageSelection {
  if (!pageIds.length) return 'none';
  const selected = new Set(ids);
  const count = pageIds.filter((id) => selected.has(id)).length;
  return count === 0 ? 'none' : count === pageIds.length ? 'all' : 'some';
}

/** Filters behind the Filter button. Search, folder and view are shown elsewhere and do not count. */
export function activeFilterCount(state: { kind: string; taskTopicId: string; tagIds: string[] }): number {
  return (state.kind ? 1 : 0) + (state.taskTopicId ? 1 : 0) + state.tagIds.length;
}

export function pageCount(total: number, size: number): number {
  return Math.max(1, Math.ceil(total / size));
}
