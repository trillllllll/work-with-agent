import type { Approval } from '../chat.js';

type ConversationItem = { id: string; title: string };

/**
 * v2 chat header title: the real title of the current conversation, read from the
 * conversation list. Returns null when the conversation is new, not in the loaded pages,
 * or untitled; the header then keeps the identity title.
 */
export function conversationTopic(pages: ReadonlyArray<{ items: readonly ConversationItem[] }> | undefined, conversationId: string): string | null {
  if (!conversationId || !pages) return null;
  for (const page of pages) {
    const item = page.items.find((candidate) => candidate.id === conversationId);
    if (item) return item.title.trim() || null;
  }
  return null;
}

/** Approvals still waiting for the user's decision (same rule useChat uses for unresolved approvals). */
export function pendingDecisions(approvals: readonly Approval[]): Approval[] {
  return approvals.filter((approval) => approval.status === 'pending' && !approval.outcome && !approval.supersededByApprovalId);
}
