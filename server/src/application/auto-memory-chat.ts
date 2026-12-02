import { prisma } from '../infrastructure/prisma.js';
import { DIRECT_TURN_COMPLETE } from './conversation-evidence.js';
import { readJson } from './auto-memory-types.js';
import type { Db } from './workspace-store.js';

export async function beginAutoMemoryTurn(input: { conversationId: string; userMessageId: string; topicId: string | null; createdAt: string }, tx: Db | typeof prisma = prisma) {
  const existing = await tx.autoMemoryTurn.findUnique({ where: { id: input.userMessageId } });
  if (existing) return existing;
  return tx.autoMemoryTurn.create({
    data: {
      id: input.userMessageId,
      conversationId: input.conversationId,
      topicId: input.topicId,
      userMessageId: input.userMessageId,
      assistantMessageIds: '[]',
      status: 'collecting',
      materialIds: '[]',
      createdAt: input.createdAt,
    },
  });
}

export async function appendAutoMemoryAssistant(userMessageId: string, assistantMessageId: string) {
  const turn = await prisma.autoMemoryTurn.findUnique({ where: { id: userMessageId } });
  if (!turn || turn.status !== 'collecting') return;
  const ids = readJson<string[]>(turn.assistantMessageIds, []);
  if (ids.includes(assistantMessageId)) return;
  ids.push(assistantMessageId);
  await prisma.autoMemoryTurn.update({ where: { id: turn.id }, data: { assistantMessageIds: JSON.stringify(ids) } });
}

export async function completeAutoMemoryTurn(userMessageId: string, completedAt: string, tx: Db | typeof prisma = prisma) {
  await tx.autoMemoryTurn.updateMany({ where: { id: userMessageId, status: 'collecting' }, data: { status: DIRECT_TURN_COMPLETE, completedAt } });
}

export async function failAutoMemoryTurn(userMessageId: string, completedAt: string) {
  await prisma.autoMemoryTurn.updateMany({ where: { id: userMessageId, status: 'collecting' }, data: { status: 'failed', completedAt } });
}

/** A run may have committed its completion immediately before the process stopped.
 * Recover that turn, preserve resumable runs, and fail only abandoned turns. */
export async function recoverCollectingTurns(at: string) {
  const pending = await prisma.autoMemoryTurn.findMany({ where: { status: 'collecting' }, select: { id: true, userMessageId: true, conversationId: true } });
  for (const turn of pending) {
    await prisma.$transaction(async tx => {
      const run = await tx.agentRun.findUnique({ where: { sourceUserMessageId: turn.userMessageId }, select: { state: true, completedAt: true, conversationId: true } });
      const state = run?.conversationId === turn.conversationId ? run.state : undefined;
      if (state && ['queued', 'running', 'waiting_approval', 'paused'].includes(state)) return;
      await tx.autoMemoryTurn.updateMany({ where: { id: turn.id, status: 'collecting' }, data: { status: state === 'completed' ? DIRECT_TURN_COMPLETE : 'failed', completedAt: run?.completedAt ?? at } });
    });
  }
}

// Completed turns are read directly as extraction sources (conversation-evidence.ts readTurnSource).
// The background `auto-chat:` excerpt writer is retired; existing excerpts are left in place and
// handled by legacy-chat-excerpts.ts. `materialIds` is only read now, to recognise those legacy turns.
