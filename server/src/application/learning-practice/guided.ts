import { z } from 'zod';
import { currentLocale } from '../../i18n/index.js';
import { Prisma, type LearningGuidedEvent, type LearningJob, type LearningPracticeSession } from '@prisma/client';
import type { Actor } from '../security.js';
import type { GuidedConfig, GuidedUnitView, GuidedPhase, GuidedFeedback } from '../../domain/guided-learning.js';
import { sanitizeSvg } from '../../agent/svg-sanitize.js';
import { refreshGuidedEvidenceForQuestion } from './guided-evidence.js';
import { requestIdSchema, questionSchema, type FrozenQuestion } from './input.js';
import { commandDigest, fail, id, json, mutation, now, owner, ownerActor, placePracticeQuestion, prisma, requireMap, requireNode, requireSession, sessionView, type Db } from './store.js';
const formatSchema = z.enum(['single', 'multiple', 'boolean', 'short', 'rebuild', 'coach']);
const zone = z.string().min(1).max(100).refine(value => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  }
  catch {
    return false;
  }
}, '无效的学习时区');
const startSchema = z.object({
  requestId: requestIdSchema, mapId: z.string().min(1), nodeId: z.string().min(1),
  goalScope: z.enum(['node','specific']).default('specific'),
  goal: z.string().trim().min(1).max(1000), endCondition: z.string().trim().min(1).max(500),
  budgetMinutes: z.number().int().min(1).max(240), timeZone: zone,
  intent: z.enum(['new', 'review', 'practice']), format: formatSchema.default('single'),
}).strict();
const stepSchema = z.object({
  requestId: requestIdSchema, expectedRevision: z.number().int().positive(),
  lessonEventId: z.string().min(1).optional(),
  action: z.enum(['view_lesson', 'continue', 'pause', 'resume', 'finish', 'retry_generation', 'report_ambiguity', 'report_gap']),
}).strict();
export const variationVerdict = z.object({
  substantive: z.literal(true), changedCondition: z.string().trim().min(3).max(1000), changedReasoning: z.string().trim().min(3).max(1000),
}).strict();
export const lessonOutput = z.object({ lesson: z.string().trim().min(1).max(3500) }).strict();
export const diagnosisOutput = z.object({
  kind: z.enum(['ambiguous', 'untaught', 'misconception']), detail: z.string().trim().min(1).max(1500),
}).strict();
export type GuidedDiagnosis = z.infer<typeof diagnosisOutput> & {
  model?: string | null;
};
const guidedQuestionOutput = z.object({
  question: questionSchema,
  variation: z.object({ condition: z.string().trim().min(3).max(1000), reasoning: z.string().trim().min(3).max(1000) }).strict().nullish(),
  visual: z.object({ svg: z.string().max(64000), conditions: z.string().trim().min(1).max(2000) }).strict().nullish(),
}).strict();
type Purpose = 'training' | 'retest' | 'correction';
interface GuidedJobInput {
  unit: GuidedConfig;
  node: {
    id: string;
    title: string;
    detail: string;
    revision: number;
  };
  purpose: Purpose;
  round: number;
  position: number;
  lessons: string[];
  teachingFigure?: {
    revision: number;
    svg: string;
  };
  sourceQuestion: {
    versionId: string;
    question: FrozenQuestion;
  } | null;
  previousAnswer: {
    answer: unknown;
    result: string;
    diagnosis: string;
  } | null;
}
const configOf = (s: LearningPracticeSession) => json<{
  guided: GuidedConfig;
}>(s.configJson).guided;
const dataOf = (e: LearningGuidedEvent) => json<Record<string, unknown>>(e.payloadJson);
const eventList = (tx: Db, sessionId: string) => tx.learningGuidedEvent.findMany({ where: { sessionId }, orderBy: { sequence: 'asc' } });
export const guidedDay = (at: string, timeZone: string) => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(new Date(at));
async function addEvent(tx: Db, s: LearningPracticeSession, kind: string, payload: Record<string, unknown> = {}, ref: {
  itemId?: string;
  attemptId?: string;
  questionVersionId?: string;
} = {}) {
  const last = await tx.learningGuidedEvent.findFirst({ where: { sessionId: s.id }, orderBy: { sequence: 'desc' }, select: { sequence: true } });
  return tx.learningGuidedEvent.create({ data: { id: id(), sessionId: s.id, nodeId: configOf(s).nodeId, sequence: (last?.sequence ?? 0) + 1, kind, payloadJson: JSON.stringify(payload), ...ref, createdAt: now() } });
}

