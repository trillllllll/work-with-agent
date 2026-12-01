import { Prisma, type GuidedNodeReview } from '@prisma/client';
import { z } from 'zod';
import type { GuidedNodeReviewView, GuidedReviewPage, GuidedSettlement } from '../../domain/guided-evidence.js';
import { ownerActor, type Actor } from '../security.js';
import { requestIdSchema } from './input.js';
import { fail, id, mutation, now, owner, prisma, requireMap, requireNode, requireSession, type Db } from './store.js';

const intervals = [1, 3, 7, 14, 30] as const;
const dayFormatters = new Map<string, Intl.DateTimeFormat>();
function learningDay(stamp: string, zone: string | null) {
  if (!zone) return null;
  try {
    let formatter = dayFormatters.get(zone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
      dayFormatters.set(zone, formatter);
    }
    return formatter.format(new Date(stamp));
  } catch { return null; }
}

function plusDays(day: string, count: number) {
  const date = new Date(day + 'T00:00:00.000Z');
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

type Flag = boolean | bigint | number;
type EvidenceRow = {
  id: string; itemId: string; sessionId: string; submittedAt: string; zone: string | null; attemptNo: number | bigint;
  gradingState: string; gradeState: string | null; result: string | null; gradeId: string | null;
  aided: Flag; retired: Flag; excluded: string | null; taught: Flag; uncertainChat: Flag; purpose: string | null;
  issuedDay: string | null; issuedAt: string | null; variant: Flag; variation: string | null; variationVerified: Flag;
  prompt: string; sourcePrompt: string | null; mistakes: string | null;
  lessonAt: string | null; lessonUnit: string | null; lessonZone: string | null;
};

// Page the complete node history. An archived/contested source remains readable but cannot prove a variant.
async function* evidenceRows(tx: Db, ownerId: string, nodeId: string) {
  let stamp = '', cursor = '';
  for (;;) {
    const rows: EvidenceRow[] = await tx.$queryRaw(Prisma.sql`
      SELECT a.id, a.itemId, a.submittedAt, a.attemptNo, s.id AS sessionId,
        json_extract(s.configJson,'$.guided.timeZone') AS zone,
        a.gradingState, g.state AS gradeState, g.result, g.id AS gradeId, g.mistakesJson AS mistakes,
        (a.assisted OR a.solutionViewed OR a.assistanceUncertain) AS aided, q.archived AS retired,
        json_extract(issued.payloadJson,'$.purpose') AS purpose, json_extract(issued.payloadJson,'$.learningDay') AS issuedDay,
        issued.createdAt AS issuedAt, json_extract(issued.payloadJson,'$.variation') AS variation,
        (json_extract(issued.payloadJson,'$.variationReview.promptVersion')='guided-variation-review-v1'
          AND json_extract(issued.payloadJson,'$.variationReview.substantive')=1) AS variationVerified,
        json_extract(v.contentJson,'$.prompt') AS prompt, json_extract(original.contentJson,'$.prompt') AS sourcePrompt,
        (original.id IS NOT NULL AND source.archived = 0 AND source.id <> q.id AND original.nodeId = v.nodeId
           AND json_extract(v.contentJson,'$.variantOfQuestionVersionId') = original.id
           AND NOT EXISTS (SELECT 1 FROM learning_guided_events rejected
               JOIN learning_practice_items originalItem ON originalItem.id=rejected.itemId
               LEFT JOIN learning_attempts rejectedAttempt ON rejectedAttempt.id=rejected.attemptId
               WHERE rejected.kind='excluded' AND originalItem.questionVersionId=original.id
                 AND (json_extract(rejected.payloadJson,'$.gradeId') IS NULL
                      OR json_extract(rejected.payloadJson,'$.gradeId')=rejectedAttempt.currentGradeId))) AS variant,
        EXISTS (SELECT 1 FROM learning_guided_events taught WHERE taught.sessionId=s.id AND taught.nodeId=v.nodeId
          AND taught.kind='lesson' AND taught.createdAt <= a.submittedAt) AS taught,
        EXISTS (SELECT 1 FROM learning_guided_events help WHERE help.sessionId=s.id AND help.nodeId=v.nodeId
          AND help.kind IN ('chat_exposure_uncertain','reference_exposure') AND help.createdAt <= a.submittedAt) AS uncertainChat,
        (SELECT json_extract(x.payloadJson,'$.reason') FROM learning_guided_events x WHERE x.sessionId=s.id
          AND x.kind='excluded' AND x.itemId=i.id AND (x.attemptId IS NULL OR x.attemptId=a.id)
          AND (json_extract(x.payloadJson,'$.gradeId') IS NULL OR json_extract(x.payloadJson,'$.gradeId')=g.id)
          ORDER BY x.sequence DESC LIMIT 1) AS excluded,
        lesson.createdAt AS lessonAt, lesson.sessionId AS lessonUnit, json_extract(ls.configJson,'$.guided.timeZone') AS lessonZone
      FROM learning_attempts a JOIN learning_practice_items i ON i.id=a.itemId
      JOIN learning_practice_sessions s ON s.id=i.sessionId AND s.mode='guided' AND s.ownerId=a.ownerId
      JOIN learning_question_versions v ON v.id=a.questionVersionId AND v.id=i.questionVersionId
      JOIN learning_questions q ON q.id=v.questionId
      LEFT JOIN learning_grades g ON g.id=a.currentGradeId AND g.attemptId=a.id AND g.version=a.gradingVersion
      LEFT JOIN learning_guided_events issued ON issued.sessionId=s.id AND issued.itemId=i.id
        AND issued.questionVersionId=v.id AND issued.nodeId=v.nodeId AND issued.kind='issued'
      LEFT JOIN learning_question_versions original ON original.id=json_extract(issued.payloadJson,'$.sourceVersionId')
      LEFT JOIN learning_questions source ON source.id=original.questionId
      LEFT JOIN learning_guided_events lesson ON lesson.id=(
        SELECT e.id FROM learning_guided_events e JOIN learning_practice_sessions es ON es.id=e.sessionId
        WHERE e.nodeId=v.nodeId AND e.kind='lesson' AND e.createdAt <= a.submittedAt AND es.ownerId=a.ownerId AND es.mode='guided'
        ORDER BY e.createdAt DESC,e.sequence DESC,e.id DESC LIMIT 1)
      LEFT JOIN learning_practice_sessions ls ON ls.id=lesson.sessionId
      WHERE a.ownerId=${ownerId} AND v.nodeId=${nodeId} AND (a.submittedAt>${stamp} OR (a.submittedAt=${stamp} AND a.id>${cursor}))
      ORDER BY a.submittedAt,a.id LIMIT 128`);
    for (const row of rows) yield row;
    if (rows.length < 128) return;
    stamp = rows[rows.length - 1].submittedAt;
    cursor = rows[rows.length - 1].id;
  }
}

type Projection = Pick<GuidedNodeReview, 'stage' | 'suggestedDueDay' | 'lastVerifiedDay' | 'lastAttemptId' | 'lastGradeId'>;
const emptyProjection = (): Projection => ({ stage: 0, suggestedDueDay: null, lastVerifiedDay: null, lastAttemptId: null, lastGradeId: null });
const normalizePrompt = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\p{Number}+/gu, '#').replace(/[\p{Punctuation}\p{Separator}\s]/gu, '');

