import type { Approval, ChatMessage } from '../chat.js';

/** Rows in the first window and in each older page. The server widens a page to the start of its user turn. */
export const HISTORY_PAGE_SIZE = 40;

/** Paging state of one open conversation. Rows are kept as received (before tool pairing) so pairing can always see the whole loaded range. */
export type ConversationHistory = {
  conversationId: string;
  /** Cursor of the first row of the latest window. Reloads keep this start so the window and older pages stay contiguous. */
  windowCursor: string | null;
  /** Cursor to read the next older page from (the first loaded row). */
  olderCursor: string | null;
  hasOlder: boolean;
  /** Rows of older pages, oldest first, never overlapping the window. */
  olderRows: ChatMessage[];
  /** Approvals that arrived with older pages. */
  olderApprovals: Approval[];
  /** Rows of the latest window as last read. */
  windowRows: ChatMessage[];
};

/** Shown by the thread: whether an older page exists, is loading, or failed. */
export type HistoryView = { hasOlder: boolean; loading: boolean; error: string };

export const emptyHistory =(conversationId = ''): ConversationHistory => ({ conversationId, windowCursor: null, olderCursor: null, hasOlder: false, olderRows: [], olderApprovals: [], windowRows: [] });

type SnapshotHistory = { startCursor: string | null; hasOlder: boolean; reset?: boolean } | undefined;

/**
 * Folds a window snapshot into the paging state. Older pages survive a reload as
 * long as the server kept the window start; a server without paging (no
 * `history`) returns everything, so nothing older remains.
 */
export function applyWindow(previous: ConversationHistory, conversationId: string, windowRows: ChatMessage[], page: SnapshotHistory): ConversationHistory {
  const keep = previous.conversationId === conversationId && Boolean(page) && !page?.reset;
  const base = keep ? previous : emptyHistory(conversationId);
  if (!page) return { ...base, windowRows };
  const windowIds = new Set(windowRows.flatMap(row => row.id ? [row.id] : []));
  const olderRows = base.olderRows.filter(row => !row.id || !windowIds.has(row.id));
  const windowCursor = base.windowCursor ?? page.startCursor;
  const loadedOlder = olderRows.length > 0 || base.olderCursor !== null && base.olderCursor !== windowCursor;
  return {
    ...base,
    windowCursor,
    olderRows,
    windowRows,
    olderCursor: loadedOlder ? base.olderCursor : windowCursor,
    hasOlder: loadedOlder ? base.hasOlder : page.hasOlder && Boolean(windowCursor),
  };
}

/** Folds an older page into the paging state. A page that does not move the cursor ends paging, so a scroll can never loop. */
export function applyOlderPage(previous: ConversationHistory, cursor: string, pageRows: ChatMessage[], pageApprovals: Approval[], page: { startCursor: string | null; hasOlder: boolean }): ConversationHistory {
  const fresh = newRows(pageRows, [...previous.olderRows, ...previous.windowRows]);
  const moved = Boolean(page.startCursor && page.startCursor !== cursor);
  return {
    ...previous,
    olderRows: [...fresh, ...previous.olderRows],
    olderApprovals: mergeApprovals(previous.olderApprovals, pageApprovals),
    olderCursor: moved ? page.startCursor : previous.olderCursor,
    hasOlder: moved && page.hasOlder,
  };
}

/** All loaded rows in order: older pages, then the latest window. */
export const loadedRows = (history: ConversationHistory) => [...history.olderRows, ...history.windowRows];

/** Rows from `next` whose id is not already in `known`. Rows without an id are always new. */
export function newRows(next: ChatMessage[], known: Iterable<ChatMessage>) {
  const ids = new Set<string>();
  for (const row of known) if (row.id) ids.add(row.id);
  return next.filter(row => !row.id || !ids.has(row.id));
}

/** Union by approvalId. `preferred` wins (it is the newer read); `extra` entries keep their place before it. */
export function mergeApprovals(preferred: Approval[], extra: Approval[]) {
  const seen = new Set(preferred.map(item => item.approvalId));
  const added: Approval[] = [];
  for (const item of extra) if (!seen.has(item.approvalId)) { seen.add(item.approvalId); added.push(item); }
  return [...added, ...preferred];
}

/**
 * Tool rows that an assistant row in this page calls, taken from the loaded range.
 * Pairing them with the page lets an old reply show a tool result that was stored
 * after the window began (an approval decided much later).
 */
export function pageToolPartners(loaded: ChatMessage[]) {
  return loaded.filter(row => row.role === 'tool' && row.pairedOutside);
}

/** Workspace events that never change assistant history. */
const UNRELATED_KINDS = new Set(['orchestration', 'worktrees', 'library.extraction', 'resource.saved', 'resource.organized', 'review', 'review-rule', 'reminder']);
/** Events about a change proposal or its approval. They change history only when the approval belongs to this conversation. */
const APPROVAL_KINDS = new Set(['pending_approval', 'applied', 'proposal']);

/**
 * Whether a `/api/v1/events` change can alter the open conversation.
 * Unknown or unreadable events count as related so nothing is missed.
 */
export function conversationChangeRelevant(data: unknown, current: { conversationId: string; approvals: readonly Approval[] }) {
  if (!current.conversationId) return false;
  let event: Record<string, unknown>;
  try {
    const parsed = typeof data === 'string' ? JSON.parse(data) as unknown : data;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    event = parsed as Record<string, unknown>;
  } catch { return true; }
  if (typeof event.conversationId === 'string' && event.conversationId) return event.conversationId === current.conversationId;
  const kind = typeof event.kind === 'string' ? event.kind : '';
  if (UNRELATED_KINDS.has(kind)) return false;
  if (APPROVAL_KINDS.has(kind)) {
    const approvalId = typeof event.approvalId === 'string' ? event.approvalId : '';
    const proposalId = typeof event.proposalId === 'string' ? event.proposalId : '';
    if (approvalId && current.approvals.some(item => item.approvalId === approvalId)) return true;
    if (proposalId && current.approvals.some(item => item.proposalId === proposalId)) return true;
    // A chat approval event always names its conversation; one without it (and
    // without a known approval) comes from task edits or another surface.
    return false;
  }
  return true;
}