function activeMillis(events: LearningGuidedEvent[]) {
  let active: number | null = null, total = 0;
  for (const event of events) {
    const at = Date.parse(event.createdAt);
    if ((event.kind === 'started' || event.kind === 'resumed') && active === null)
      active = at;
    if ((event.kind === 'paused' || event.kind === 'finished') && active !== null) {
      total += Math.max(0, at - active);
      active = null;
    }
  }
  return total + (active === null ? 0 : Math.max(0, Date.now() - active));
}

export async function assertGuidedBudget(tx: Db, session: LearningPracticeSession) {
  if (session.mode !== 'guided')
    return;
  const clock = await tx.learningGuidedEvent.findMany({ where: { sessionId: session.id, kind: { in: ['started', 'paused', 'resumed', 'finished'] } }, orderBy: { sequence: 'asc' } });
  if (activeMillis(clock) >= configOf(session).budgetMinutes * 60000)
    fail('GUIDED_BUDGET_REACHED', '单元预算已到，请结束本轮');
}

async function mustUnit(tx: Db, sessionId: string, ownerId: string) {
  const s = await requireSession(tx, sessionId, ownerId);
  if (s.mode !== 'guided')
    fail('NOT_FOUND', '学习单元不存在', 404);
  return s;
}

export async function activeGuidedForNode(tx: Db, ownerId: string, mapId: string, nodeId?: string) {
  const session = await tx.learningPracticeSession.findFirst({ where: { ownerId, mapId, mode: 'guided', state: { in: ['active', 'paused'] } }, orderBy: { updatedAt: 'desc' } });
  if (!session)
    return null;
  const target = configOf(session).nodeId;
  return !nodeId || nodeId === target ? { id: session.id, nodeId: target } : null;
}

export async function recordGuidedChatLesson(tx: Db, ownerId: string, sessionId: string, nodeId: string, sourceMessageId: string, uncertain = false) {
  const s = await mustUnit(tx, sessionId, ownerId);
  if (s.state === 'finished' || nodeId !== configOf(s).nodeId)
    return;
  const kind = uncertain ? 'chat_exposure_uncertain' : 'lesson';
  const previous = await tx.learningGuidedEvent.findFirst({ where: { sessionId, kind, payloadJson: JSON.stringify({ sourceMessageId }) } });
  if (!previous)
    await addEvent(tx, s, kind, { sourceMessageId });
}

export async function readGuidedUnit(id: string, actor: Actor = ownerActor) {
  const ownerId = owner(actor);
  return prisma.$transaction(async (tx) => unitView(tx, await mustUnit(tx, id, ownerId)));
}

export async function latestGuidedUnit(mapId: string, actor: Actor = ownerActor) {
  const ownerId = owner(actor);
  return prisma.$transaction(async (tx) => {
    const where = { mapId, ownerId, mode: 'guided' };
    const s = await tx.learningPracticeSession.findFirst({ where: { ...where, state: { in: ['active', 'paused'] } }, orderBy: { updatedAt: 'desc' } })
      ?? await tx.learningPracticeSession.findFirst({ where, orderBy: { updatedAt: 'desc' } });
    return { unit: s ? await unitView(tx, s) : null };
  });
}