function documentedVariation(row: EvidenceRow) {
  if (!row.variationVerified || !row.variant || !row.sourcePrompt || !row.variation || normalizePrompt(row.sourcePrompt) === normalizePrompt(row.prompt)) return false;
  // The issuer freezes separate descriptions of the changed condition and reasoning.
  const [condition, ...parts] = row.variation.split('；');
  const reasoning = parts.join('；').trim();
  return condition.trim().length >= 3 && reasoning.length >= 3 && normalizePrompt(condition) !== normalizePrompt(reasoning);
}

async function compute(tx: Db, ownerId: string, nodeId: string, settlement?: GuidedSettlement) {
  const projection = emptyProjection();
  let lastUnitAnswerPassed = false;
  let previous: { sessionId: string; day: string; stamp: string } | undefined;
  for await (const row of evidenceRows(tx, ownerId, nodeId)) {
    const unit = settlement?.sessionId === row.sessionId ? settlement : undefined;
    if (unit) { unit.submitted++; lastUnitAnswerPassed = false; }
    if (row.retired || row.excluded || row.gradingState === 'needs_review' || row.gradingState === 'failed' || row.result === 'unresolved') {
      if (unit) {
        unit.unresolved++;
        unit.blockers.push(row.excluded === 'untaught' ? '本题的前置内容尚未讲到' : '题目或判定需要核对');
      }
      continue;
    }
    if (row.gradingState !== 'succeeded' || row.gradeState !== 'succeeded' || !row.gradeId) {
      if (unit) unit.pendingGrading++;
      continue;
    }
    const day = learningDay(row.submittedAt, row.zone);
    // Never infer a missing teaching sequence or time zone for an older record.
    if (!day || !row.issuedAt || row.issuedAt > row.submittedAt || row.issuedDay !== learningDay(row.issuedAt, row.zone)
        || !['training', 'retest', 'correction'].includes(row.purpose ?? '')) continue;
    const independent = !row.aided && !row.uncertainChat && Number(row.attemptNo) === 1;
    const beforeTeaching = row.purpose === 'retest' && !row.taught && independent;
    if (unit && beforeTeaching) unit.preTeachingAttempts++;
    let anchor = previous;
    if (row.lessonAt && row.lessonUnit && (!anchor || row.lessonAt >= anchor.stamp)) {
      const taughtDay = learningDay(row.lessonAt, row.lessonZone);
      anchor = taughtDay ? { sessionId: row.lessonUnit, stamp: row.lessonAt, day: taughtDay } : undefined;
    }
    const crossDay = beforeTeaching && documentedVariation(row) && anchor && row.sessionId !== anchor.sessionId && day > anchor.day
      && day !== learningDay(anchor.stamp, row.zone);
    if (row.result === 'correct') {
      if (unit) lastUnitAnswerPassed = independent;
      if (crossDay) {
        projection.stage = Math.min(intervals.length, projection.stage + 1);
        projection.lastVerifiedDay = day;
        projection.suggestedDueDay = plusDays(day, intervals[projection.stage - 1]);
        if (unit) unit.crossDayPassed++;
      } else if (unit) unit.trainingPassed++;
    } else if (unit && (row.result === 'incorrect' || row.result === 'partial')) {
      const mistakes: unknown = row.mistakes ? JSON.parse(row.mistakes) : [];
      if (Array.isArray(mistakes)) unit.blockers.push(...mistakes.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).slice(0, 2));
    }
    if (!projection.suggestedDueDay || (crossDay && row.result !== 'correct')) projection.suggestedDueDay = plusDays(day, 1);
    projection.lastAttemptId = row.id;
    projection.lastGradeId = row.gradeId;
    previous = { sessionId: row.sessionId, day, stamp: row.submittedAt };
  }
  return { projection, lastUnitAnswerPassed };
}

