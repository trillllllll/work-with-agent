import { DOMParser } from '@xmldom/xmldom';
import { Prisma } from '@prisma/client';
import { prisma } from '../../infrastructure/prisma.js';
import { ownerActor } from '../security.js';
import { requireMap } from './store.js';
import { guidedReviews } from './guided-evidence.js';
import { learningBriefing } from '../learning-briefing.js';
import type { GuidedGoal, GuidedPlan } from '../../domain/guided-plan.js';
type Node = {
  id: string;
  title: string;
  status: string;
};
type Schedule = {
  nodeId: string;
  dueDay: string | null;
  lastVerifiedDay: string | null;
  paused: boolean;
};
type AttemptFact = {
  nodeId: string;
  submittedAt: string;
};
type Edge = {
  before: string;
  after: string;
};
/** Only explicit, directional prerequisite labels identify a teaching dependency. */
export function declaredPrerequisites(svg: string): Edge[] {
  if (!svg)
    return [];
  const elements = new DOMParser().parseFromString(svg, 'image/svg+xml').getElementsByTagName('*');
  const edges: Edge[] = [];
  for (let i = 0; i < elements.length; i++) {
    const element = elements.item(i)!;
    const from = element.getAttribute('data-edge-from'), to = element.getAttribute('data-edge-to');
    if (!from || !to || from === to)
      continue;
    const label = element.getAttribute('data-edge-label')?.trim().toLowerCase();
    if (['先修于', '前置于', 'prerequisite for'].includes(label ?? ''))
      edges.push({ before: from, after: to });
    if (['前置依赖', '需要先学', 'requires prerequisite'].includes(label ?? ''))
      edges.push({ before: to, after: from });
  }
  return edges;
}
export function chooseGuidedGoal(nodes: Node[], schedules: Schedule[], facts: AttemptFact[], edges: Edge[], today: string, preferNew: boolean, reviewedToday = false): GuidedGoal | null {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const byNode = new Map(schedules.map(s => [s.nodeId, s]));
  const lastAttempt = new Map(facts.map(f => [f.nodeId, f.submittedAt]));
  const seen = (n: Node) => n.status !== 'todo' || lastAttempt.has(n.id);
  const goal = (n: Node, reason: GuidedGoal['reason'], blocksTitle?: string): GuidedGoal => ({
    nodeId: n.id, title: n.title, reason, intent: seen(n) ? (reason === 'training' ? 'practice' : 'review') : 'new', blocksTitle,
  });
  const fresh = nodes.find(n => !seen(n) && !byNode.get(n.id)?.paused);
  if (preferNew && fresh)
    return goal(fresh, 'new');
  for (const edge of edges) {
    const before = byId.get(edge.before), after = byId.get(edge.after);
    if (before && after && after.status !== 'done' && before.status !== 'done' && !byNode.get(before.id)?.paused && !byNode.get(before.id)?.lastVerifiedDay)
      return goal(before, 'prerequisite', after.title);
  }
  if (reviewedToday && fresh)
    return goal(fresh, 'new');
  const due = schedules.filter(s => !s.paused && s.dueDay && s.dueDay <= today && byId.has(s.nodeId))
    .sort((a, b) => a.dueDay!.localeCompare(b.dueDay!))[0];
  if (due)
    return goal(byId.get(due.nodeId)!, 'due');
  const cutoff = new Date(Date.parse(today + 'T12:00:00Z') - 30 * 86400000).toISOString().slice(0, 10);
  const unverified = nodes.filter(n => seen(n) && !byNode.get(n.id)?.paused && !byNode.get(n.id)?.dueDay
    && (byNode.get(n.id)?.lastVerifiedDay ?? lastAttempt.get(n.id)?.slice(0, 10) ?? '') <= cutoff)
    .sort((a, b) => (byNode.get(a.id)?.lastVerifiedDay ?? lastAttempt.get(a.id) ?? '').localeCompare(byNode.get(b.id)?.lastVerifiedDay ?? lastAttempt.get(b.id) ?? ''))[0];
  if (unverified)
    return goal(unverified, 'unverified');
  if (fresh)
    return goal(fresh, 'new');
  const practice = nodes.find(n => !byNode.get(n.id)?.paused && ['learning', 'review'].includes(n.status)) ?? nodes.find(n => !byNode.get(n.id)?.paused);
  return practice ? goal(practice, 'training') : null;
}
export async function guidedPlan(mapId: string, preferNew = false, timeZone = 'UTC'): Promise<GuidedPlan> {
  await requireMap(prisma, mapId);
  // Use the requested local calendar date for the suggestion only. Eligibility is evaluated at submission.
  let today: string;
  try {
    today = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }
  catch {
    timeZone = 'UTC';
    today = new Date().toISOString().slice(0, 10);
  }
  const [nodes, figure, schedules, facts, approvals, briefing, counts, recentReviews, weak] = await Promise.all([
    prisma.learningNode.findMany({ where: { mapId, kind: 'item', deletedAt: null }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, title: true, status: true } }),
    prisma.learningFigure.findUnique({ where: { mapId }, select: { svg: true } }),
    guidedReviews({ mapId }, ownerActor),
    prisma.$queryRaw<AttemptFact[]>(Prisma.sql `SELECT nodeId, MAX(observed) AS submittedAt FROM (
    SELECT v.nodeId, a.submittedAt AS observed FROM learning_attempts a
    JOIN learning_question_versions v ON v.id=a.questionVersionId JOIN learning_questions q ON q.id=v.questionId
    JOIN learning_grades g ON g.id=a.currentGradeId AND g.state='succeeded'
    WHERE a.gradingState='succeeded' AND q.archived=0 AND q.mapId=${mapId} AND a.ownerId=${ownerActor.id}
    AND NOT EXISTS (SELECT 1 FROM learning_guided_events e WHERE e.kind='excluded' AND e.itemId=a.itemId
      AND (e.attemptId IS NULL OR e.attemptId=a.id) AND (json_extract(e.payloadJson,'$.gradeId') IS NULL OR json_extract(e.payloadJson,'$.gradeId')=g.id))
    UNION ALL SELECT e.nodeId,e.createdAt FROM learning_guided_events e JOIN learning_practice_sessions s ON s.id=e.sessionId
    WHERE s.ownerId=${ownerActor.id} AND s.mapId=${mapId} AND e.kind='lesson'
  ) GROUP BY nodeId`),
    prisma.approval.count({ where: { conversation: { learningMapId: mapId, identityId: 'study' }, status: 'pending', toolName: 'propose_changes' } }),
    learningBriefing(mapId),
    prisma.$queryRaw<Array<{
      state: string;
      n: number | bigint;
    }>>(Prisma.sql `SELECT a.gradingState AS state, COUNT(*) AS n FROM learning_attempts a JOIN learning_question_versions v ON v.id=a.questionVersionId JOIN learning_questions q ON q.id=v.questionId WHERE a.ownerId=${ownerActor.id} AND q.mapId=${mapId} AND q.archived=0 AND a.gradingState IN ('queued','running','failed','needs_review') GROUP BY a.gradingState`),
    prisma.$queryRaw<Array<{
      lastAnswer: string | null;
    }>>(Prisma.sql `SELECT MAX(a.submittedAt) AS lastAnswer FROM learning_attempts a
    JOIN learning_practice_items i ON i.id=a.itemId JOIN learning_practice_sessions s ON s.id=i.sessionId
    WHERE s.ownerId=${ownerActor.id} AND s.mapId=${mapId} AND s.mode='guided' AND s.state='finished'
    AND json_extract(s.configJson,'$.guided.intent')='review'`),
    prisma.$queryRaw<Array<{
      title: string;
    }>>(Prisma.sql `WITH ranked AS (
    SELECT n.title,g.result,ROW_NUMBER() OVER(PARTITION BY n.id ORDER BY a.submittedAt DESC,a.id DESC) AS pos,a.submittedAt
    FROM learning_attempts a JOIN learning_question_versions v ON v.id=a.questionVersionId
    JOIN learning_questions q ON q.id=v.questionId AND q.archived=0 JOIN learning_nodes n ON n.id=v.nodeId AND n.deleted_at IS NULL
    JOIN learning_grades g ON g.id=a.currentGradeId AND g.state='succeeded'
    WHERE q.mapId=${mapId} AND a.ownerId=${ownerActor.id} AND a.gradingState='succeeded' AND NOT EXISTS
    (SELECT 1 FROM learning_guided_events e WHERE e.kind='excluded' AND e.itemId=a.itemId AND (e.attemptId IS NULL OR e.attemptId=a.id)
      AND (json_extract(e.payloadJson,'$.gradeId') IS NULL OR json_extract(e.payloadJson,'$.gradeId')=g.id))
    ) SELECT title FROM ranked WHERE pos=1 AND result IN ('incorrect','partial') ORDER BY submittedAt DESC LIMIT 1`),
  ]);
  const latestReview = recentReviews[0]?.lastAnswer;
  const reviewedToday = Boolean(latestReview && new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(latestReview)) === today);
  return { guidedUnit: briefing.guidedUnit, dueCount: schedules.items.filter(s => !s.paused && s.dueDay && s.dueDay <= today).length,
    weakPoint: weak[0]?.title ?? null, goal: chooseGuidedGoal(nodes, schedules.items, facts, declaredPrerequisites(figure?.svg ?? ''), today, preferNew, reviewedToday),
    pendingApprovals: approvals, checkpoint: briefing.checkpoint, pendingGrading: counts.filter(c => c.state === 'queued' || c.state === 'running').reduce((sum, c) => sum + Number(c.n), 0),
    needsReview: counts.reduce((sum, c) => sum + (c.state === 'needs_review' || c.state === 'failed' ? Number(c.n) : 0), 0) };
}
