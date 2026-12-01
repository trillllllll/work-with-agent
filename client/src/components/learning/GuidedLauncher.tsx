import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { GuidedPlan } from '../../../../server/src/domain/guided-plan.js';
import type { GuidedFormat, GuidedUnitView } from '../../../../server/src/domain/guided-learning.js';
import { useLearningEditorLease } from '@/lib/learning-editor-lease.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { readLearningRecord } from '@/lib/learning-storage.js';
import { answerDirty, type LocalPracticeAnswer } from '@/lib/learning-answer.js';
import { learningKey } from '@/lib/learning-api.js';
import { readGuided, useGuidedOperation } from '@/lib/guided-learning.js';
import { Input } from '@/components/ui/input.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Button } from '@/components/ui/button.js';
import { FormDialog } from '@/components/dialogs/FormDialog.js';
import { PracticeSessionView } from './PracticeSessionView.js';
type ReviewTarget = {
  nodeId: string;
  title: string;
};
export function GuidedLauncher({ mapId, onClose, onSession, reviewTarget }: {
  reviewTarget?: ReviewTarget;
  mapId: string;
  onClose: () => void;
  onSession?: (id: string) => void;
}) {
  const runtime = useEditorRuntime();
  const { t } = useTranslation('guided');
  const [id, setId] = useState('');
  return <FormDialog title={t('title')} onClose={onClose}>{runtime && (id
      ? <PracticeSessionView key={id} scope={runtime.scopeKey} sessionId={id} onBack={onClose} onAskAssistant={() => { onClose(); return true; }} onAgain={() => setId('')}/>
      : <GuidedStart key={runtime.scopeKey + mapId} scope={runtime.scopeKey} mapId={mapId} reviewTarget={reviewTarget} onOpen={onSession ?? setId}/>)}</FormDialog>;
}
function GuidedStart({ scope, mapId, onOpen, reviewTarget }: {
  reviewTarget?: ReviewTarget;
  scope: string;
  mapId: string;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation('guided');
  const client = useQueryClient();
  const [fresh, setFresh] = useState(false), [format, setFormat] = useState<GuidedFormat>('single');
  const [budget, setBudget] = useState('8');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const params = new URLSearchParams({ mapId, timeZone: zone, preferNew: String(fresh) });
  const lease = useLearningEditorLease(scope, 'guided-start:' + mapId);
  const current = useQuery({ queryKey: learningKey(scope, 'guided-current', mapId), queryFn: () => readGuided<{
      unit: GuidedUnitView | null;
    }>(scope, '/guided?' + new URLSearchParams({ mapId })), refetchOnMount: 'always' });
  const plan = useQuery({ queryKey: learningKey(scope, 'guided-plan', mapId, fresh, zone), queryFn: () => readGuided<GuidedPlan>(scope, '/guided/plan?' + params), refetchOnMount: 'always' });
  async function refresh() {
    const state = await current.refetch();
    await client.invalidateQueries({ queryKey: learningKey(scope, 'overview') });
    if (state.data?.value.unit && state.data.value.unit.phase !== 'finished')
      onOpen(state.data.value.unit.session.id);
  }
  const op = useGuidedOperation(scope, mapId, lease, refresh);
  const unit = current.data?.value.unit, facts = plan.data?.value, goal = reviewTarget && !fresh ? { ...reviewTarget, intent: 'review' as const, reason: 'selectedReview', blocksTitle: undefined } : facts?.goal;
  const active = unit && unit.phase !== 'finished';
  const item = unit?.item;
  const recovery = useQuery({ queryKey: learningKey(scope, 'guided-draft', item?.id, item?.draft.activeAttemptId), enabled: Boolean(item),
    queryFn: () => readLearningRecord<LocalPracticeAnswer>(scope, 'answer', item!.id + ':' + item!.draft.activeAttemptId).then(v => v ?? null) });
  const draft = recovery.data;
  const draftState = item?.draft.submitted ? 'submitted' : draft?.pendingSubmit || draft?.submitIntent ? 'pendingSubmit' :
    draft?.pendingSave || draft && answerDirty(draft) ? 'localDraft' : item && (Array.isArray(item.draft.answer) ? item.draft.answer.length : item.draft.answer.trim()) ? 'savedDraft' : null;
  const ending = goal ? t('criterion', { node: goal.title }) : '';
  async function start() {
    if (!goal || !Number.isInteger(Number(budget)) || Number(budget) < 1 || Number(budget) > 240)
      return;
    await op.execute('/guided/start', { mapId, nodeId: goal.nodeId, goalScope: 'node', goal: t('goal', { node: goal.title }), endCondition: ending, budgetMinutes: Number(budget), intent: goal.intent, format, timeZone: zone });
  }
  return <section data-testid="guided-start" className="space-y-4">
  {current.isError || plan.isError ? <p role="alert">{(current.error ?? plan.error)?.message} <Button variant="outline" onClick={() => { void current.refetch(); void plan.refetch(); }}>{t('retry')}</Button></p> : null}
  {current.data?.offline || plan.data?.offline ? <p role="status">{t('offline')}</p> : null}
  {!current.data && current.isFetching && <p role="status">{t('loading')}</p>}
  {facts && (facts.dueCount > 0 || facts.weakPoint) && <p className="text-sm">{t('dueFacts', { n: facts.dueCount })}{facts.weakPoint && ' · ' + t('weakFact', { title: facts.weakPoint })}</p>}
  {facts?.checkpoint && <Disclosure><DisclosureTrigger>{t('lastCheckpoint')}</DisclosureTrigger><p className="whitespace-pre-wrap text-sm">{facts.checkpoint.content}</p></Disclosure>}
  {facts && (facts.pendingApprovals + facts.needsReview + facts.pendingGrading > 0) && <p role="status">{t('pendingFacts', { approvals: facts.pendingApprovals, review: facts.needsReview, grading: facts.pendingGrading })}</p>}
  {!lease.owned && <Button variant="outline" onClick={lease.acquire}>{t('acquire')}</Button>}
  {(op.error || op.pending) && <p role="alert">{op.error || t('pendingSave')} <Button variant="outline" onClick={() => void op.retry()} disabled={op.busy}>{t('retry')}</Button></p>}
  {active ? <><strong>{unit.goal}</strong><p>{unit.endCondition} · {t('goalBudget', { minutes: unit.budgetMinutes })}</p>{draftState && <p role="status">{t('draftStates.' + draftState)}</p>}<p>{t('resumeAt', { phase: t('phase.' + unit.phase) })}</p><Button disabled={Boolean(op.pending)} onClick={() => {
        if (unit.phase === 'paused' && !current.data?.offline)
          void op.execute('/guided/' + unit.session.id + '/step', { action: 'resume', expectedRevision: unit.session.revision });
        else
          onOpen(unit.session.id);
      }}>{t('resume')}</Button></>
      : current.data && facts ? <>
    {unit && <Button variant="link" onClick={() => onOpen(unit.session.id)}>{t('lastSummary')}</Button>}
    {goal ? <><h3 className="font-semibold">{t('goal', { node: goal.title })}</h3>
    <p className="text-sm">{t('reason.' + goal.reason, { title: goal.blocksTitle })}</p>
    <p>{ending}</p>
    <label className="block space-y-1">{t('budget')}<Input type="number" value={budget} min={1} max={240} onChange={e => setBudget(e.target.value)}/></label>
    <label className="block space-y-1">{t('format')}<NativeSelect className="block w-full" value={format} onChange={e => setFormat(e.target.value as GuidedFormat)}>{(['single', 'multiple', 'boolean', 'short', 'rebuild', 'coach'] as const).map(f => <option key={f} value={f}>{t('formats.' + f)}</option>)}</NativeSelect></label>
    <div className="flex flex-wrap gap-2"><Button disabled={op.blocked || Boolean(current.data.offline || plan.data?.offline) || !Number.isInteger(+budget) || +budget < 1 || +budget > 240} onClick={() => void start()}>{t('start')}</Button>
    <Button variant="outline" aria-pressed={fresh} onClick={() => setFresh(v => !v)}>{t(fresh ? 'recommended' : 'chooseNew')}</Button></div></> : <p>{t('noGoal')}</p>}
  </> : null}
  </section>;
}