function view(row: GuidedNodeReview, title: string): GuidedNodeReviewView {
  const { nodeId, mapId, stage, suggestedDueDay, manualDueDay, paused, revision, lastVerifiedDay, lastAttemptId, lastGradeId } = row;
  return { nodeId, mapId, title, stage, dueDay: manualDueDay ?? suggestedDueDay, suggestedDueDay, manualDueDay, paused, revision, lastVerifiedDay, lastAttemptId, lastGradeId };
}

async function reviewEvent(tx: Db, row: GuidedNodeReview, eventKey: string, before: GuidedNodeReview | null) {
  await tx.guidedNodeReviewEvent.create({ data: { id: id(), reviewId: row.id, eventKey, beforeJson: JSON.stringify(before), afterJson: JSON.stringify(row), createdAt: now() } });
}

export async function refreshGuidedEvidenceForQuestion(tx: Db, ownerId: string, questionId: string, eventKey: string) {
  const question = await tx.learningQuestion.findUnique({ where: { id: questionId } });
  if (!question) return;
  const existing = await tx.guidedNodeReview.findUnique({ where: { ownerId_nodeId: { ownerId, nodeId: question.nodeId } } });
  if (!existing && !await tx.learningGuidedEvent.findFirst({where:{nodeId:question.nodeId,kind:'issued'},select:{id:true}})) return;
  if (existing && await tx.guidedNodeReviewEvent.findUnique({ where: { reviewId_eventKey: { reviewId: existing.id, eventKey } } })) return;
  const { projection } = await compute(tx, ownerId, question.nodeId);
  if (!existing && !projection.lastAttemptId) return;
  if (existing && (Object.keys(projection) as (keyof Projection)[]).every(k => existing[k] === projection[k])) return;
  const stamp = now();
  const row = existing
    ? await tx.guidedNodeReview.update({ where: { id: existing.id, revision: existing.revision }, data: { ...projection, revision: { increment: 1 }, updatedAt: stamp } })
    : await tx.guidedNodeReview.create({ data: { ...projection, id: id(), mapId: question.mapId, nodeId: question.nodeId, ownerId, updatedAt: stamp } });
  await reviewEvent(tx, row, eventKey, existing);
}

