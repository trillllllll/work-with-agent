import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { GuidedUnitView, GuidedAction } from '../../../../server/src/domain/guided-learning.js';
import { api } from '@/lib/api.js';
import { learningKey, learningWrite, type PracticeAnswer } from '@/lib/learning-api.js';
import { writeLearningRecord } from '@/lib/learning-storage.js';
import { readGuided, useGuidedOperation } from '@/lib/guided-learning.js';
import type { LearningEditorLease } from '@/lib/learning-editor-lease.js';
import { isEditorRuntimeActive } from '@/lib/task-editor-runtime.js';
import { askAssistant, contextLabel } from '@/lib/assistant-context.js';
import { Button } from '@/components/ui/button.js';
import { Textarea } from '@/components/ui/textarea.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { Surface } from '@/components/ui/surface.js';
import { MarkdownView } from '@/components/shared/MarkdownView.js';
import { FormDialog } from '@/components/dialogs/FormDialog.js';
import { PracticeAnswerPanel } from './PracticeSessionView.js';
import { LearningFigureViewer } from './LearningFigureViewer.js';
import { GuidedReference } from './GuidedReference.js';
import { GuidedRecord } from './GuidedRecord.js';
import { flattenTree, type LearningMapAggregate } from './learning-model.js';
export function GuidedSession({ scope, sessionId, lease, onBack, onAskAssistant }: {
  scope: string;
  sessionId: string;
  lease: LearningEditorLease;
  onBack: () => void;
  onAskAssistant?: () => boolean | void;
}) {
  const { t } = useTranslation('guided');
  const client = useQueryClient();
  const [pendingAnswer, setPendingAnswer] = useState(false), [regrade, setRegrade] = useState(''), [reason, setReason] = useState('');
  const path = '/guided/' + encodeURIComponent(sessionId);
  const query = useQuery({ queryKey: learningKey(scope, 'guided-unit', sessionId), queryFn: () => readGuided<GuidedUnitView>(scope, path),
    refetchInterval: q => q.state.data?.value.phase === 'grading' || q.state.data?.value.phase === 'generating' ? 1200 : false });
  const unit = query.data?.value, item = unit?.item;
  const lessonPanel = useRef<HTMLDivElement>(null);
  const seenLesson = useRef('');
  const [budgetRefresh, setBudgetRefresh] = useState(0);
  useEffect(() => {
    if (!unit || query.data?.offline || unit.phase === 'paused' || unit.phase === 'finished' || unit.budgetReached)
      return;
    const timer = window.setTimeout(() => { void query.refetch(); setBudgetRefresh(n => n + 1); }, Math.max(200, unit.remainingBudgetMs + 50));
    return () => window.clearTimeout(timer);
  }, [unit?.session.revision, unit?.remainingBudgetMs, query.data?.offline, budgetRefresh]);
  useEffect(() => {
    const panel = lessonPanel.current, lessonId = unit?.lessonEventId;
    if (!panel || unit?.phase !== 'lesson' || !lessonId)
      return;
    let visible = false, sent = false;
    const receipt = { requestId: 'lesson-view:' + lessonId + ':' + unit.session.revision, action: 'view_lesson', lessonEventId: lessonId, expectedRevision: unit.session.revision };
    function deliver() {
      if (!visible || document.visibilityState !== 'visible' || sent || !isEditorRuntimeActive(scope))
        return;
      seenLesson.current = lessonId!;
      sent = true;
      void lease.run(() => learningWrite(path + '/step', receipt)).catch(() => { sent = false; });
    }
    const observer = new IntersectionObserver(entries => { visible = Boolean(entries[0]?.isIntersecting); deliver(); });
    observer.observe(panel);
    document.addEventListener('visibilitychange', deliver);
    window.addEventListener('online', deliver);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', deliver); window.removeEventListener('online', deliver); };
  }, [scope, path, unit?.phase, unit?.lessonEventId, unit?.session.revision, lease.run]);
  const map = useQuery({ queryKey: ['learning-map', unit?.session.mapId, scope], enabled: unit?.phase === 'lesson', queryFn: () => api<LearningMapAggregate>('/api/v1/learning/maps/' + encodeURIComponent(unit!.session.mapId)) });
  async function refresh() {
    await query.refetch();
    await Promise.all([client.invalidateQueries({ queryKey: learningKey(scope, 'guided-settlement', sessionId) }),
      client.invalidateQueries({ queryKey: learningKey(scope, 'guided-reviews') }), client.invalidateQueries({ queryKey: learningKey(scope, 'guided-current') }),
      client.invalidateQueries({ queryKey: learningKey(scope, 'history') }), client.invalidateQueries({ queryKey: ['learning-briefing'] })]);
  }
  const op = useGuidedOperation(scope, sessionId, lease, refresh);
  const step = (action: GuidedAction) => unit && op.execute(path + '/step', { expectedRevision: unit.session.revision, action, ...(unit.lessonEventId && seenLesson.current === unit.lessonEventId ? { lessonEventId: unit.lessonEventId } : {}) });
  if (!unit)
    return <section role="status"><p>{query.error?.message || t('loading')}</p><Button variant="outline" onClick={() => void query.refetch()}>{t('retry')}</Button><Button variant="ghost" onClick={onBack}>{t('back')}</Button></section>;
  const stopped = unit.phase === 'finished' || unit.phase === 'paused';
  const disabled = op.blocked || Boolean(query.data?.offline);
  const correct = unit.feedback?.answer;
  const answerText = (answer: PracticeAnswer) => (Array.isArray(answer) ? answer : [answer]).map(value => item?.question.options.find(o => o.id === value)?.text ?? value).join(' · ');
  function ask(answer: PracticeAnswer) {
    if (!item || !unit || unit.budgetReached || onAskAssistant?.() === false)
      return;
    askAssistant({ kind: 'draft', title: contextLabel(unit.nodeTitle), text: item.question.prompt + '\n' + answerText(answer),
      learningMapId: unit.session.mapId, learningNodeId: unit.nodeId, learningSessionId: sessionId, learningItemId: item.id,
      learningAttemptId: item.draft.activeAttemptId, learningIntent: 'hint', unsaved: !item.draft.submitted }, { prompt: t('askHint') });
  }
  const content = <section className="mx-auto w-full max-w-3xl space-y-4" data-testid="guided-unit" data-session-id={sessionId} data-phase={unit.phase}>
  <PanelHeader nav={{ back: { label: t('back'), onClick: onBack } }}><h2 className="font-semibold">{unit.goal}</h2></PanelHeader>
  <p className="text-sm">{t('goalBudget', { minutes: unit.budgetMinutes })} · {unit.endCondition}</p>
  {query.data?.offline && <p role="status">{t('offline')}</p>}
  <p role="status">{t('phase.' + unit.phase)}</p>
  {(op.pending || op.error || query.isError) && <p role="alert">{op.error || query.error?.message || t('pendingSave')} <Button disabled={op.busy} variant="outline" onClick={() => void (query.isError ? query.refetch() : op.retry())}>{t('retry')}</Button></p>}
  {unit.budgetReached && !stopped && <p role="status">{t('budgetReached')}</p>}
  {unit.phase === 'lesson' && <div ref={lessonPanel}><Surface tone="sheet" className="space-y-3 p-4"><MarkdownView content={unit.lesson ?? ''}/>
    {map.isError && <p role="alert">{map.error.message} <Button variant="outline" onClick={() => void map.refetch()}>{t('retry')}</Button></p>}
    {map.data && !map.data.figure && <p>{t('figureMissing')} <Button variant="outline" onClick={() => {
          if (onAskAssistant?.() !== false)
            askAssistant({ kind: 'draft', title: contextLabel(unit.nodeTitle), learningMapId: unit.session.mapId, text: unit.nodeTitle, unsaved: false }, { prompt: t('figurePrompt') });
        }}>{t('suggestFigure')}</Button></p>}
    {map.data?.figure && <LearningFigureViewer scope={scope} mapId={unit.session.mapId} revision={map.data.figure.revision}
      svg={map.data.figure.svg} nodes={flattenTree(map.data.tree)} label={t('map')} selectedId={unit.nodeId} mastery={false} revealSelection inlineMaxHeight={290}/>}</Surface></div>}
  {item?.selectionReason === 'guided_reused_training' && unit.phase === 'question' && <p className="text-xs text-muted-foreground">{t('reusedQuestion')}</p>}
    {unit.jobError && <p role="alert">{unit.jobError}</p>}
  {item && unit.phase !== 'lesson' && <PracticeAnswerPanel key={item.id + item.draft.activeAttemptId} guided budgetReached={unit.budgetReached} excluded={unit.feedback?.exclusion} scope={scope} lease={lease} item={item} readOnly={stopped} onPendingChange={setPendingAnswer} operationBusy={op.blocked} refresh={refresh} onAsk={ask} onRegrade={id => { setRegrade(id); setReason(''); }} onEvent={type => op.execute('/practice/items/' + item.id + '/events', { type, activeAttemptId: item.draft.activeAttemptId })} onRetry={async (carry) => { if (carry !== undefined)
      await writeLearningRecord(scope, 'carry-answer', item.id, { fromAttemptId: item.draft.activeAttemptId, answer: carry }); return op.execute('/practice/items/' + item.id + '/retry', { expectedDraftRevision: item.draft.revision }); }}/>}
  {unit.feedback && item?.draft.submitted && <Surface tone="sheet" className="space-y-2 p-4" data-testid="guided-feedback">
    {unit.feedback.result !== 'unresolved' && correct !== undefined && <p>{t('answer', { answer: answerText(correct) })}</p>}
    <MarkdownView content={unit.feedback.explanation}/>{unit.feedback.diagnosis && <p>{unit.feedback.diagnosis}</p>}</Surface>}
  <div className="flex flex-wrap gap-2">
    {(unit.phase === 'lesson' || unit.phase === 'feedback' && unit.feedback) && <Button disabled={disabled || pendingAnswer} onClick={() => void step('continue')}>{t(unit.phase === 'lesson' ? 'afterLesson' : 'afterAnswer')}</Button>}
    {unit.phase === 'generation_failed' && <Button disabled={disabled} onClick={() => void step('retry_generation')}>{t('retry')}</Button>}
    {unit.phase === 'feedback' && unit.feedback?.result !== 'correct' && <><Button variant="outline" disabled={disabled} onClick={() => void step('report_ambiguity')}>{t('ambiguous')}</Button><Button variant="outline" disabled={disabled} onClick={() => void step('report_gap')}>{t('gap')}</Button></>}
    {unit.phase === 'paused' && <Button disabled={disabled} onClick={() => void step('resume')}>{t('resume')}</Button>}
    {!stopped && <Button variant="outline" disabled={disabled || pendingAnswer} onClick={() => void step('pause')}>{t('pause')}</Button>}
    {unit.phase !== 'finished' && <Button variant="outline" disabled={disabled || pendingAnswer} onClick={() => void step('finish')}>{t('finish')}</Button>}
  </div>
  {stopped && <GuidedRecord scope={scope} unit={unit} lease={lease} onAskAssistant={onAskAssistant}/>}
  {regrade && <FormDialog title={t('regrade')} onClose={() => setRegrade('')}><label>{t('reasonLabel')}<Textarea value={reason} onChange={e => setReason(e.target.value)} maxLength={2000}/></label>
    <Button disabled={disabled || !reason.trim()} onClick={() => void op.execute('/practice/attempts/' + regrade + '/regrade', { reason }).then(ok => { if (ok)
      setRegrade(''); })}>{t('regrade')}</Button></FormDialog>}
  </section>;
  const historical = unit.phase === 'finished' && item?.attempts[0];
  return historical && item ? <GuidedReference scope={scope} sourceSessionId={sessionId} mapId={unit.session.mapId} reference={{ kind: 'history', nodeId: item.question.nodeId, attemptId: historical.id }}>{content}</GuidedReference> : content;
}