async function unitView(tx: Db, s: LearningPracticeSession): Promise<GuidedUnitView> {
  const cfg = configOf(s);
  const [session, events] = await Promise.all([sessionView(tx, s), eventList(tx, s.id)]);
  const queued = events.filter(e => e.kind === 'queued').at(-1);
  const jobId = queued && dataOf(queued).jobId;
  const job = typeof jobId === 'string' ? await tx.learningJob.findUnique({ where: { id: jobId } }) : null;
  const item = session.items[s.currentPosition] ?? null;
  const lastIssued = events.filter(e => e.kind === 'issued').at(-1);
  const lessonEvent = events.filter(e => e.kind === 'lesson_ready' && typeof dataOf(e).lesson === 'string').at(-1);
  const afterLesson = lessonEvent && (!lastIssued || lessonEvent.sequence > lastIssued.sequence);
  const a = item?.attempts.find(a => a.id === item.draft.activeAttemptId);
  const excluded = events.filter(e => e.kind === 'excluded' && e.itemId === item?.id && (!e.attemptId || e.attemptId === a?.id) && (!dataOf(e).gradeId || dataOf(e).gradeId === a?.grade?.id)).at(-1);
  const diagnosis = events.filter(e => e.kind === 'diagnosis' && e.attemptId === a?.id && dataOf(e).gradeId === a?.grade?.id).at(-1);
  let phase: GuidedPhase;
  if (s.state === 'finished' || s.state === 'paused')
    phase = s.state;
  else if (job?.state === 'failed')
    phase = 'generation_failed';
  else if (job && ['running', 'queued'].includes(job.state))
    phase = 'generating';
  else if (afterLesson)
    phase = 'lesson';
  else if (item && !item.draft.submitted)
    phase = 'question';
  else if (a && ['queued', 'running'].includes(a.gradingState))
    phase = 'grading';
  else if (a)
    phase = 'feedback';
  else
    phase = 'generating';
  const graded = a && a.grade?.version === a.gradingVersion && !['queued', 'running', 'failed'].includes(a.gradingState) && a.grade;
  let feedback: GuidedFeedback | null = null;
  if (graded && item) {
    const v = await tx.learningQuestionVersion.findUniqueOrThrow({ where: { id: item.question.versionId } });
    const q = json<FrozenQuestion>(v.contentJson);
    const reason = excluded && dataOf(excluded).reason;
    feedback = {
      ...(reason === 'untaught' || reason === 'ambiguous' ? { exclusion: reason } : {}),
      result: excluded ? 'unresolved' : graded.result, answer: q.answer, explanation: graded.explanation,
      diagnosis: String(excluded ? dataOf(excluded).detail ?? '' : diagnosis ? dataOf(diagnosis).detail ?? '' : graded.mistakes.join('；'))
    };
  }
  const remainingBudgetMs = Math.max(0, cfg.budgetMinutes * 60000 - activeMillis(events));
  return {
    ...cfg, session, phase, item, lessonEventId: phase === 'lesson' && lessonEvent ? lessonEvent.id : null, lesson: phase === 'lesson' && lessonEvent ? String(dataOf(lessonEvent).lesson) : null,
    feedback: phase === 'feedback' || phase === 'finished' ? feedback : null, jobError: job?.state === 'failed' ? job.error : a?.error ?? null,
    rounds: events.filter(e => e.kind === 'correction').length, remainingBudgetMs, budgetReached: remainingBudgetMs === 0
  };
}

async function sourceQuestion(tx: Db, s: LearningPracticeSession) {
  const cfg = configOf(s);
  const [row] = await tx.$queryRaw<Array<{
    versionId: string;
    contentJson: string;
  }>>(Prisma.sql`
    SELECT v.id AS versionId,v.contentJson FROM learning_attempts a JOIN learning_question_versions v ON v.id=a.questionVersionId
    JOIN learning_questions q ON q.id=v.questionId AND q.archived=0
    JOIN learning_practice_items i ON i.id=a.itemId JOIN learning_practice_sessions s ON s.id=i.sessionId
    JOIN learning_grades g ON g.id=a.currentGradeId WHERE a.ownerId=${s.ownerId} AND v.nodeId=${cfg.nodeId}
    AND a.gradingState='succeeded' AND g.state='succeeded'
    AND NOT EXISTS (SELECT 1 FROM learning_guided_events ex WHERE ex.kind='excluded' AND ex.itemId=i.id AND (ex.attemptId IS NULL OR ex.attemptId=a.id)
      AND (json_extract(ex.payloadJson,'$.gradeId') IS NULL OR json_extract(ex.payloadJson,'$.gradeId')=a.currentGradeId))
    ORDER BY (s.id=${s.id}) DESC, (s.mode='guided') DESC,a.submittedAt DESC,a.id DESC LIMIT 1`);
  return row ? { versionId: row.versionId, question: json<FrozenQuestion>(row.contentJson) } : null;
}

