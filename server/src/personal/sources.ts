import { Prisma, type PersonalTurn } from '@prisma/client';
import type { AssistantSource } from '../domain/assistant-source.js';
import { DomainError } from '../domain/task.js';
import { personalStore as db } from '../infrastructure/prisma.js';
import { publishedRead } from './authorization/production-store.js';
import { citationPattern, personalReplyText, withoutCitations } from './reply-text.js';

export type PersonalSourceRef =
  | { kind: 'memory'; id: string; revision: number }
  | { kind: 'conversation' | 'personal_read'; id: string };

type Evidence = { source: AssistantSource; content: string };
const sourceKey = (ref: { kind: string; id: string; revision?: number }) =>
  JSON.stringify([ref.kind, ref.id, ref.revision]);

async function evidenceFor(timelineId: string, refs: PersonalSourceRef[], tx: Prisma.TransactionClient = db) {
  const result = new Map<string, Evidence>();
  const memoryIds = [...new Set(refs.filter((ref) => ref.kind === 'memory').map((ref) => ref.id))];
  if (memoryIds.length) {
    const facts = await tx.$queryRaw<Array<{ id: string; revision: number; title: string; content: string; createdAt: string }>>`
      SELECT m.id,m.revision,m.title,m.content,m.updatedAt AS createdAt
      FROM PersonalFactAccess a JOIN Memory m ON m.id=a.memoryId
      WHERE a.timelineId=${timelineId} AND m.identity_id='personal' AND m.status='active'
      AND m.id IN (${Prisma.join(memoryIds)})`;
    for (const { content, ...fact } of facts) {
      const source = { kind: 'memory' as const, ...fact };
      result.set(sourceKey(source), { source, content });
    }
  }
  const seqs = [...new Set(refs.filter((ref) => ref.kind !== 'memory').map((ref) => Number(ref.id)))];
  if (!seqs.length) return result;
  const rows = await tx.personalTurn.findMany({
    where: { timelineId, seq: { in: seqs }, status: 'completed', kind: { in: ['chat', 'device'] } },
    select: { seq: true, kind: true, question: true, answer: true, createdAt: true, runtimeTaskId: true, sourcesJson: true },
  });
  const receipts = await tx.personalDeviceRead.findMany({
    where: { timelineId, seq: { in: rows.filter((row) => row.kind === 'device').map((row) => row.seq) }, OR: [{ status: 'completed', runtimeTaskId: null }, { runtimeTaskId: { not: null }, status: { in: ['approved', 'expired'] } }] },
  });
  const dependencies = new Map(rows.filter(row => row.kind === 'chat' && row.runtimeTaskId)
    .map(row => [row.seq, mutableSourceRefs(row.sourcesJson)]));
  const required = [...dependencies.values()].flat();
  const permitted = required.length ? await evidenceFor(timelineId, required, tx) : undefined;
  const line = receipts.some(receipt => receipt.runtimeTaskId) ? await tx.personalTimeline.findUnique({ where: { id: timelineId } }) : null;
  for (const row of rows) {
    const id = String(row.seq);
    if (row.kind === 'chat') {
      if (dependencies.get(row.seq)?.some(ref => !permitted?.has(sourceKey(ref)))) continue;
      const source = { kind: 'conversation' as const, id, title: row.question.slice(0, 96), createdAt: row.createdAt };
      const content = row.question + '\n\n' + withoutCitations(personalReplyText(row.answer));
      result.set(sourceKey(source), { source, content });
    } else {
      const receipt = receipts.find((grant) => grant.seq === row.seq);
      if (!receipt) continue;
      const content = receipt.runtimeTaskId
        ? (line && await publishedRead(tx, receipt, { ownerId: line.ownerId, workspaceId: line.workspaceId, timelineId }))
        : row.answer;
      if (!content) continue;
      const { nodeName, projectName } = JSON.parse(receipt.selection);
      const source = { kind: 'personal_read' as const, id, title: projectName + ' · ' + nodeName, createdAt: row.createdAt };
      result.set(sourceKey(source), { source, content });
    }
  }
  return result;
}

export async function resolvePersonalSource(timelineId: string, ref: PersonalSourceRef) {
  const evidence = await db.$transaction(async tx => (await evidenceFor(timelineId, [ref], tx)).get(sourceKey(ref)));
  if (!evidence) throw new DomainError('NOT_FOUND', '来源已不可用', 404);
  return { title: evidence.source.title, content: evidence.content };
}

export async function sourcesStillCurrent(tx: Prisma.TransactionClient, timelineId: string, refs: PersonalSourceRef[]) {
  const mutable = refs.filter((ref) => ref.kind !== 'conversation');
  const evidence = await evidenceFor(timelineId, mutable, tx);
  return mutable.every((ref) => evidence.has(sourceKey(ref)));
}

function mutableSourceRefs(sourcesJson: string) {
  return (JSON.parse(sourcesJson) as PersonalSourceRef[]).filter(ref => ref.kind !== 'conversation');
}

export async function visibleReplies(timelineId: string, rows: PersonalTurn[], read: Prisma.TransactionClient = db) {
  const refsFor = rows.map((row) => {
    const answer = row.kind === 'chat' ? personalReplyText(row.answer) : row.answer;
    const refs = JSON.parse(row.sourcesJson) as PersonalSourceRef[];
    const picked = row.kind === 'chat' && row.status === 'completed'
      ? [...answer.matchAll(citationPattern())].flatMap((match) => {
          const ref = refs[Number(match[1]) - 1];
          return ref ? [ref] : [];
        })
      : row.kind === 'device' && row.status === 'completed'
        ? [{ kind: 'personal_read' as const, id: String(row.seq) }]
        : [];
    const required = row.runtimeTaskId ? mutableSourceRefs(row.sourcesJson) : [];
    if (row.runtimeTaskId && row.kind === 'device' && row.status === 'completed') required.push(...picked);
    return { answer, refs, picked, required };
  });
  const available = await evidenceFor(timelineId, refsFor.flatMap(({ picked, required }) => [...picked, ...required]), read);
  return refsFor.map(({ answer, refs, picked, required }, index) => {
    if (required.some(ref => !available.has(sourceKey(ref)))) return { sources: [], answer: '' };
    const sources = [...new Set(picked.map(sourceKey))].flatMap((key) => {
      const source = available.get(key)?.source;
      return source ? [source] : [];
    });
    return {
      sources,
      ...(rows[index].kind === 'device' && rows[index].runtimeTaskId && picked[0]
        ? { readResult: available.get(sourceKey(picked[0]))?.content } : {}),
      answer: rows[index].kind === 'chat' ? answer.replace(citationPattern(), (_match, n) => {
        const ref = refs[Number(n) - 1];
        const i = ref ? sources.findIndex((source) => sourceKey(source) === sourceKey(ref)) : -1;
        return i >= 0 ? '[' + (i + 1) + '](#source-' + (i + 1) + ')' : '';
      }) : answer,
    };
  });
}
