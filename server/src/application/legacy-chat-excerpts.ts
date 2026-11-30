import type { PrismaClient } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { LEGACY_EXCERPT_PREFIX, parseLegacyExcerptId, verifyLegacyExcerpt } from './conversation-evidence.js';

// Retired background chat excerpts (`auto-chat:<turnId>:<part>` thread materials).
//
// What the migration does: for each turn whose excerpt parts are ALL verified byte-equal to the
// original messages, it sets Material.managed = true. Library browsing (materialWhere) and the
// default knowledge list skip managed rows; the material stays readable by id, so existing memory
// evidence, pending proposals, memory history, auto-memory source cursors and search are unchanged.
// Review summaries of verified excerpts also point at the original messages (knowledge.ts).
//
// What it never does: rewrite Memory/MemoryVersion/Proposal evidence, delete materials, touch
// AutoMemorySource/AutoMemoryTurn rows, or bump material revisions. Anything ambiguous is kept visible.
//
// Rollback takes only the ids actually changed by this invocation.

type Db = PrismaClient;

export type LegacyExcerptDecision = {
  materialId: string;
  turnId: string | null;
  action: 'hide' | 'keep' | 'already_hidden';
  reason: string | null;
  conversationId?: string;
  messageIds?: string[];
};

export type LegacyExcerptPlan = { decisions: LegacyExcerptDecision[]; hide: number; keep: number; alreadyHidden: number };

const PAGE = 100;

/** Read-only. Safe to run against a copy of real data; writes nothing. */
export async function planLegacyExcerptMigration(db: Db = prisma): Promise<LegacyExcerptPlan> {
  const byTurn = new Map<string, LegacyExcerptDecision[]>();
  const loose: LegacyExcerptDecision[] = [];
  let cursor: string | undefined;
  while (true) {
    const rows = await db.material.findMany({ where: { id: { startsWith: LEGACY_EXCERPT_PREFIX, ...(cursor ? { gt: cursor } : {}) } }, orderBy: { id: 'asc' }, take: PAGE, select: { id: true, managed: true } });
    for (const row of rows) {
      const check = await verifyLegacyExcerpt(db, row.id);
      const decision: LegacyExcerptDecision = check.ok
        ? { materialId: row.id, turnId: check.turnId, action: row.managed ? 'already_hidden' : 'hide', reason: null, conversationId: check.conversationId, messageIds: check.messageIds }
        : { materialId: row.id, turnId: check.turnId, action: row.managed ? 'already_hidden' : 'keep', reason: check.reason };
      const turnId = parseLegacyExcerptId(row.id)?.turnId;
      if (turnId) byTurn.set(turnId, [...(byTurn.get(turnId) ?? []), decision]);
      else loose.push(decision);
    }
    if (rows.length < PAGE) break;
    cursor = rows[rows.length - 1].id;
  }
  // A turn is hidden as a whole or not at all: one unverifiable part keeps every part visible.
  for (const decisions of byTurn.values()) {
    const blocker = decisions.find((item) => item.reason !== null);
    if (!blocker) continue;
    for (const item of decisions) if (item.action === 'hide') Object.assign(item, { action: 'keep', reason: `同一轮次的其他片段无法核验：${blocker.reason}` });
  }
  const decisions = [...[...byTurn.values()].flat(), ...loose].sort((left, right) => left.materialId.localeCompare(right.materialId));
  return {
    decisions,
    hide: decisions.filter((item) => item.action === 'hide').length,
    keep: decisions.filter((item) => item.action === 'keep').length,
    alreadyHidden: decisions.filter((item) => item.action === 'already_hidden').length,
  };
}

export type LegacyExcerptApplyResult = LegacyExcerptPlan & { dryRun: boolean; hidden: number; hiddenIds: string[]; skipped: string[] };

/**
 * Hide verified excerpts. Defaults to a dry run. All parts are re-verified in one transaction per turn and
 * only flipped when it is still unmanaged at revision 1; a row that changed meanwhile is skipped.
 * Running it again hides nothing new.
 */
export async function applyLegacyExcerptMigration(options: { dryRun?: boolean } = {}, db: Db = prisma): Promise<LegacyExcerptApplyResult> {
  const dryRun = options.dryRun !== false;
  const plan = await planLegacyExcerptMigration(db);
  const hiddenIds: string[] = [];
  const skipped: string[] = [];
  if (!dryRun) {
    const turns = new Set(plan.decisions.filter(item => item.action === 'hide').map(item => item.turnId!));
    for (const id of turns) {
      const planned = plan.decisions.filter(item => item.turnId === id && item.action === 'hide').map(item => item.materialId);
      const changed = await db.$transaction(async tx => {
        const rows = await tx.material.findMany({ where: { id: { startsWith: `auto-chat:${id}:` } }, select: { id: true } });
        for (const row of rows) if (!(await verifyLegacyExcerpt(tx, row.id)).ok) return [];
        const visible = await tx.material.findMany({ where: { id: { in: planned }, managed: false, revision: 1 }, select: { id: true } });
        if (visible.length !== planned.length) return [];
        await tx.material.updateMany({ where: { id: { in: planned } }, data: { managed: true } });
        return planned;
      });
      if (changed.length) hiddenIds.push(...changed);
      else skipped.push(...planned);
    }
  }
  return { ...plan, dryRun, hidden: hiddenIds.length, hiddenIds, skipped };
}

/** Only restore rows recorded as changed. A repeated reversal is harmless. */
export async function revertLegacyExcerptMigration(hiddenIds: string[], db: Db = prisma) {
  const result = await db.material.updateMany({ where: { id: { startsWith: LEGACY_EXCERPT_PREFIX, in: hiddenIds }, managed: true }, data: { managed: false } });
  return { restored: result.count };
}
