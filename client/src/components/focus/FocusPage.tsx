import { Surface } from '@/components/ui/surface.js';
import { Input } from '@/components/ui/input.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { useTranslation } from 'react-i18next';
import { usePageContext } from '@/lib/assistant-context.js';
import { Ellipsis, Pause, Play, SkipForward, Square, Timer } from 'lucide-react';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { useLocalDate, useFocusSessions, useTasks } from '@/hooks/useTodo.js';
import { addDays, formatTime, mondayOf } from '@/lib/schedule.js';
import { elapsedRatio, phaseLabel, type FocusPhase } from '@/lib/focus.js';
import { Button } from '@/components/ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.js';
import { cn } from '@/lib/utils.js';
import { useFocus } from './FocusProvider.js';

const weekdayIds = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

type FocusPresentation = 'side' | 'expanded' | 'direct';

type FocusPageProps = {
  presentation?: FocusPresentation;
  onExpand?: () => void;
  onShrink?: () => void;
  onClose?: () => void;
};

function FocusPageContext({ taskId, phase, dateFrom, dateTo }: { taskId: string; phase: FocusPhase; dateFrom: string; dateTo: string }) {
  usePageContext('focus', { pageState: { selectedId: taskId, status: phase, dateFrom, dateTo } });
  return null;
}