export async function guidedReviews(value: unknown, actor: Actor = ownerActor): Promise<GuidedReviewPage> {
  owner(actor);
  const { mapId } = z.object({ mapId: z.string().min(1).optional() }).parse(value);
  if (mapId) await requireMap(prisma, mapId);
  const rows = await prisma.guidedNodeReview.findMany({ where: { ownerId: actor.id, mapId } });
  const nodes = rows.length ? await prisma.learningNode.findMany({ where: { id:{in:rows.map(row=>row.nodeId)}, mapId, kind: 'item', deletedAt: null, map:{deletedAt:null} }, select: { id: true, title: true } }) : [];
  const titles = new Map(nodes.map(n => [n.id, n.title]));
  const items = rows.filter(r => titles.has(r.nodeId)).map(r => view(r, titles.get(r.nodeId)!));
  items.sort((a,b) => Number(a.paused) - Number(b.paused) || (a.dueDay ?? 'z').localeCompare(b.dueDay ?? 'z') || a.nodeId.localeCompare(b.nodeId));
  return { items };
}

const adjustSchema = z.object({
  requestId: requestIdSchema, expectedRevision: z.number().int().positive(), paused: z.boolean().optional(),
  dueDay: z.string().date().nullable().optional(), automatic: z.literal(true).optional(),
}).strict().refine(v => (v.automatic || v.dueDay !== undefined || v.paused !== undefined) && !(v.automatic && v.dueDay), '请选择改期、暂停或恢复规则排期');
export async function adjustGuidedReview(nodeId: string, value: unknown, actor: Actor = ownerActor) {
  const input = adjustSchema.parse(value);
  return mutation(actor, input.requestId, 'guided.review.adjust', { ...input, nodeId }, async tx => {
    const node = await requireNode(tx, nodeId);
    const row = await tx.guidedNodeReview.findUnique({ where: { ownerId_nodeId: { ownerId: actor.id, nodeId } } });
    if (!row) return fail('NOT_FOUND', '该知识点没有陪学复习安排', 404);
    if (row.revision !== input.expectedRevision) return fail('VERSION_CONFLICT', '复习安排已更新');
    const updated = await tx.guidedNodeReview.update({ where: { id: row.id, revision: row.revision },
      data: { paused: input.paused, manualDueDay: input.automatic ? null : input.dueDay, revision: { increment: 1 }, updatedAt: now() } });
    await reviewEvent(tx, updated, 'manual:' + input.requestId, row);
    return { review: view(updated, node.title) };
  });
}

