import { prisma } from '../infrastructure/prisma.js';

/**
 * Private chain-of-thought retained only for the official DeepSeek thinking +
 * tools replay contract. It is stored outside `messages.parts_json` so normal
 * message snapshots, APIs and exports never contain it.
 *
 * A record is scoped by route, model and assistant identity. The adapter only
 * replays a record when all three match the current request, so switching
 * model, identity or endpoint can never forward old reasoning to a different
 * target. Rows are deleted with their message and conversation.
 */
export type StoredReasoningReplay = {
  messageId: string;
  conversationId: string;
  identityId: string;
  route: string;
  model: string;
  content: string;
};

export async function loadReasoningReplay(conversationId: string, messageIds: readonly string[]): Promise<Map<string, StoredReasoningReplay>> {
  if (!messageIds.length) return new Map();
  const unique = [...new Set(messageIds)];
  const rows: StoredReasoningReplay[] = [];
  // SQLite has a bound on bind variables; long conversations must not fail just
  // because every historical message id was passed in one IN clause.
  for (let offset = 0; offset < unique.length; offset += 400) {
    rows.push(...await prisma.messageReasoningReplay.findMany({
      where: { conversationId, messageId: { in: unique.slice(offset, offset + 400) } },
      select: { messageId: true, conversationId: true, identityId: true, route: true, model: true, content: true },
    }));
  }
  return new Map(rows.map((row) => [row.messageId, row]));
}

export async function saveReasoningReplay(input: StoredReasoningReplay): Promise<void> {
  const timestamp = new Date().toISOString();
  await prisma.messageReasoningReplay.upsert({
    where: { messageId: input.messageId },
    create: { ...input, createdAt: timestamp, updatedAt: timestamp },
    update: { identityId: input.identityId, route: input.route, model: input.model, content: input.content, updatedAt: timestamp },
  });
}
