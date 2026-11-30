/** The owner reader pins messages by content and legacy excerpts by material revision. */
export type ChatEvidenceLink = { type: string; id: string; revision: number; hash?: string; topicId?: string | null };

export function chatEvidenceUrl(ref: ChatEvidenceLink) {
  const message = ref.type === 'message';
  if (!message && !(ref.type === 'material' && ref.id.startsWith('auto-chat:'))) return null;
  if (message && (!ref.hash || ref.topicId === undefined)) return null;
  const query = new URLSearchParams({ revision: String(ref.revision) });
  if (ref.hash) query.set('hash', ref.hash);
  if (ref.topicId !== undefined) query.set('topicId', ref.topicId ?? '');
  return `/api/v1/knowledge/chat-evidence/${ref.type}/${encodeURIComponent(ref.id)}?${query}`;
}