async function schedule(tx: Db, s: LearningPracticeSession, kind: 'guided_lesson' | 'guided_question', purpose: Purpose, round: number, view?: GuidedUnitView, jobId = id()) {
  const cfg = configOf(s), node = await requireNode(tx, cfg.nodeId, s.mapId);
  const events = await eventList(tx, s.id);
  const lessons = events.filter(e => e.kind === 'lesson').map(e => dataOf(e).lesson).filter((v): v is string => typeof v === 'string').slice(-3);
  const recent = view?.item?.attempts.find(a => a.id === view.item?.draft.activeAttemptId);
  const source = purpose !== 'training' ? await sourceQuestion(tx, s) : null;
  const grade = recent?.grade;
  const previousAnswer = recent && grade ? {
    answer: recent.answer, result: view?.feedback?.result ?? grade.result,
    diagnosis: view?.feedback?.diagnosis || grade.mistakes.join('；') || grade.explanation,
  } : null;
  const input: GuidedJobInput = {
    unit: cfg, node: { id: node.id, title: node.title, revision: node.revision, detail: node.detail.slice(0, 10000) },
    round, purpose, position: events.filter(e => e.kind === 'issued').length,
    lessons, sourceQuestion: source, previousAnswer
  };
  if (kind === 'guided_lesson') {
    const figure = await tx.learningFigure.findUnique({ where: { mapId: s.mapId }, select: { revision: true, svg: true } });
    if (figure)
      input.teachingFigure = figure;
  }
  const stamp = now();
  const job = await tx.learningJob.create({ data: { id: jobId, kind, mapId: s.mapId, ownerId: s.ownerId, sessionId: s.id, inputJson: JSON.stringify(input), createdAt: stamp, updatedAt: stamp } });
  await addEvent(tx, s, 'queued', { jobId: job.id, kind, position: input.position, purpose: input.purpose });
}

async function bump(tx: Db, s: LearningPracticeSession, patch: Prisma.LearningPracticeSessionUpdateInput = {}) {
  return tx.learningPracticeSession.update({ where: { id: s.id, revision: s.revision }, data: { ...patch, revision: { increment: 1 }, updatedAt: now() } });
}

export async function startGuidedUnit(value: unknown, actor: Actor = ownerActor) {
  const input = startSchema.parse(value);
  return mutation(actor, input.requestId, 'guided.start', input, async (tx) => {
    const map = await requireMap(tx, input.mapId), node = await requireNode(tx, input.nodeId, input.mapId);
    const open = await tx.learningPracticeSession.findFirst({ where: { ownerId: actor.id, mapId: map.id, mode: 'guided', state: { in: ['active', 'paused'] } } });
    if (open)
      return { unit: await unitView(tx, open) };
    const [history] = await tx.$queryRaw<Array<{
      known: number;
    }>>(Prisma.sql`
      SELECT EXISTS (SELECT 1 FROM learning_attempts a JOIN learning_question_versions v ON v.id=a.questionVersionId
        JOIN learning_questions q ON q.id=v.questionId AND q.archived=0 JOIN learning_grades g ON g.id=a.currentGradeId AND g.state='succeeded'
        WHERE a.ownerId=${actor.id} AND v.nodeId=${node.id} AND a.gradingState='succeeded'
          AND NOT EXISTS (SELECT 1 FROM learning_guided_events ex WHERE ex.kind='excluded' AND ex.itemId=a.itemId
            AND (ex.attemptId IS NULL OR ex.attemptId=a.id) AND (json_extract(ex.payloadJson,'$.gradeId') IS NULL OR json_extract(ex.payloadJson,'$.gradeId')=a.currentGradeId)))
        OR EXISTS (SELECT 1 FROM learning_guided_events e JOIN learning_practice_sessions s ON s.id=e.sessionId
          WHERE s.ownerId=${actor.id} AND e.nodeId=${node.id} AND e.kind='lesson') AS known`);
    const known = node.status !== 'todo' || !!history.known;
    const intent = !known ? 'new' : input.intent === 'new' ? 'practice' : input.intent;
    const guided: GuidedConfig = { nodeId: node.id, nodeTitle: node.title, goal: input.goal, goalScope:input.goalScope, endCondition: input.endCondition, budgetMinutes: input.budgetMinutes, timeZone: input.timeZone, intent, format: input.format, language: currentLocale() };
    const stamp = now(), sessionId = id(), initialJobId = id();
    const s = await tx.learningPracticeSession.create({
      data: {
        id: sessionId, generationJobId: initialJobId, mode: 'guided', mapId: map.id, mapTitle: map.title, ownerId: actor.id,
        configJson: JSON.stringify({ mapId: map.id, nodeIds: [node.id], goal: input.goal, guided }), createdAt: stamp, updatedAt: stamp
      }
    });
    await addEvent(tx, s, 'started');
    await schedule(tx, s, intent === 'new' ? 'guided_lesson' : 'guided_question', intent === 'review' ? 'retest' : 'training', 0, undefined, initialJobId);
    return { unit: await unitView(tx, s) };
  });
}

