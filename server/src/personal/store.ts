import { createHash, randomUUID } from 'node:crypto';
import { type PersonalTurn, Prisma } from '@prisma/client';
import { personalStore as db } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { ownerActor } from '../application/security.js';

export const now = () => new Date().toISOString();
export const missing = () => new DomainError('NOT_FOUND', '记录不存在', 404);
export async function currentOwnerTimeline(tx: Prisma.TransactionClient) {
  const workspace = await tx.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  if (!workspace) return null;
  return tx.personalTimeline.findUnique({
    where: { ownerId_workspaceId: { ownerId: ownerActor.id, workspaceId: workspace.workspaceId } },
    select: { id: true },
  });
}
export async function timelineFor(ownerId: string, expectedWorkspace?: string) {
  return db.$transaction(async (tx) => {
    const { workspaceId } = await tx.syncWorkspace.upsert({
      where: { id: 'workspace' },
      create: { id: 'workspace', workspaceId: randomUUID(), createdAt: now() },
      update: {},
    });
    if (expectedWorkspace && expectedWorkspace !== workspaceId)
      throw new DomainError('WORKSPACE_CHANGED', '工作区身份已变化，本机待同步修改已保留', 409);
    const key = { ownerId, workspaceId };
    return tx.personalTimeline.upsert({ where: { ownerId_workspaceId: key }, create: key, update: {} });
  });
}

export async function acceptTurn(
  tx: Prisma.TransactionClient,
  timelineId: string,
  requestKey: string,
  kind: string,
  question: string,
  parameters: unknown,
) {
  const inputHash = createHash('sha256')
    .update(JSON.stringify([kind, question, parameters]))
    .digest('hex');
  const existing = await tx.personalTurn.findUnique({
    where: { timelineId_requestKey: { timelineId, requestKey } },
  });
  if (existing) {
    if (existing.inputHash !== inputHash)
      throw new DomainError('IDEMPOTENCY_CONFLICT', '相同请求标识对应不同内容', 409);
    return { row: existing, fresh: false };
  }
  if (
    kind === 'chat' &&
    (await tx.personalTurn.findFirst({
      where: { timelineId, status: 'running', kind },
      select: { seq: true },
    }))
  ) {
    throw new DomainError('PERSONAL_BUSY', '另一端正在回复，请稍后发送', 409);
  }
  const stamp = now();
  const row = await tx.personalTurn.create({
    data: {
      timelineId,
      requestKey,
      inputHash,
      kind,
      question,
      topic: '',
      answer: '',
      status: kind === 'chat' ? 'running' : 'pending',
      updatedAt: stamp,
      createdAt: stamp,
    },
  });
  if (kind === 'chat') await indexText(tx, row, question);
  return { row, fresh: true };
}

export function publicTurn({
  topic,
  choices,
  seq,
  question,
  answer,
  error,
  status,
  createdAt,
  kind,
  requestKey,
}: PersonalTurn) {
  return {
    suggestRemember:
      kind === 'chat' &&
      status === 'completed' &&
      !topic.startsWith('reference:') &&
      /^(我(?:长期|通常|习惯|偏好)|I (?:usually|prefer)\b)/i.test(question),
    offlineReadable: kind === 'chat' && !topic.startsWith('reference:') && status === 'completed',
    choices: JSON.parse(choices) as number[],
    seq,
    question,
    answer,
    error,
    status,
    createdAt,
    kind,
    requestKey,
  };
}
export async function page(timelineId: string, before?: number, after?: number) {
  const rows = await db.personalTurn.findMany({
    where: { timelineId, seq: { lt: before, gt: after } },
    orderBy: { seq: after ? 'asc' : 'desc' },
    take: 41,
  });
  const visible = rows.slice(0, 40);
  if (!after) visible.reverse();
  const grants = await visibleGrants(timelineId, visible);
  return {
    timelineId,
    rows: visible.map((row) => ({ ...publicTurn(row), grant: grants.get(row.seq) })),
    hasOlder: after ? true : rows.length > 40,
    hasNewer: before ? true : !!after && rows.length > 40,
  };
}