export function FocusPage({ presentation = 'direct', onExpand, onShrink, onClose }: FocusPageProps) {
  const { t } = useTranslation('plan');
  const { state, now, dispatch, remainingLabel } = useFocus();
  const today = useLocalDate();
  const start = mondayOf(today);
  const days = Array.from({ length: 7 }, (_, index) => addDays(start, index));
  const sessions = useFocusSessions({ from: days[0], to: days[6] });
  const tasks = useTasks({ status: 'all' });
  const titles = new Map((tasks.data ?? []).map((task) => [task.id, task.title]));
  const rows = sessions.data ?? [];
  const todayFocus = rows.filter((session) => session.kind === 'focus' && session.startedAt.startsWith(today));
  const todayMinutes = todayFocus.reduce((sum, session) => sum + session.durationMinutes, 0);
  const todayCount = todayFocus.filter((session) => session.completed).length;
  const minutes = days.map((day) => rows.filter((session) => session.kind === 'focus' && session.startedAt.startsWith(day)).reduce((sum, session) => sum + session.durationMinutes, 0));
  const peak = Math.max(...minutes);
  const resting = state.phase === 'breaking' || state.phase === 'breakPaused' || state.phase === 'breakReady';
  const progress = elapsedRatio(state, now);
  const compact = presentation === 'side';
  const ring = compact ? 180 : 240;
  const radius = compact ? 72 : 104;
  const center = ring / 2;
  const circumference = 2 * Math.PI * radius;
  const askNotification = () => { if (typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission(); };

  // 时长与自动休息很少改，收进「更多」；计时进行中保持只读。
  const settings = <Popover>
    <PopoverTrigger asChild><Button type="button" variant="ghost" size="icon-sm" aria-label={t('focus.more')}><Ellipsis /></Button></PopoverTrigger>
    <PopoverContent align="end" className="grid w-64 gap-3 text-sm">
      <label className="flex items-center justify-between gap-2">{t('focus.focusDuration')}<span className="flex items-center gap-2"><Input type="number" min={5} max={120} className="glass-subtle w-20 rounded-lg px-2 py-1" aria-label={t('focus.focusDuration')} disabled={state.phase !== 'idle'} value={state.plannedMinutes} onChange={(event) => dispatch({ type: 'SET_DURATIONS', plannedMinutes: Number(event.target.value), breakMinutes: state.breakMinutes })} />{t('focus.minuteUnit')}</span></label>
      <label className="flex items-center justify-between gap-2">{t('focus.breakDuration')}<span className="flex items-center gap-2"><Input type="number" min={1} max={30} className="glass-subtle w-20 rounded-lg px-2 py-1" aria-label={t('focus.breakDuration')} disabled={state.phase !== 'idle'} value={state.breakMinutes} onChange={(event) => dispatch({ type: 'SET_DURATIONS', plannedMinutes: state.plannedMinutes, breakMinutes: Number(event.target.value) })} />{t('focus.minuteUnit')}</span></label>
      <label className="flex items-center gap-2"><Checkbox  className="accent-[var(--primary)]" checked={state.autoStartBreak} disabled={state.phase !== 'idle'} onChange={(event) => dispatch({ type: 'SET_DURATIONS', plannedMinutes: state.plannedMinutes, breakMinutes: state.breakMinutes, autoStartBreak: event.target.checked })} />{t('focus.autoStartBreak')}</label>
    </PopoverContent>
  </Popover>;

  return <div data-testid="focus-page" data-presentation={presentation} className={compact ? 'flex h-full min-h-0 flex-col' : 'flex min-h-full flex-col'}>
    {presentation !== 'side' && <FocusPageContext taskId={state.taskId ?? ''} phase={state.phase} dateFrom={days[0] ?? today} dateTo={days[6] ?? today} />}
    {compact && <PanelHeader className="assistant-header shrink-0 gap-2 border-b px-4 py-3" mainClassName="flex items-center gap-2" actions={settings} nav={{ close: onClose ? { onClick: onClose, label: t('focus.collapse') } : undefined, expand: onExpand ? { onClick: onExpand, label: t('focus.expand') } : undefined }}>
      <Timer className="size-4 shrink-0 text-muted-foreground" />
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{t('focus.title')}</h2>
    </PanelHeader>}
    <div className={compact ? 'glass-scrollbar min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto p-3' : 'mx-auto w-full max-w-5xl space-y-6 p-5 sm:p-7'}>
    {!compact && <PanelHeader as="div" className="gap-2" actions={settings} nav={presentation === 'expanded' && onShrink ? { shrink: { onClick: onShrink, label: t('focus.shrink') } } : undefined}><h1 className="truncate text-2xl font-semibold">{t('focus.title')}</h1></PanelHeader>}
    <Surface as="section" tone="sheet" className={compact ? 'glass-subtle flex flex-col items-center gap-4 rounded-2xl p-4' : 'glass-subtle flex flex-col items-center gap-6 rounded-2xl p-8'}>
      <div className={compact ? 'relative grid size-[180px] place-items-center' : 'relative grid size-[240px] place-items-center'}>
        <svg width={ring} height={ring} viewBox={`0 0 ${ring} ${ring}`} aria-hidden="true">
          <circle cx={center} cy={center} r={radius} fill="none" stroke="var(--glass-hover)" strokeWidth={compact ? 10 : 12} />
          <circle cx={center} cy={center} r={radius} fill="none" stroke={resting ? 'var(--success)' : 'var(--primary)'} strokeWidth={compact ? 10 : 12} strokeLinecap="round" strokeDasharray={circumference} strokeDashoffset={circumference * (1 - progress)} transform={`rotate(-90 ${center} ${center})`} />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <p data-testid="focus-remaining" className={compact ? 'text-[32px] font-semibold tabular-nums' : 'text-[40px] font-semibold tabular-nums'}>{remainingLabel}</p>
          <p role="status" className={compact ? 'text-xs text-muted-foreground' : 'text-sm text-muted-foreground'}>{phaseLabel(state.phase)}</p>
          <p className={compact ? 'max-w-[150px] truncate text-xs' : 'max-w-[320px] truncate text-[13px]'}>{state.taskTitle || t('focus.free')}</p>
        </div>
      </div>
      <div className={compact ? 'flex flex-wrap items-center justify-center gap-3' : 'flex items-center gap-3'}>
        {state.phase === 'idle' && <Button type="button" className="size-11 rounded-full" aria-label={t('focus.start')} onClick={() => { askNotification(); dispatch({ type: 'START', taskId: state.taskId, taskTitle: state.taskTitle, now: Date.now() }); }}><Play className="size-5" strokeWidth={1.75} /></Button>}
        {state.phase === 'focusing' && <Button type="button" className="size-11 rounded-full" aria-label={t('focus.pause')} onClick={() => dispatch({ type: 'PAUSE', now: Date.now() })}><Pause className="size-5" strokeWidth={1.75} /></Button>}
        {state.phase === 'focusPaused' && <Button type="button" className="size-11 rounded-full" aria-label={t('focus.resumeFocus')} onClick={() => dispatch({ type: 'RESUME', now: Date.now() })}><Play className="size-5" strokeWidth={1.75} /></Button>}
        {state.phase === 'breakReady' && <Button type="button" className="size-11 rounded-full" aria-label={t('focus.startBreak')} onClick={() => dispatch({ type: 'RESUME', now: Date.now() })}><Play className="size-5" strokeWidth={1.75} /></Button>}
        {(state.phase === 'breaking') && <Button type="button" className="size-11 rounded-full" aria-label={t('focus.pauseBreak')} onClick={() => dispatch({ type: 'PAUSE', now: Date.now() })}><Pause className="size-5" strokeWidth={1.75} /></Button>}
        {state.phase === 'breakPaused' && <Button type="button" className="size-11 rounded-full" aria-label={t('focus.resumeBreak')} onClick={() => dispatch({ type: 'RESUME', now: Date.now() })}><Play className="size-5" strokeWidth={1.75} /></Button>}
        {(state.phase === 'focusing' || state.phase === 'focusPaused') && <Button type="button" variant="secondary" onClick={() => dispatch({ type: 'STOP_EARLY', now: Date.now() })}><Square className="size-4" strokeWidth={1.75} />{t('focus.endAndLog')}</Button>}
        {(state.phase === 'breaking' || state.phase === 'breakPaused' || state.phase === 'breakReady') && <Button type="button" variant="secondary" onClick={() => dispatch({ type: 'SKIP_BREAK' })}><SkipForward className="size-4" strokeWidth={1.75} />{t('focus.skipBreak')}</Button>}
      </div>
    </Surface>
    <section className={compact ? 'grid grid-cols-2 gap-3' : 'grid grid-cols-2 gap-4'}>
      <Surface as="article" tone="subtle" className="rounded-xl p-4">
        <p className="text-xs text-muted-foreground">{t('focus.today')}</p>
        <p className="text-2xl font-semibold tabular-nums">{todayMinutes}</p>
        <p className="text-xs text-muted-foreground">{t('focus.pomodoros', { count: todayCount })}</p>
      </Surface>
      <Surface as="article" tone="subtle" className="rounded-xl p-4">
        <p className="text-xs text-muted-foreground">{t('focus.last7Days')}</p>
        <div className="mt-2 flex h-16 items-end gap-1.5">
          {minutes.map((value, index) => <span key={days[index]} className={cn('flex-1 rounded-sm', value ? days[index] === today ? 'bg-[var(--primary)]' : 'bg-[var(--primary)]/80' : 'h-1 bg-[var(--glass-hover)]')} style={value ? { height: `${Math.max(4, Math.round(value / peak * 64))}px` } : undefined} />)}
        </div>
        <div className="mt-1 flex gap-1.5">
          {weekdayIds.map((day) => <span key={day} title={t(`weekday.${day}.full`)} className="flex-1 whitespace-nowrap text-center text-[10px] text-muted-foreground">{compact ? t(`weekday.${day}.narrow`) : t(`weekday.${day}.short`)}</span>)}
        </div>
      </Surface>
    </section>
    <Surface as="section" tone="sheet" className="divide-y divide-[var(--glass-divider)] rounded-2xl">
      {sessions.isLoading && <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t('shared.loadingTasks')}</p>}
      {sessions.error && <p role="alert" className="px-4 py-8 text-center text-sm text-destructive">{sessions.error.message}</p>}
      {!sessions.isLoading && !sessions.error && !rows.length && <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t('focus.empty')}</p>}
      {rows.map((session) => <div key={session.id} className={cn('flex items-center gap-2 px-3 text-sm', compact ? 'min-h-12 py-2' : 'h-12 gap-3 px-4')}>
        <span className={cn('min-w-0 flex-1 truncate', !session.taskId && 'text-muted-foreground')}>{session.kind === 'break' ? t('focus.break') : session.taskId ? titles.get(session.taskId) ?? t('focus.free') : t('focus.free')}</span>
        <time className="shrink-0 tabular-nums text-muted-foreground">{formatTime(session.startedAt)}-{formatTime(session.endedAt)}</time>
        <span className="shrink-0">{t('focus.sessionMinutes', { count: session.durationMinutes })}{!session.completed && <span className="ml-2 text-xs text-[var(--warning)]">{t('focus.interrupted')}</span>}</span>
      </div>)}
    </Surface>
    </div>
  </div>;
}