function completedIndependently(view: GuidedUnitView) {
  const attempt = view.item?.attempts.find(a => a.id === view.item?.draft.activeAttemptId);
  return view.feedback?.result === 'correct' && attempt && !attempt.assisted && !attempt.solutionViewed && !attempt.assistanceUncertain;
}

async function finish(tx: Db, s: LearningPracticeSession, reason: string) {
  await addEvent(tx, s, 'finished', { reason });
  await tx.learningJob.updateMany({ where: { sessionId: s.id, kind: { in: ['guided_lesson', 'guided_question'] }, state: { in: ['queued', 'running', 'failed'] } }, data: { state: 'cancelled', updatedAt: now() } });
  return bump(tx, s, { state: 'finished', finishedAt: now() });
}

async function exclude(tx: Db, s: LearningPracticeSession, itemId: string, attemptId: string, questionId: string, reason: string, detail: string) {
  const event = await addEvent(tx, s, 'excluded', { reason, detail }, { itemId, attemptId });
  await refreshGuidedEvidenceForQuestion(tx, s.ownerId, questionId, 'excluded:' + event.id);
}

async function acknowledgeLesson(tx: Db, s: LearningPracticeSession, view: GuidedUnitView, lessonEventId: string) {
  if (view.phase !== 'lesson' || view.lessonEventId !== lessonEventId || !view.lesson)
    return fail('VERSION_CONFLICT', '讲解内容已经变化，请重新查看');
  const [prior] = await tx.$queryRaw<Array<{
    id: string;
  }>>(Prisma.sql`
    SELECT id FROM learning_guided_events WHERE sessionId=${s.id} AND kind='lesson'
    AND json_extract(payloadJson,'$.lessonEventId')=${lessonEventId} LIMIT 1`);
  if (!prior)
    await addEvent(tx, s, 'lesson', { lessonEventId, lesson: view.lesson, reason: 'lesson_viewed' });
}

async function advanceUnit(tx: Db, s: LearningPracticeSession, view: GuidedUnitView) {
  if (view.budgetReached)
    return finish(tx, s, 'budget');
  if (view.phase === 'lesson') {
    await acknowledgeLesson(tx, s, view, view.lessonEventId!);
    await schedule(tx, s, 'guided_question', view.rounds ? 'correction' : 'training', view.rounds, view);
    return bump(tx, s);
  }
  if (view.phase !== 'feedback')
    return fail('INVALID_GUIDED_STEP', '当前阶段不能执行此操作');
  const feedback = view.feedback;
  if (!feedback)
    return fail('GRADE_UNAVAILABLE', '当前判题没有有效结果，可复核或结束单元');
  if (feedback.result === 'correct')
    return finish(tx, s, completedIndependently(view) ? 'goal' : 'assisted_practice');
  if (feedback.result === 'unresolved' && feedback.exclusion !== 'untaught')
    return finish(tx, s, 'needs_review');
  if (view.rounds >= 2)
    return finish(tx, s, 'correction_limit');
  const round = view.rounds + 1;
  await addEvent(tx, s, 'correction', { round, detail: feedback.diagnosis });
  await schedule(tx, s, 'guided_lesson', 'correction', round, view);
  return bump(tx, s);
}