// Inverted index of words and Chinese bigrams. A lookup starts at a token in this timeline.
export function tokens(text: string) {
  const keys = new Set<string>();
  for (const match of text.toLowerCase().matchAll(/[a-z0-9_-]+|[\p{Script=Han}]+/gu)) {
    const word = match[0];
    if (/^[a-z0-9_-]/.test(word)) keys.add(word.slice(0, 80));
    else
      for (let i = 0; i < word.length; i++) {
        keys.add(word[i]);
        if (i) keys.add(word.slice(i - 1, i + 1));
      }
  }
  return [...keys];
}
// Include Unicode substrings so punctuation and partial words cannot degrade to a history scan.
function searchKeys(text: string) {
  const keys = new Set<string>();
  for (const segment of text.toLowerCase().split(/\s+/u)) {
    const chars = Array.from(segment);
    for (let i = 0; i < chars.length; i++)
      for (let n = 1; n <= 3 && i + n <= chars.length; n++) {
        keys.add(chars.slice(i, i + n).join(''));
      }
  }
  return [...keys];
}
export async function indexText(tx: Prisma.TransactionClient, row: PersonalTurn, text: string) {
  const keys = searchKeys(text);
  for (let i = 0; i < keys.length; i += 200) {
    const values = keys.slice(i, i + 200).map((key) => Prisma.sql`(${row.timelineId},${key},${row.seq})`);
    await tx.$executeRaw`INSERT OR IGNORE INTO PersonalTerm(timelineId,token,seq) VALUES ${Prisma.join(values)}`;
  }
}
export async function findOriginals(
  timelineId: string,
  q: string,
  from?: string,
  until?: string,
  before?: number,
) {
  const upper = before ?? Number.MAX_SAFE_INTEGER;
  if (!q) {
    // The cursor is the last displayed row, including its timestamp when clocks tie.
    const cursor = before
      ? await db.personalTurn.findFirst({ where: { seq: before, timelineId }, select: { createdAt: true } })
      : null;
    if (before && !cursor) throw missing();
    const rows = await db.$queryRaw<PersonalTurn[]>`
      SELECT * FROM PersonalTurn WHERE timelineId=${timelineId} AND kind='chat' AND status IN ('completed','failed')
      AND createdAt>=${from ?? ''} AND createdAt<${until ?? '9999'}
      AND (createdAt,seq)<(${cursor?.createdAt ?? '9999'},${upper})
      ORDER BY createdAt DESC,seq DESC LIMIT 21`;
    return { rows: rows.slice(0, 20).map(publicTurn), before: rows.length > 20 ? rows[19].seq : null };
  }
  const key = searchKeys(q).sort((a, b) => b.length - a.length)[0];
  if (!key) return { rows: [], before: null };
  // Inspect at most 80 postings even for a very common substring. Return the
  // last inspected position, including on pages with zero exact matches.
  const candidates = await db.personalTerm.findMany({
    where: { timelineId, token: key, seq: { lt: upper } },
    select: { seq: true },
    orderBy: { seq: 'desc' },
    take: 81,
  });
  const window = candidates.slice(0, 80);
  if (!window.length) return { rows: [], before: null };
  const rows = await db.$queryRaw<PersonalTurn[]>`
    SELECT * FROM PersonalTurn NOT INDEXED WHERE seq IN (${Prisma.join(window.map((x) => x.seq))})
    AND timelineId=${timelineId} AND kind='chat' AND status IN ('completed','failed') AND createdAt>=${from ?? ''} AND createdAt<${until ?? '9999'} ORDER BY seq DESC`;
  const needle = q.toLowerCase();
  const exact = rows.filter(
    (row) => row.question.toLowerCase().includes(needle) || row.answer.toLowerCase().includes(needle),
  );
  return {
    rows: exact.slice(0, 20).map(publicTurn),
    before: exact.length > 20 ? exact[19].seq : candidates.length > 80 ? window[79].seq : null,
  };
}

export async function visibleGrants(timelineId: string, rows: PersonalTurn[]) {
  const seqs = rows.filter((row) => row.kind === 'device').map((row) => row.seq);
  const grants = seqs.length
    ? await db.personalDeviceRead.findMany({
        where: { timelineId, seq: { in: seqs } },
        select: { seq: true, selection: true },
      })
    : [];
  return new Map(
    grants.map((row) => [
      row.seq,
      JSON.parse(row.selection) as {
        operation: { kind: 'branch' | 'text'; path?: string; offset?: number; length?: number };
        nodeName: string;
        projectName: string;
      },
    ]),
  );
}
