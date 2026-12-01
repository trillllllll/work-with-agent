import type { AgentRun } from '@prisma/client';
import type { Db } from '../application/workspace-store.js';
import type { StoredChatContext } from '../domain/chat-context.js';
import { recordLearningResume, recordPracticeAssistance } from '../application/learning-practice/service.js';
import { activeGuidedForNode, recordGuidedChatLesson } from '../application/learning-practice/guided.js';
import { ownerActor } from '../application/security.js';

/** Called in the same transaction as the visible chat event. The model cannot
 * create these records through a tool or claim that help was already delivered. */
export async function recordStudyProgress(tx: Db, run: Pick<AgentRun, 'contextJson' | 'sourceUserMessageId' | 'conversationId' | 'createdAt'>, type: string, data: unknown) {
  if (!['user_context', 'message_delta', 'block_delta', 'block_source_delta', 'block_chart_preview', 'block_preview_seen', 'block_commit', 'run_state'].includes(type)) return;
  const context = JSON.parse(run.contextJson) as StoredChatContext;
  if (context.identityId !== 'study' || context.schemaVersion !== 3) return;
  const event = data as { previewAvailable?: boolean; delta?: string; compatibilityProjection?: boolean; state?: string; studySupport?: string; block?: { status?: string; type?: string; markdown?: string; studySupport?: string } };
  const requested = type === 'user_context';
  const delivered = (type === 'message_delta' || type === 'block_delta') && Boolean(event.delta?.trim()) && !event.compatibilityProjection
    || type === 'block_delta' && event.previewAvailable === true
    || type === 'block_source_delta' && event.previewAvailable === true
    || type === 'block_preview_seen'
    || type === 'block_chart_preview'
    || type === 'block_commit' && event.block?.status === 'ready' && event.block.type !== 'pending'
      && (event.block.type !== 'text' || Boolean(event.block.markdown?.trim()));
  const failed = type === 'run_state' && ['failed', 'cancelled', 'paused', 'completed'].includes(event.state ?? '');
  if (!requested && !delivered && !failed) return;
  if (delivered) {
    const refs = context.attachments.filter(ref => ref.learningMapId);
    const bound = refs.length ? null : await tx.conversation.findUnique({where:{id:run.conversationId},select:{learningMapId:true}});
    const topics = new Set(refs.map(ref=>ref.learningMapId!).concat(bound?.learningMapId ? [bound.learningMapId] : []));
    for (const mapId of topics) {
      const active = await activeGuidedForNode(tx,ownerActor.id,mapId);
      if (!active) continue;
      const started = await tx.learningPracticeSession.findUnique({where:{id:active.id},select:{createdAt:true}});
      if (!started) continue;
      const relevant = refs.filter(ref=>ref.learningMapId===mapId && (!ref.learningNodeId || ref.learningNodeId===active.nodeId));
      if (refs.length && !relevant.length) continue;
      const namedLesson = relevant.some(ref=>ref.learningNodeId===active.nodeId && ['explain','example','hint','solution'].includes(ref.learningIntent??''));
      await recordGuidedChatLesson(tx,ownerActor.id,active.id,active.nodeId,run.sourceUserMessageId,!namedLesson || started.createdAt > run.createdAt);
    }
  }
  if (!context.attachments.length) return;
  if (requested) {
    // Only explicit sent references advance the knowledge checkpoint; browsing
    // never calls this path. Practice resume remains a separate server record.
    const nodeId = [...context.attachments].reverse().find(item => item.learningNodeId)?.learningNodeId;
    const node = nodeId ? await tx.learningNode.findUnique({ where: { id: nodeId } }) : null;
    if (node?.kind === 'item') await recordLearningResume({ nodeId: node.id, reason: 'message_sent' }, ownerActor, tx);
  }
  const seen = new Set<string>();
  for (const item of context.attachments) {
    if (!item.learningSessionId || !item.learningItemId || !item.learningAttemptId) continue;
    const key = `${item.learningItemId}:${item.learningAttemptId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (failed && await tx.learningPracticeEvent.count({ where: {
      itemId: item.learningItemId, activeAttemptId: item.learningAttemptId, sourceMessageId: run.sourceUserMessageId,
      type: { in: ['assistance_delivered', 'assistance_solution'] },
    } })) continue;
    await recordPracticeAssistance({
      sessionId: item.learningSessionId, sessionItemId: item.learningItemId, activeAttemptId: item.learningAttemptId,
      sourceMessageId: run.sourceUserMessageId, stage: requested ? 'requested' : delivered ? 'delivered' : 'failed',
      solutionExposed: delivered && (event.studySupport === 'solution' || event.block?.studySupport === 'solution'
        || context.attachments.some(ref => ref.learningItemId === item.learningItemId && ref.learningAttemptId === item.learningAttemptId && ref.learningIntent === 'solution')),
    }, ownerActor, tx);
  }
}