export async function stepGuidedUnit(sessionId: string, value: unknown, actor: Actor = ownerActor) {
  const input = stepSchema.parse(value);
  return mutation(actor, input.requestId, 'guided.step', { sessionId, ...input }, async (tx) => {
    const s = await mustUnit(tx, sessionId, actor.id);
    if (s.revision !== input.expectedRevision)
      fail('VERSION_CONFLICT', '单元已经更新，请读取最新进度');
    if (s.state === 'finished')
      fail('SESSION_FINISHED', '学习单元已结束');
    const view = await unitView(tx, s);
    const cfg = configOf(s);
    const { action } = input;
    if (input.lessonEventId)
      await acknowledgeLesson(tx, s, view, input.lessonEventId);
    if (action === 'view_lesson') {
      if (!input.lessonEventId)
        return fail('LESSON_REQUIRED', '需要当前讲解标识', 400);
      return { unit: view }; // Recording a visible lesson does not change the learner's position.
    }
    let updated: LearningPracticeSession;
    if (action === 'finish')
      updated = await finish(tx, s, completedIndependently(view) ? 'goal' : view.budgetReached ? 'budget' : 'user');
    else if (action === 'pause' && s.state === 'active') {
      await addEvent(tx, s, 'paused');
      updated = await bump(tx, s, { state: 'paused' });
    }
    else if (action === 'resume' && s.state === 'paused') {
      await requireNode(tx, cfg.nodeId, s.mapId);
      await addEvent(tx, s, 'resumed');
      updated = await bump(tx, s, { state: 'active' });
    }
    else {
      if (s.state !== 'active')
        fail('UNIT_PAUSED', '请先继续学习单元');
      await requireNode(tx, cfg.nodeId, s.mapId);
      if ((action === 'report_ambiguity' || action === 'report_gap') && view.phase === 'feedback' && view.item?.draft.submitted) {
        const detail = action === 'report_gap' ? '学习者标记了教学缺口，可先补讲再训练。' : '学习者对题意有异议，本题留待复核。';
        await exclude(tx, s, view.item.id, view.item.draft.activeAttemptId, view.item.question.id, action === 'report_gap' ? 'untaught' : 'ambiguous', detail);
        updated = await bump(tx, s);
      }
      else if (action === 'retry_generation' && view.phase === 'generation_failed' && view.budgetReached) {
        updated = await finish(tx, s, 'budget');
      }
      else if (action === 'retry_generation' && view.phase === 'generation_failed') {
        const queued = await tx.learningGuidedEvent.findFirstOrThrow({ where: { sessionId, kind: 'queued' }, orderBy: { sequence: 'desc' } });
        const job = await tx.learningJob.findFirstOrThrow({ where: { id: String(dataOf(queued).jobId), sessionId, state: 'failed' } });
        await tx.learningJob.update({ where: { id: job.id }, data: { state: 'queued', retries: 0, error: null, leaseToken: null, leaseExpiresAt: null, updatedAt: now() } });
        updated = await bump(tx, s);
      }
      else if (action === 'continue') {
        updated = await advanceUnit(tx, s, view);
      }
      else
        return fail('INVALID_GUIDED_STEP', '当前阶段不能执行此操作');
    }
    return { unit: await unitView(tx, updated!) };
  });
}

export function parseGuidedGeneration(claim: LearningJob, value: unknown) {
  if (claim.kind === 'guided_lesson')
    return { kind: 'lesson' as const, lesson: lessonOutput.parse(value).lesson };
  const input = json<GuidedJobInput>(claim.inputJson);
  const data = guidedQuestionOutput.parse(value);
  const q: FrozenQuestion = data.question;
  const expected = ['rebuild', 'coach'].includes(input.unit.format) ? 'short' : input.unit.format;
  if (q.nodeId !== input.node.id || q.type !== expected)
    throw new Error('单元范围或题型不一致');
  if (q.source.kind === 'note' && !input.node.detail.trim())
    throw new Error('该节点没有可作为来源的笔记正文');
  q.source = q.source.kind === 'note' ? { kind: 'note', label: input.node.title, nodeRevision: input.node.revision } : { kind: 'model_example', label: q.source.label };
  let variation: string | null = null;
  if (input.sourceQuestion) {
    if (q.variantOfQuestionVersionId !== input.sourceQuestion.versionId || !data.variation)
      throw new Error('缺少可追溯的变式依据');
    const normalize = (text: string) => text.toLocaleLowerCase().replace(/[\s\p{P}\p{N}]/gu, '');
    if (normalize(q.prompt) === normalize(input.sourceQuestion.question.prompt) || normalize(data.variation.reasoning) === normalize(data.variation.condition))
      throw new Error('变式内容必须改变条件和判断依据');
    variation = data.variation.condition + '；' + data.variation.reasoning;
  }
  else if (q.variantOfQuestionVersionId || data.variation)
    throw new Error('变式来源不在单元范围');
  if (data.visual)
    q.figure = { svg: sanitizeSvg(data.visual.svg), conditions: data.visual.conditions };
  return { kind: 'question' as const, question: q, variation };
}

