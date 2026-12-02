import { Prisma, type PersonalTurn } from '@prisma/client';
import { appKnowledgePrompt } from '../../agent/app-knowledge.js';
import { publishedRead } from '../authorization/production-store.js';
import { assertScope, contractVersion } from '../runtime/authority.js';
import type { ClaimedWork } from '../runtime/contracts.js';
import { decodeEvent, sameScope, sourceRef } from '../runtime/encoding.js';
import { persistedCheckpoint } from '../runtime/inbox.js';
import { currentScheduleIntent } from '../runtime/schedules.js';
import { sourcesStillCurrent } from '../sources.js';
import { tokens } from '../store.js';
import { buildPersonalContext } from './index.js';
import type { BackgroundContextInput, ContextInput, ContextLookup, ContextRange, ContextTurn, PersonalContextReads } from './contracts.js';

type Tx = Prisma.TransactionClient;
type ReadReceipt = PersonalContextReads['readTaskSources'];
const wordsFor = (question: string) => tokens(question).filter(word => word.length > 1).slice(0, 20);
const turnBounds = ({ scope, afterSeq, beforeSeq, cutoffAt }: ContextRange) => ({
  timelineId: scope.timelineId, seq: { gt: afterSeq, lt: beforeSeq }, createdAt: { lte: cutoffAt },
});

export function contextInput(work: ClaimedWork, checkpoint = work.checkpoint): ContextInput {
  const { event } = work;
  if (event.kind === 'chat.accepted' && checkpoint.stage === 'respond') {
    return { mode: 'foreground', scope: checkpoint.scope, originSeq: event.payload.originSeq,
      cutoffAt: event.acceptedAt, quoteSeq: event.payload.quoteSeq };
  }
  return { mode: 'background', scope: checkpoint.scope, event, checkpoint: {
    ...checkpoint,
    goalRef: checkpoint.goalRef.kind === 'turn'
      ? { kind: 'turn', originSeq: checkpoint.goalRef.seq }
      : checkpoint.goalRef,
  } };
}

function mapTurn(row: PersonalTurn, scope: ContextLookup['scope']): ContextTurn {
  let raw: unknown;
  try { raw = JSON.parse(row.sourcesJson); } catch { /* Keep the original question when old metadata is unreadable. */ }
  const dependencies = sourceRef.array().safeParse(raw);
  return {
    scope, seq: row.seq, visibleAt: row.createdAt, kind: row.kind as ContextTurn['kind'],
    status: row.status, question: row.question,
    ...(row.answer && dependencies.success && { answer: {
      content: row.answer, visibleAt: row.updatedAt, dependencies: dependencies.data.filter(ref => ref.kind !== 'conversation'),
    } }),
  };
}

async function currentTask(tx: Tx, { scope, event, checkpoint }: BackgroundContextInput) {
  const row = await tx.personalRuntimeTask.findFirst({ where: { ...scope, id: checkpoint.taskId } });
  const current = row && persistedCheckpoint(row);
  if (!current || current.rootEventId !== checkpoint.rootEventId || current.originSeq !== checkpoint.originSeq) return;
  const stored = await tx.personalInbox.findFirst({ where: { ...scope, id: event.id, taskId: current.taskId } });
  const accepted = stored && decodeEvent(stored);
  if (!accepted || accepted.acceptedAt !== event.acceptedAt || accepted.kind !== event.kind) return;
  return current;
}