async function guidedUnit(tx: Db, sessionId: string, ownerId: string) {
  const session = await requireSession(tx, sessionId, ownerId);
  const config = JSON.parse(session.configJson);
  if (session.mode !== 'guided' || typeof config.guided?.nodeId !== 'string') return fail('NOT_FOUND', '陪学单元不存在', 404);
  return { session, nodeId: config.guided.nodeId as string };
}

function isArtifactReference(value: string) {
  if (/^[a-f\d]{7,64}$/i.test(value)) return true;
  if (/^(commit|run|artifact|document|log):\S+$/iu.test(value)) return true;
  if (/^https?:\/\//iu.test(value)) {
    try { return Boolean(new URL(value).hostname); } catch { return false; }
  }
  return !/^[a-z-]+:\/\//iu.test(value) && (/[^/\\][/\\][^/\\]/u.test(value) || /\.\w+(?:[#:]\S*)?$/u.test(value));
}
const artifactSchema = z.object({
  requestId: requestIdSchema, title: z.string().trim().min(1).max(200),
  reference: z.string().trim().min(1).max(2000).refine(isArtifactReference, '请填写可复查的提交、文件路径、运行标识或链接'),
  observedResult: z.string().trim().min(1).max(2000), authorship: z.literal('learner'), confirmed: z.literal(true),
}).strict();
export async function registerGuidedArtifact(sessionId: string, value: unknown, actor: Actor = ownerActor) {
  const input = artifactSchema.parse(value);
  return mutation(actor, input.requestId, 'guided.artifact.register', { ...input, sessionId }, async tx => {
    const { session, nodeId } = await guidedUnit(tx, sessionId, actor.id);
    await requireNode(tx, nodeId, session.mapId);
    const artifact = await tx.guidedEngineeringArtifact.create({ data: {
      id: id(), sessionId, ownerId: actor.id, nodeId, title: input.title, reference: input.reference,
      observedResult: input.observedResult, createdAt: now(),
    }, select: { id: true, title: true, reference: true, observedResult: true, createdAt: true } });
    return { artifact };
  });
}

const observedReference = z.object({
  requestId: requestIdSchema, mapId: z.string().min(1), sessionId: z.string().min(1).optional(),
});
const exposureSchema = z.discriminatedUnion('kind', [
  observedReference.extend({ kind:z.literal('figure'), figureRevision:z.number().int().positive().optional() }).strict(),
  observedReference.extend({ kind:z.literal('note'), nodeId:z.string().min(1) }).strict(),
  observedReference.extend({ kind:z.literal('history'), attemptId:z.string().min(1) }).strict(),
]);