/** An adopted version may train the same objective. Cross-day and correction requests always require a fresh variant. */
export async function tryExistingGuidedQuestion(tx: Db, claim: LearningJob) {
  const input=json<GuidedJobInput>(claim.inputJson);
  if (input.purpose!=='training' || claim.kind!=='guided_question') return false;
  const {unit}=input;
  const node=await requireNode(tx,unit.nodeId,claim.mapId);
  const type=unit.format==='coach' || unit.format==='rebuild'?'short':unit.format;
  const [candidate]=await tx.$queryRaw<Array<{versionId:string;contentJson:string}>>(Prisma.sql`
    SELECT v.id AS versionId,v.contentJson FROM learning_questions q JOIN learning_question_versions v ON v.id=q.currentVersionId AND v.questionId=q.id
    WHERE q.mapId=${claim.mapId} AND q.nodeId=${node.id} AND v.nodeId=q.nodeId AND q.archived=0
      AND json_extract(v.contentJson,'$.type')=${type}
      AND (json_extract(v.contentJson,'$.source.kind')='model_example'
        OR (json_extract(v.contentJson,'$.source.kind')='note' AND json_extract(v.contentJson,'$.source.nodeRevision')=${node.revision}))
      AND EXISTS (SELECT 1 FROM learning_practice_items i JOIN learning_practice_sessions s ON s.id=i.sessionId
        WHERE i.questionVersionId=v.id AND s.mapId=q.mapId AND s.ownerId=${claim.ownerId} AND s.id<>${claim.sessionId}
        AND (s.mode='guided' AND json_extract(s.configJson,'$.guided.format')=${unit.format}
          OR s.mode<>'guided' AND ${unit.format} NOT IN ('coach','rebuild')
          AND EXISTS (SELECT 1 FROM learning_jobs j WHERE j.id=s.generationJobId AND j.adoptedSessionId=s.id AND j.state='succeeded'))
        AND (${unit.goalScope==='node'?1:0}=1 OR lower(trim(json_extract(v.contentJson,'$.objective')))=lower(trim(${unit.goal}))
          OR lower(trim(json_extract(s.configJson,'$.goal')))=lower(trim(${unit.goal}))))
      AND NOT EXISTS (SELECT 1 FROM learning_attempts a WHERE a.ownerId=${claim.ownerId} AND a.questionVersionId=v.id
        AND (a.gradingState='needs_review' OR a.gradingVersion>1 AND a.gradingState<>'succeeded'))
      AND NOT EXISTS (SELECT 1 FROM learning_guided_events e JOIN learning_practice_items i ON i.id=e.itemId
        LEFT JOIN learning_attempts a ON a.id=e.attemptId WHERE i.questionVersionId=v.id AND e.kind='excluded'
          AND (json_extract(e.payloadJson,'$.gradeId') IS NULL OR json_extract(e.payloadJson,'$.gradeId')=a.currentGradeId))
    ORDER BY EXISTS (SELECT 1 FROM learning_attempts a WHERE a.questionVersionId=v.id AND a.ownerId=${claim.ownerId}),v.createdAt DESC,v.id DESC LIMIT 1`);
  if(!candidate) return false;
  const question=json<FrozenQuestion>(candidate.contentJson);
  await publishGuidedGeneration(tx,claim,{kind:'question',question,variation:null},null,candidate.versionId);
  return true;
}

export type VariationReview = { promptVersion:'guided-variation-review-v1'; substantive:true; model:string|null };