export function personalContextReads(tx: Tx, modelWindowTokens?: number | null, options?: {
  preview?: ContextTurn;
  scheduleCheck?: boolean;
  readTaskSources?: ReadReceipt;
  currentTaskSources?: (checkpoint: BackgroundContextInput['checkpoint']) => Promise<boolean>;
}): PersonalContextReads {
  const readTimeline: PersonalContextReads['readTimeline'] = async ({ scope }) => {
    await assertScope(tx, scope);
    const row = await tx.personalTimeline.findUniqueOrThrow({ where: { id: scope.timelineId } });
    return { scope, contextAfterSeq: row.contextAfterSeq };
  };
  const readTurn = async ({ scope, cutoffAt, seq }: ContextLookup) => {
    await assertScope(tx, scope);
    const row = await tx.personalTurn.findFirst({
      where: { timelineId: scope.timelineId, seq, createdAt: { lte: cutoffAt } },
    });
    return row ? mapTurn(row, scope) : null;
  };
  return {
    trustedInstructions: appKnowledgePrompt('personal', 'personal') + (options?.scheduleCheck
      ? '\n定时检查仅依据已提供的资料判断。只输出 JSON，使用 {"kind":"silent"} 或 {"kind":"notify","text":"通知正文"}。'
      : ''),
    modelWindowTokens,
    readTimeline,
    readOrigin: query => options?.preview && options.preview.seq === query.seq && sameScope(options.preview.scope, query.scope)
      ? Promise.resolve(options.preview) : readTurn(query),
    async readQuote(query) {
      const turn = await readTurn(query);
      if (turn?.kind !== 'device' || !turn.answer) return turn;
      const grant = await tx.personalDeviceRead.findFirst({ where: { timelineId: query.scope.timelineId, seq: query.seq } });
      if (!grant?.runtimeTaskId) return turn;
      const content = await publishedRead(tx, grant, query.scope);
      return { ...turn, answer: content ? { ...turn.answer, content } : undefined };
    },
    async readRecent(range) {
      const rows = await tx.personalTurn.findMany({
        where: { ...turnBounds(range), kind: 'chat' },
        orderBy: { seq: 'desc' }, take: range.limit,
      });
      return rows.map(row => mapTurn(row, range.scope));
    },
    async readOlder(range) {
      const words = wordsFor(range.question);
      if (!words.length) return [];
      // Old summaries lack an independent visibility timestamp and a complete
      // source snapshot. Verify the indexed original turns instead.
      const terms = [...new Set(words.map(word => Array.from(word).slice(0, 3).join('')))];
      const rows = await tx.$queryRaw<PersonalTurn[]>`
        SELECT t.* FROM PersonalTerm AS p JOIN PersonalTurn AS t ON t.seq=p.seq
        WHERE p.timelineId=${range.scope.timelineId} AND t.timelineId=p.timelineId
          AND p.seq>${range.afterSeq} AND p.seq<${range.beforeSeq} AND t.createdAt<=${range.cutoffAt}
          AND t.kind='chat' AND p.token IN (${Prisma.join(terms)})
        GROUP BY t.seq ORDER BY count(*) DESC, t.seq DESC LIMIT ${range.limit}
      `;
      return rows.map(row => mapTurn(row, range.scope));
    },
    async readFacts(range) {
      const words = wordsFor(range.question);
      const list = /记忆|what do you remember/i.test(range.question);
      if (!list && !words.length) return [];
      const rank = words.map(word => Prisma.sql`CASE WHEN instr(lower(m.content), ${word})>0 THEN ${Math.min(word.length, 8)} ELSE 0 END`);
      const score = rank.length ? Prisma.sql`(${Prisma.join(rank, ' + ')})` : Prisma.sql`0`;
      const rows = await tx.$queryRaw<{ id: string; content: string; revision: number; seq: number; visibleAt: string }[]>`
        SELECT m.id,m.content,m.revision,a.sourceSeq AS seq,m.updatedAt AS visibleAt,
          ${score} AS rank
        FROM PersonalFactAccess a JOIN Memory m ON m.id=a.memoryId
        WHERE a.timelineId=${range.scope.timelineId} AND m.identity_id='personal' AND m.status='active'
          AND a.sourceSeq>${range.afterSeq} AND a.sourceSeq<${range.beforeSeq} AND m.updatedAt<${range.cutoffAt}
          ${list ? Prisma.empty : Prisma.sql`AND ${score}>0`}
        ORDER BY rank DESC,a.sourceSeq DESC LIMIT ${range.limit}
      `;
      return rows.map(row => ({ ...row, scope: range.scope, ref: { kind: 'memory', id: row.id, revision: row.revision } }));
    },
    async readTaskGoal(input) {
      const cp = await currentTask(tx, input);
      if (!cp) return null;
      const { scope, taskId } = cp;
      if (cp.goalRef.kind === 'turn') {
        const row = await readTurn({ scope, cutoffAt: input.event.acceptedAt, seq: cp.goalRef.seq });
        return row ? { scope, taskId, ref: input.checkpoint.goalRef, content: row.question, visibleAt: row.visibleAt } : null;
      }
      const intent = await currentScheduleIntent(tx, cp);
      return intent ? {
        scope, taskId, ref: input.checkpoint.goalRef, content: intent.kind === 'check' ? intent.question : intent.text,
        visibleAt: cp.goalRef.dueAt,
      } : null;
    },
    readTaskSources: options?.readTaskSources ?? (async () => []),
    async sourcesStillCurrent(input, refs) {
      const { scope } = input;
      const line = await readTimeline({ scope, cutoffAt: input.mode === 'foreground' ? input.cutoffAt : input.event.acceptedAt });
      if (await contractVersion(tx, scope.workspaceId) !== 2) return false;
      if (input.mode === 'background') {
        const cp = await currentTask(tx, input);
        if (!cp || (cp.goalRef.kind === 'schedule' && !await currentScheduleIntent(tx, cp))) return false;
      } else if (input.originSeq <= line!.contextAfterSeq || !await (options?.preview ? Promise.resolve(options.preview) : readTurn({ scope, seq: input.originSeq, cutoffAt: input.cutoffAt }))) {
        return false;
      }
      const seqRefs = refs.filter(ref => ref.kind !== 'memory');
      if (seqRefs.some(ref => (input.mode === 'foreground' && Number(ref.id) >= input.originSeq)
        || ((input.mode === 'foreground' || ref.kind === 'conversation') && Number(ref.id) <= line!.contextAfterSeq))) return false;
      const originals = seqRefs.filter(ref => ref.kind === 'conversation').map(ref => Number(ref.id));
      const cutoffAt = input.mode === 'foreground' ? input.cutoffAt : input.event.acceptedAt;
      if (originals.length && await tx.personalTurn.count({
        where: { timelineId: scope.timelineId, kind: 'chat', seq: { in: [...new Set(originals)] }, createdAt: { lte: cutoffAt } },
      }) !== new Set(originals).size) return false;
      const firstReceipt = input.mode === 'background' && input.event.kind === 'device.receipt';
      if (firstReceipt && options?.currentTaskSources && !await options.currentTaskSources(input.checkpoint)) return false;
      const mutable = refs.filter(ref => !(firstReceipt && options?.currentTaskSources
        && ref.kind === 'personal_read' && ref.id === String(input.checkpoint.originSeq)));
      return sourcesStillCurrent(tx, scope.timelineId, [...mutable]);
    },
  };
}

export async function previewPersonalContext(tx: Tx, scope: ContextInput['scope'], question: string, cutoffAt: string,
  quoteSeq?: number, modelWindowTokens?: number | null) {
  await assertScope(tx, scope);
  const latest = await tx.personalTurn.findFirst({ where: { timelineId: scope.timelineId }, orderBy: { seq: 'desc' } });
  const seq = (latest?.seq ?? 0) + 1;
  return buildPersonalContext({ mode: 'foreground', scope, originSeq: seq, cutoffAt, quoteSeq },
    personalContextReads(tx, modelWindowTokens, { preview: { scope, seq, visibleAt: cutoffAt, kind: 'chat', status: 'queued', question } }));
}