/** Called when a reference actually becomes visible. A question's own frozen illustration is part of its stem. */
export async function recordGuidedReferenceExposure(value: unknown, actor: Actor = ownerActor) {
  const input = exposureSchema.parse(value);
  return mutation(actor, input.requestId, 'guided.reference.exposure', input, async tx => {
    const unit = await tx.learningPracticeSession.findFirst({ where: {
      id:input.sessionId, ownerId:actor.id, mapId:input.mapId, mode:'guided', state:{in:['active','paused']},
    }, orderBy:[{updatedAt:'desc'},{id:'desc'}] });
    if (!unit) return {recorded:false};
    const nodeId = JSON.parse(unit.configJson).guided?.nodeId;
    if (typeof nodeId !== 'string') return {recorded:false};
    let source: Record<string,unknown>;
    if (input.kind === 'figure') {
      const figure = await tx.learningFigure.findUnique({where:{mapId:unit.mapId}});
      if (!figure) return {recorded:false};
      const drawn = JSON.parse(figure.nodeIdsJson) as string[];
      const unsure = !drawn.length || (input.figureRevision !== undefined && input.figureRevision !== figure.revision);
      if (!unsure && !drawn.includes(nodeId)) return {recorded:false};
      source = {kind:input.kind, figureId:figure.id, revision:input.figureRevision ?? figure.revision, uncertain:unsure};
    } else if (input.kind === 'note') {
      if (input.nodeId !== nodeId) return {recorded:false};
      source = {kind:input.kind, nodeId};
    } else {
      const attempt = await tx.learningAttempt.findUnique({where:{id:input.attemptId}});
      if (!attempt || attempt.ownerId !== actor.id) return {recorded:false};
      const version = await tx.learningQuestionVersion.findUnique({where:{id:attempt.questionVersionId}});
      if (version?.nodeId !== nodeId) return {recorded:false};
      source = {kind:input.kind, attemptId:attempt.id, questionVersionId:attempt.questionVersionId};
    }
    const payloadJson = JSON.stringify(source);
    const seen = await tx.learningGuidedEvent.findFirst({where:{sessionId:unit.id,nodeId,kind:'reference_exposure',payloadJson},select:{id:true}});
    if (!seen) {
      const last = await tx.learningGuidedEvent.findFirst({where:{sessionId:unit.id},orderBy:{sequence:'desc'},select:{sequence:true}});
      await tx.learningGuidedEvent.create({data:{id:id(),sessionId:unit.id,nodeId,sequence:(last?.sequence ?? 0)+1,kind:'reference_exposure',payloadJson,createdAt:now()}});
    }
    return {recorded:true};
  });
}

export async function guidedSettlement(sessionId: string, actor: Actor = ownerActor): Promise<GuidedSettlement> {
  owner(actor);
  return prisma.$transaction(async tx => {
    const { session, nodeId } = await guidedUnit(tx, sessionId, actor.id);
    const engineering = await tx.guidedEngineeringArtifact.findMany({ where: { ownerId: actor.id, sessionId },
      select: { id: true, title: true, reference: true, observedResult: true, createdAt: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const settlement: GuidedSettlement = { sessionId, outcome: session.state === 'active' ? 'active' : 'partial',
      durationMinutes: null, submitted: 0, pendingGrading: 0, unresolved: 0, preTeachingAttempts: 0, trainingPassed: 0,
      crossDayPassed: 0, engineering, blockers: [], nextStep: '', saved: { attempts: 0, artifacts: engineering.length } };
    const { lastUnitAnswerPassed } = await compute(tx, actor.id, nodeId, settlement);
    settlement.saved.attempts = settlement.submitted;
    settlement.blockers = [...new Set(settlement.blockers)].slice(0, 5);
    const finish = await tx.learningGuidedEvent.findFirst({ where: { sessionId, kind: 'finished' }, orderBy: { sequence: 'desc' } });
    const stoppedAfterAnswer = finish && ['goal','user','budget'].includes(JSON.parse(finish.payloadJson).reason);
    if (session.state === 'finished' && stoppedAfterAnswer && lastUnitAnswerPassed) settlement.outcome = 'completed';
    const review = await tx.guidedNodeReview.findUnique({ where: { ownerId_nodeId:{ownerId:actor.id,nodeId} } });
    const due = review?.manualDueDay ?? review?.suggestedDueDay;
    const title: string = JSON.parse(session.configJson).guided.nodeTitle || session.mapTitle;
    if (settlement.pendingGrading) settlement.nextStep = '等待已提交答案的判题结果';
    else if (settlement.unresolved) settlement.nextStep = '核对题目条件和判定';
    else if (settlement.outcome === 'completed' && review?.paused) settlement.nextStep = '该知识点已暂停复习，可在复习安排中恢复';
    else if (settlement.outcome === 'completed' && due) settlement.nextStep = `在 ${due} 对「${title}」做新的无提示变式`;
    else if (settlement.blockers.length) settlement.nextStep = `下次先处理「${settlement.blockers[0]}」`;
    else settlement.nextStep = `继续「${title}」的未完成目标`;
    return settlement;
  });
}