export async function publishGuidedGeneration(tx: Db, claim: LearningJob, output: ReturnType<typeof parseGuidedGeneration>, model: string | null, existingVersionId?:string, variationReview?:VariationReview) {
  const s = await mustUnit(tx, claim.sessionId!, claim.ownerId), input = json<GuidedJobInput>(claim.inputJson);
  if (s.state === 'finished') {
    await tx.learningJob.update({ where: { id: claim.id }, data: { state: 'cancelled', updatedAt: now(), leaseToken: null, leaseExpiresAt: null } });
    return;
  }
  if (s.state === 'active' && activeMillis(await eventList(tx, s.id)) >= configOf(s).budgetMinutes * 60000) {
    await finish(tx, s, 'budget');
    return;
  }
  // Source archiving while generation is running must never publish a writable question.
  await requireNode(tx, input.node.id, s.mapId);
  const stamp = now();
  if (output.kind === 'lesson') {
    await addEvent(tx, s, 'lesson_ready', { lesson: output.lesson, kind: input.purpose, jobId: claim.id, nodeRevision: input.node.revision });
    await bump(tx, s);
  }
  else {
    const q = output.question;
    if (input.sourceQuestion) {
      const v = await tx.learningQuestionVersion.findUniqueOrThrow({ where: { id: input.sourceQuestion.versionId } });
      const original = await tx.learningQuestion.findUniqueOrThrow({ where: { id: v.questionId } });
      if (original.nodeId !== configOf(s).nodeId || original.archived || commandDigest(json(v.contentJson)) !== commandDigest(input.sourceQuestion.question))
        throw new Error('原题已经停用');
    }
    const item=await placePracticeQuestion(tx,s,q,{existingVersionId,nodeTitle:input.node.title,model,promptVersion:'guided-question-v1',
      position:input.position,selectionReason:existingVersionId?'guided_reused_training':'guided_'+input.purpose,stamp});
    await addEvent(tx,s,'issued',{purpose:input.purpose,round:input.round,origin:existingVersionId?'existing':'generated',
      sourceVersionId:input.sourceQuestion?.versionId??null,variation:output.variation,...(variationReview?{variationReview}:{}),learningDay:guidedDay(stamp,input.unit.timeZone)},
      {itemId:item.id,questionVersionId:item.questionVersionId});
    await bump(tx, s, { currentPosition: input.position });
  }
  await tx.learningJob.update({ where: { id: claim.id }, data: { state: 'succeeded', model, outputJson: JSON.stringify({ sessionId: s.id, kind: output.kind }), leaseToken: null, leaseExpiresAt: null, updatedAt: stamp } });
}

export async function guidedGradeContext(tx: Db, s: LearningPracticeSession) {
  if (s.mode !== 'guided')
    return undefined;
  const events = await eventList(tx, s.id), node = await requireNode(tx, configOf(s).nodeId, s.mapId);
  return {
    intent: configOf(s).intent, format: configOf(s).format, language: configOf(s).language, node: node.title,
    lessons: events.filter(e => e.kind === 'lesson').map(e => dataOf(e).lesson).filter(v => typeof v === 'string').slice(-3)
  };
}

export async function recordGuidedGrade(tx: Db, sessionId: string, ownerId: string, attemptId: string, gradeId: string, diagnosis: GuidedDiagnosis | undefined) {
  if (!diagnosis)
    return;
  const s = await mustUnit(tx, sessionId, ownerId);
  const a = await tx.learningAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  await addEvent(tx, s, 'diagnosis', { ...diagnosis, gradeId }, { itemId: a.itemId, attemptId, questionVersionId: a.questionVersionId });
  if (diagnosis.kind !== 'misconception') {
    const q = await tx.learningQuestionVersion.findUniqueOrThrow({ where: { id: a.questionVersionId } });
    // This grade-specific exclusion can be superseded by a later effective regrade.
    await addEvent(tx, s, 'excluded', { reason: diagnosis.kind, detail: diagnosis.detail, gradeId }, { itemId: a.itemId, attemptId });
    await refreshGuidedEvidenceForQuestion(tx, s.ownerId, q.questionId, 'diagnosis:' + gradeId);
  }
}
