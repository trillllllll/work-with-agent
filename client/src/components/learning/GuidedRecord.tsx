import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { GuidedUnitView } from '../../../../server/src/domain/guided-learning.js';
import type { GuidedReviewPage, GuidedSettlement } from '../../../../server/src/domain/guided-evidence.js';
import type { GuidedPlan } from '../../../../server/src/domain/guided-plan.js';
import { useLearningEditorLease, type LearningEditorLease } from '@/lib/learning-editor-lease.js';
import { learningKey } from '@/lib/learning-api.js';
import { readGuided, useGuidedOperation } from '@/lib/guided-learning.js';
import { askAssistant, contextLabel } from '@/lib/assistant-context.js';
import { Button } from '@/components/ui/button.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { Input } from '@/components/ui/input.js';
import { Textarea } from '@/components/ui/textarea.js';
import { Surface } from '@/components/ui/surface.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
export function GuidedRecord({ scope, unit, lease, onAskAssistant }: {
  scope: string;
  unit: GuidedUnitView;
  lease: LearningEditorLease;
  onAskAssistant?: () => boolean | void;
}) {
  const { t } = useTranslation('guided');
  const sessionId = unit.session.id;
  const query = useQuery({ queryKey: learningKey(scope, 'guided-settlement', sessionId), queryFn: () => readGuided<GuidedSettlement>(scope, '/guided/units/' + sessionId + '/settlement'),
    refetchInterval: q => q.state.data?.value.pendingGrading ? 1600 : false });
  const pending = useQuery({ queryKey: learningKey(scope, 'guided-pending', unit.session.mapId), queryFn: () => readGuided<GuidedPlan>(scope, '/guided/plan?' + new URLSearchParams({ mapId: unit.session.mapId })), refetchOnMount: 'always' });
  const data = query.data?.value;
  const [title, setTitle] = useState(''), [reference, setReference] = useState(''), [observed, setObserved] = useState(''), [confirmed, setConfirmed] = useState(false);
  const op = useGuidedOperation(scope, 'artifact:' + sessionId, lease, async () => { await query.refetch(); });
  if (!data)
    return <p role="status">{query.error?.message || t('loading')} <Button variant="outline" onClick={() => void query.refetch()}>{t('retry')}</Button></p>;
  function propose() {
    if (!data || onAskAssistant?.() === false)
      return;
    askAssistant({ kind: 'draft', title: contextLabel(unit.nodeTitle), learningMapId: unit.session.mapId, learningNodeId: unit.nodeId,
      text: JSON.stringify({ sessionId, submitted: data.submitted, blockers: data.blockers, nextStep: data.nextStep, attemptIds: unit.session.items.flatMap(i => i.attempts.map(a => a.id)) }), unsaved: false }, { prompt: t('proposalPrompt') });
  }
  return <Surface tone="sheet" className="space-y-3 p-4" data-testid="guided-settlement">
  <h3 className="font-semibold">{t('settlement')}</h3><p>{t('outcomes.' + data.outcome)} · {t('savedAttempts', { n: data.saved.attempts })}</p>
  <dl className="grid grid-cols-2 gap-2">{(['preTeachingAttempts', 'trainingPassed', 'crossDayPassed', 'pendingGrading', 'unresolved'] as const).map(k => <div key={k}><dt className="text-xs text-muted-foreground">{t(k)}</dt><dd>{data[k]}</dd></div>)}</dl>
  <p>{t('blockers')} · {data.blockers.length ? data.blockers.join(' · ') : t('noneRecorded')}</p><p>{t('nextStep')} · {data.nextStep}</p>
  <p>{t('engineering', { n: data.saved.artifacts })}</p>
  {data.engineering.map(a => <div key={a.id} className="break-words"><strong>{a.title}</strong><p>{a.reference}</p><p>{a.observedResult}</p></div>)}
  <Disclosure><DisclosureTrigger>{t('registerArtifact')}</DisclosureTrigger><div className="space-y-2 py-3">
    <label className="block">{t('artifactTitle')}<Input value={title} maxLength={160} onChange={e => setTitle(e.target.value)}/></label>
    <label className="block">{t('artifactReference')}<Input value={reference} maxLength={1000} onChange={e => setReference(e.target.value)}/></label>
    <label className="block">{t('artifactObserved')}<Textarea value={observed} maxLength={2000} onChange={e => setObserved(e.target.value)}/></label>
    <label className="flex min-h-11 items-center gap-2"><Checkbox checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>{t('artifactConfirmation')}</label>
    <Button disabled={op.blocked || !confirmed || !title.trim() || !reference.trim() || !observed.trim()} onClick={() => void op.execute('/guided/units/' + sessionId + '/artifacts', { title, reference, observedResult: observed, authorship: 'learner', confirmed }).then(ok => { if (ok) {
    setConfirmed(false);
    setTitle('');
    setReference('');
    setObserved('');
  } })}>{t('save')}</Button>
  </div></Disclosure>
  {(op.error || op.pending) && <p role="alert">{op.error || t('pendingSave')} <Button variant="outline" onClick={() => void op.retry()}>{t('retry')}</Button></p>}
  {pending.data && pending.data.value.pendingApprovals > 0 && <p>{t('approvalCount', { n: pending.data.value.pendingApprovals })}</p>}
  <Button variant="outline" onClick={propose}>{t('prepareProposal')}</Button>
  <GuidedReviews scope={scope} mapId={unit.session.mapId} nodeId={unit.nodeId}/>
  </Surface>;
}
export function GuidedReviews({ scope, mapId, nodeId, onReview }: {
  onReview?: (mapId: string, nodeId: string, title: string) => void;
  scope: string;
  mapId?: string;
  nodeId?: string;
}) {
  const { t } = useTranslation('guided');
  const key = mapId || 'all';
  const query = useQuery({ queryKey: learningKey(scope, 'guided-reviews', key), queryFn: () => readGuided<GuidedReviewPage>(scope, '/guided/reviews' + (mapId ? '?' + new URLSearchParams({ mapId }) : '')) });
  const [editing, setEditing] = useState(''), [day, setDay] = useState('');
  const lease = useLearningEditorLease(scope, 'guided-review:' + key);
  const op = useGuidedOperation(scope, 'reviews:' + key, lease, async () => { await query.refetch(); setEditing(''); });
  const items = query.data?.value.items.filter(r => !nodeId || r.nodeId === nodeId);
  return <section className="space-y-2" data-testid="guided-reviews"><h3 className="font-semibold">{t('reviewTitle')}</h3>
  {query.isError && <p role="alert">{query.error.message} <Button variant="outline" onClick={() => void query.refetch()}>{t('retry')}</Button></p>}
  {!lease.owned && <Button variant="outline" onClick={lease.acquire}>{t('acquire')}</Button>}
  {items?.length === 0 && <p className="text-sm">{t('reviewEmpty')}</p>}
  {items?.map(r => <div key={r.nodeId} className="space-y-2 border-t py-2"><p>{r.title} · {t('reviewDate', { day: r.dueDay || t('noneRecorded') })}{r.paused ? ' · ' + t('phase.paused') : ''}</p>
    {onReview && !r.paused && <Button variant="outline" onClick={() => onReview(r.mapId, r.nodeId, r.title)}>{t('reviewThis')}</Button>}
    <p className="text-sm">{t('verifiedDay', { day: r.lastVerifiedDay || t('noneRecorded') })} · {t('stage', { n: r.stage })}</p>
    {editing === r.nodeId ? <div className="flex flex-wrap gap-2"><Input aria-label={t('scheduledDay')} type="date" value={day} onChange={e => setDay(e.target.value)}/>
    <Button disabled={op.blocked || !day} onClick={() => void op.execute('/guided/reviews/' + r.nodeId, { expectedRevision: r.revision, dueDay: day })}>{t('save')}</Button>
    <Button variant="ghost" onClick={() => setEditing('')}>{t('cancel')}</Button></div> :
        <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={op.blocked} onClick={() => { setEditing(r.nodeId); setDay(r.dueDay || ''); }}>{t('reschedule')}</Button>
    <Button variant="outline" disabled={op.blocked} onClick={() => void op.execute('/guided/reviews/' + r.nodeId, { expectedRevision: r.revision, paused: !r.paused })}>{t(r.paused ? 'resumeSchedule' : 'pauseSchedule')}</Button>
    {r.manualDueDay && <Button variant="ghost" disabled={op.blocked} onClick={() => void op.execute('/guided/reviews/' + r.nodeId, { expectedRevision: r.revision, automatic: true })}>{t('automatic')}</Button>}</div>}
  </div>)}
  {(op.error || op.pending) && <p role="alert">{op.error || t('pendingSave')} <Button variant="outline" onClick={() => void op.retry()}>{t('retry')}</Button></p>}
  </section>;
}
