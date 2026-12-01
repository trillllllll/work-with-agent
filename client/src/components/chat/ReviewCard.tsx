import { Surface } from '@/components/ui/surface.js';
import { Button } from '@/components/ui/button.js';
import { Check, ClipboardList, Ellipsis } from 'lucide-react';
import { Badge } from '@/components/ui/badge.js';
import { ActionMenu, ActionMenuItem } from '@/components/ui/action-menu.js';
import { useDecisionLayout } from './decision-layout.js';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Approval } from '@/chat.js';
import { reviewCardState, reviewStatusCopy } from '@/chat.js';
import type { AppReviewEntity } from '../../../../server/src/domain/task-batch-types.js';
import { api } from '@/lib/api.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible.js';
import { SkillProposalDetails } from '@/components/skills/SkillProposalCard.js';
import { SKILL_SAVED_EVENT, type SkillSavedDetail } from '@/components/skills/SkillEditor.js';
import { isSkillOnlyReview, openSkillEditor, skillProposalEditorDetail } from '@/components/skills/skill-format.js';
import { LearningFigure } from '@/components/learning/LearningFigure.js';
import { ReviewDiff, ReviewDiffCounts } from './ReviewDiff.js';
import { toneOf } from './review-diff.js';
import type { LearningNode } from '@/components/learning/learning-model.js';

const CLIP = 240;

function clipText(value: string) {
  const chars = Array.from(value);
  if (chars.length <= CLIP) return { text: value, clipped: false };
  return { text: `${chars.slice(0, CLIP).join('')}…`, clipped: true };
}

export function FieldDiff({ label, before, after }: { label: string; before: string; after: string }) {
  const { t } = useTranslation('chat');
  const [full, setFull] = useState(false);
  const left = clipText(before);
  const right = clipText(after);
  const clipped = left.clipped || right.clipped;
  return (
    <div className="review-field">
      <span className="review-field-label">{label}</span>
      <div className="review-diff">
        <span>{full ? before : left.text}</span>
        <span aria-hidden="true">→</span>
        <span>{full ? after : right.text}</span>
      </div>
      {clipped && <Button variant="outline" size="bare" type="button" className="task-batch-secondary review-inline" onClick={() => setFull((value) => !value)}>{full ? t('review.collapseDiff') : t('review.expandDiff')}</Button>}
    </div>
  );
}

/** A proposed 学习主图 is previewed read-only; knowledge points in the same proposal take their proposed status. */
function FigurePreview({ entities }: { entities: AppReviewEntity[] }) {
  const { t } = useTranslation('learning');
  const figure = entities.find((entity) => entity.entityType === 'learning_figure');
  const svg = figure?.fields.find((field) => field.key === 'svg')?.after;
  if (typeof svg !== 'string' || !svg) return null;
  const nodes = entities.filter((entity) => entity.entityType === 'learning_node' && entity.operation !== 'delete').map((entity) => {
    const status = entity.fields.find((field) => field.key === 'status')?.after;
    return { id: entity.entityId, mapId: '', parentId: null, kind: 'item', title: entity.titleAfter ?? '', detail: '', status: typeof status === 'string' ? status : 'todo', mastery: 0, sortOrder: 0, revision: 1, children: [] } satisfies LearningNode;
  });
  return <div className="review-overview" data-testid="review-figure-preview"><LearningFigure svg={svg} nodes={nodes} fallbackStatus="todo" label={t('figure.preview')} /></div>;
}

export function isAppChangeApproval(approval?: Approval | null) {
  return Boolean(approval && (approval.resultState === 'app_changes' || approval.appReview));
}

export function ReviewCard({ approval, phase = '', unknown = false, unresolved = false, onApprove, onReject, onChanged, onRepreviewed }: {
  approval: Approval;
  phase?: '' | 'approve' | 'reject';
  unknown?: boolean;
  unresolved?: boolean;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
  onChanged?: () => void;
  onRepreviewed?: (body: { approvalId?: string; previewHash?: string; supersedesApprovalId?: string; approval?: { id: string; status: string; toolName: string; conversationId?: string | null; envelope?: unknown } }) => void;
}) {
  const { t } = useTranslation('chat');
  const [localPhase, setLocalPhase] = useState<'' | 'approve' | 'reject'>('');
  const [showAll, setShowAll] = useState(false);
  const [techOpen, setTechOpen] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [localError, setLocalError] = useState('');
  const [requestKey] = useState(() => crypto.randomUUID());
  const decisionLayout = useDecisionLayout();
  const [menuOpen, setMenuOpen] = useState(false);
  const handedOff = useRef(false);
  useEffect(() => { if (!phase) setLocalPhase(''); }, [phase, approval.status]);
  const state = reviewCardState(approval, phase || localPhase, unknown);
  const tone = toneOf(state);
  const review = approval.appReview;
  const entities = review?.entities ?? [];
  const skillOnly = isSkillOnlyReview(entities);
  useEffect(() => {
    if (!skillOnly) return;
    const saved = (event: Event) => { if ((event as CustomEvent<SkillSavedDetail>).detail?.approvalId === approval.approvalId) onChanged?.(); };
    window.addEventListener(SKILL_SAVED_EVENT, saved);
    return () => window.removeEventListener(SKILL_SAVED_EVENT, saved);
  }, [skillOnly, approval.approvalId, onChanged]);
  const editSkill = () => {
    const previewHash = approval.previewHash || review?.previewHash;
    if (!entities[0] || !previewHash || approval.proposalRevision == null) return;
    openSkillEditor(skillProposalEditorDetail(entities[0], { approvalId: approval.approvalId, expectedProposalRevision: approval.proposalRevision, previewHash }));
  };
  const conflict = state === 'failed' && approval.appOutcome?.status === 'failed' && approval.appOutcome.code === 'VERSION_CONFLICT';
  const canUndo = state === 'executed' && approval.appOutcome?.status === 'executed' && Boolean(approval.appOutcome.changeId) && review?.reversibility === 'supported';
  const decisionLocked = state === 'approving' || state === 'rejecting' || Boolean(busyAction);
  const confirm = () => { setLocalPhase('approve'); onApprove(approval.approvalId); };
  const cancel = () => { setLocalPhase('reject'); onReject(approval.approvalId); };
  const followUp = async (path: 'repreview' | 'undo-preview') => {
    setBusyAction(path);
    setLocalError('');
    try {
      const body = await api(`/api/agent/approvals/${approval.approvalId}/${path}`, { method: 'POST', body: JSON.stringify(path === 'repreview' ? { requestKey } : {}) });
      if (path === 'repreview') onRepreviewed?.(body);
      else onChanged?.();
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : t('review.repreviewFailed'));
    } finally { setBusyAction(''); }
  };
  const adjust = () => {
    window.dispatchEvent(new CustomEvent('dovun-adjust-approval', { detail: { approvalId: approval.approvalId, conversationId: approval.conversationId, title: review?.title || review?.intent || t('review.proposal') } }));
  };
  const count = review?.relatedEntityCount ?? 0;
  const relatedText = (executed: boolean) => {
    if (executed) {
      if (review?.reversibility === 'unsupported') return review.reversibilityReason ? t('review.relatedExecutedUnsupported', { count, reason: review.reversibilityReason }) : t('review.relatedExecutedUnsupportedDefault', { count });
      return t('review.relatedExecutedUndo', { count });
    }
    if (review?.reversibility === 'unsupported') return review.reversibilityReason ? t('review.relatedPendingUnsupported', { count, reason: review.reversibilityReason }) : t('review.relatedPendingUnsupportedBare', { count });
    return review ? t('review.relatedPendingUndo', { count }) : t('review.relatedCount', { count });
  };
  if (state === 'executed') return <Surface as="section" tone="card" className="task-batch-card review-receipt" aria-label={review?.title || t('review.result')} data-testid="approval-card" data-approval-id={approval.approvalId} data-state={state}>
    <div className="flex flex-wrap items-center gap-2"><Check size={16} className="shrink-0 text-green-700 dark:text-green-300" /><h2 className="min-w-0 flex-1 text-sm font-medium" tabIndex={-1}>{entities.length === 1 ? entities[0].titleAfter || entities[0].titleBefore || review?.title : review?.title}</h2><span className="text-xs text-muted-foreground" role="status">{reviewStatusCopy(state, approval, unresolved)}</span></div>
    {!skillOnly && <ReviewDiffCounts entities={entities} />}
    <div className="mt-2 flex flex-wrap gap-3">
      {entities.length === 1 && entities[0].entityType === 'task' && entities[0].operation !== 'delete' && <Button variant="plain" size="bare" type="button" className="review-tech-trigger !mt-0" onClick={() => window.dispatchEvent(new CustomEvent('dovun-open-task', { detail: { taskId: entities[0].entityId } }))}>{t('review.viewTask')}</Button>}
      {skillOnly && <Button variant="plain" size="bare" type="button" className="review-tech-trigger !mt-0" onClick={() => { window.location.hash = '/skills'; }}>{t('review.viewSkill')}</Button>}
      {canUndo && <Button variant="plain" size="bare" type="button" className="review-tech-trigger !mt-0" disabled={Boolean(busyAction)} onClick={() => void followUp('undo-preview')}>{t('actions.undo')}</Button>}
      <Button variant="plain" size="bare" type="button" className="review-tech-trigger !mt-0" aria-expanded={showAll} onClick={() => setShowAll((value) => !value)}>{showAll ? t('review.collapseResult') : t('review.viewResult')}</Button>
    </div>
    {showAll && <div className="mt-3"><div data-testid="approval-impact">{(review?.consequences ?? []).map((line) => <p key={line} className="task-batch-summary">{line}</p>)}</div><p className="task-batch-summary" data-testid="approval-related">{relatedText(true)}</p><ReviewDiff entities={entities} tone={tone} /></div>}
    {localError && <p className="task-batch-alert" role="alert">{localError}</p>}
  </Surface>;
  // v2 decision layout (work assistant only): badge, one primary button, reject, the rest under "more".
  const decision = decisionLayout && state === 'pending';
  return (
    <Surface as="section" tone="card" className="task-batch-card" aria-label={review?.title || t('review.proposal')} data-testid="approval-card" data-approval-id={approval.approvalId} data-state={state} data-decision={decision || undefined}>
      {decision
        ? <div className="review-decision-heading"><Badge variant="outline" className="text-warning">{t('approval.needsDecision')}</Badge><h2 className="task-batch-title" tabIndex={-1}>{review?.title || t('review.proposal')}</h2></div>
        : <div className="review-heading"><span className="review-symbol"><ClipboardList size={18} /></span><div><span className="review-kicker">{approval.reversesApprovalId ? t('review.undoPreview') : skillOnly ? t('review.skillPreview') : t('review.changePreview')}</span><h2 className="task-batch-title" tabIndex={-1}>{review?.title || t('review.proposal')}</h2></div></div>}
      <p className="task-batch-status" data-tone={state === 'rejected' || state === 'superseded' || state === 'capability_removed' ? 'neutral' : state === 'approving' || state === 'rejecting' ? 'pending' : state} role="status">
        <span>{reviewStatusCopy(state, approval, unresolved)}</span>
      </p>
      {!skillOnly && <ReviewDiffCounts entities={entities} />}
      <div data-testid="approval-impact">
        {(review?.consequences ?? []).map((line) => <p key={line} className="task-batch-summary">{line}</p>)}
        {state === 'failed' && approval.appOutcome?.status === 'failed' && <p className="task-batch-alert" role="alert">{approval.appOutcome.message}</p>}
        {state === 'capability_removed' && <p className="task-batch-summary">{t('reviewStatus.capabilityRemoved')}</p>}
      </div>
      {skillOnly && entities.map((entity) => <SkillProposalDetails key={entity.entityId} entity={entity} />)}
      {!skillOnly && <FigurePreview entities={entities} />}
      {!skillOnly && <ReviewDiff entities={entities} tone={tone} />}
      <p className="task-batch-summary review-note" data-testid="approval-related">{relatedText(false)}</p>
      <Collapsible open={techOpen} onOpenChange={setTechOpen}>
        {!decision && <CollapsibleTrigger className="review-tech-trigger">{t('review.technicalDetails')}</CollapsibleTrigger>}
        <CollapsibleContent>
          <ul className="task-batch-details">
            <li>{t('review.previewHash', { hash: String(approval.previewHash || review?.previewHash) })}</li>
            <li>{t('review.revision', { revision: approval.proposalRevision ?? t('review.unrecorded') })}</li>
            {entities.map((entity) => <li key={`tech:${entity.entityId}`}>{t('review.entityRevision', { type: entity.entityType, id: entity.entityId, before: entity.revisionBefore ?? t('review.unset'), after: entity.revisionAfter ?? t('review.unset') })}</li>)}
          </ul>
        </CollapsibleContent>
      </Collapsible>
      {localError && <p className="task-batch-alert" role="alert">{localError}</p>}
      {decision && (
        <div className="task-batch-actions review-decision-actions">
          <Button variant="default" size="bare" type="button" className="task-batch-primary" disabled={decisionLocked} onClick={confirm}>{skillOnly ? t('review.confirmSave') : t('review.confirm')}</Button>
          <Button variant="outline" size="bare" type="button" className="task-batch-secondary" disabled={decisionLocked} onClick={cancel}>{t('actions.cancel')}</Button>
          {/* Adjust focuses the composer and edit opens the skill editor: the menu must not pull focus back to "…". */}
          <ActionMenu open={menuOpen} onOpenChange={setMenuOpen} onCloseAutoFocus={(event) => { if (handedOff.current) event.preventDefault(); handedOff.current = false; }} trigger={<Button variant="ghost" size="icon" type="button" aria-label={t('approval.moreActions')}><Ellipsis /></Button>}>
            <ActionMenuItem disabled={decisionLocked} onSelect={() => { handedOff.current = true; adjust(); }}>{t('review.adjust')}</ActionMenuItem>
            {skillOnly && <ActionMenuItem disabled={decisionLocked || approval.proposalRevision == null} onSelect={() => { handedOff.current = true; editSkill(); }}>{t('review.editInEditor')}</ActionMenuItem>}
            <ActionMenuItem disabled={decisionLocked} onSelect={() => { handedOff.current = true; void followUp('repreview'); }}>{t('approval.repreviewImpact')}</ActionMenuItem>
            <ActionMenuItem onSelect={() => setTechOpen((value) => !value)}>{t('review.technicalDetails')}</ActionMenuItem>
          </ActionMenu>
        </div>
      )}
      {state === 'pending' && !decision && (
        <div className="task-batch-actions">
          <Button variant="outline" size="bare" type="button" className="task-batch-secondary" disabled={decisionLocked} onClick={cancel}>{t('actions.cancel')}</Button>
          <Button variant="outline" size="bare" type="button" className="task-batch-secondary" disabled={decisionLocked} onClick={adjust}>{t('review.adjust')}</Button>
          {skillOnly && <Button variant="outline" size="bare" type="button" className="task-batch-secondary" disabled={decisionLocked || approval.proposalRevision == null} onClick={editSkill}>{t('review.editInEditor')}</Button>}
          <Button variant="default" size="bare" type="button" className="task-batch-primary" disabled={decisionLocked} onClick={confirm}>{skillOnly ? t('review.confirmSave') : t('review.confirm')}</Button>
        </div>
      )}
      {conflict && <div className="task-batch-actions"><Button variant="default" size="bare" type="button" className="task-batch-primary" disabled={Boolean(busyAction)} onClick={() => void followUp('repreview')}>{t('review.repreview')}</Button></div>}
      {canUndo && <div className="task-batch-actions"><Button variant="outline" size="bare" type="button" className="task-batch-secondary" disabled={Boolean(busyAction)} onClick={() => void followUp('undo-preview')}>{t('actions.undo')}</Button></div>}
      {state === 'superseded' && approval.supersededByApprovalId && <div className="task-batch-actions"><Button variant="outline" size="bare" type="button" className="task-batch-secondary" onClick={() => window.dispatchEvent(new CustomEvent('dovun-locate-approval', { detail: { approvalId: approval.supersededByApprovalId } }))}>{t('review.viewNewProposal')}</Button></div>}
    </Surface>
  );
}
