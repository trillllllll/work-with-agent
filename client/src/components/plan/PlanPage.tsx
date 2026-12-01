import { GroupedFilterMenu } from '@/components/ui/filter-menu.js';
import { Surface } from '@/components/ui/surface.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { useTranslation } from 'react-i18next';
import { usePageContext } from '@/lib/assistant-context.js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DndContext, DragOverlay, MouseSensor, TouchSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent, type DragMoveEvent, type DragStartEvent, type DragOverEvent, type CollisionDetection } from '@dnd-kit/core';
import type { Tag, Task, Topic } from '@/lib/api.js';
import { useMediaQuery } from '@/hooks/useMediaQuery.js';
import { useLocalDate, useTasks } from '@/hooks/useTodo.js';
import { addDays, addMinutes, eachDate, formatTime, isOverdue, layoutTimed, localDateTime, minutesBetween, minutesOf, occursOn, rangeOf, resizeSchedule, scheduleDateKey, scheduleLabel, shiftMonth, type SchedulePatch, type TimedBlock } from '@/lib/schedule.js';
import { intlLocale } from '@/i18n/index.js';
import { cn } from '@/lib/utils.js';
import { Button } from '@/components/ui/button.js';
import { Tooltip } from '@/components/ui/tooltip.js';
import { Input } from '@/components/ui/input.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import { ScheduleFields, scheduleError, type ScheduleValue } from '@/components/tasks/ScheduleFields.js';
import { keepSchedulePickerOpen } from '@/components/tasks/SchedulePickers.js';
import { isCompositionKey, localDate } from '@/lib/todo.js';
import type { PlanTimeBand } from '@/lib/api.js';
import { isoWeekday, planTimeline, planTimelineMinWidth, resolveTimeBandSegments, PLAN_HOUR_HEIGHT } from '@/lib/plan-time-bands.js';
import { TimeBandLayer } from './TimeBandLayer.js';
import { TimeBandDialog, TimeBandLoadError } from './TimeBandDialog.js';
import { usePlanTimeBands } from './usePlanTimeBands.js';
import { ChevronLeft, ChevronRight, Ellipsis, Plus } from 'lucide-react';
import { Badge } from '@/components/ui/badge.js';
import { oldestOverdue, planAgenda, planFocus } from '@/lib/plan-focus.js';
import './plan-hierarchy.css';
import { laneCap, layoutLanes, type LaneMore } from '@/lib/plan-layout.js';
import { clampPlanDragOverlay, createPlanCollisionDetection, createPlanDragSession, formatPlanDay, planActivatorPoint, planAutoScroll, planDropCandidate, planDropCandidateKey, planFinalDropCandidate, planLaneSource, startPlanDragSession, trackPlanDragIntent, weekdayIdOf, type PlanDropCandidate, type PlanLaneDrop, type PlanLaneSource } from '@/lib/plan-drag.js';
import { loadPlanLaneOrders, movePlanLaneOrder, planLaneOrderLimit, savePlanLaneOrder, type PlanLaneOrders } from '@/lib/plan-lane-order.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { ActionMenu, ActionMenuItem } from '@/components/ui/action-menu.js';
import { DropdownMenuCheckboxItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu.js';
import { MobilePlanDock, MobilePlanNotice, MobilePlanTraySheet } from './MobilePlanTray.js';
import { addStagedTask, mobileTrayTasks, stagedDropAcknowledged } from '@/lib/plan-staging.js';

const narrowOverlayModifiers = [clampPlanDragOverlay];
// dnd-kit sizes the overlay to the dragged node; a 54px phone month bar would stack the date preview one glyph per line.
const narrowOverlayStyle: CSSProperties = { width: 'max-content', height: 'auto' };
const stagedOverlayStyle: CSSProperties = { ...narrowOverlayStyle, pointerEvents: 'none' };

// Staged cards may only land on visible calendar targets, never a clipped slot under
// the dock, shell chrome or another panel. The canonical collision rank/patch stays shared.
type PlanPoint = { x: number; y: number };
function stagedDropArea(point: PlanPoint | null, root: HTMLElement | null) {
  const area = point && document.elementFromPoint(point.x, point.y)?.closest('[data-testid="timeline-scroll"],.plan-grid-head,[data-testid="month-horizontal-scroll"]');
  return area && root?.contains(area) ? area : null;
}
function stagedTarget(id: string) { return /^(?:slot|dayhead|allday|cell):/.test(id); }
function stagedReleaseMatches(root: HTMLElement | null, point: PlanPoint | null, id: string) {
  const area = stagedDropArea(point, root);
  if (!point || !area || !stagedTarget(id)) return false;
  const target = Array.from(area.querySelectorAll<HTMLElement>('[data-drop-id]')).find(node => node.dataset.dropId === id);
  const rect = target?.getBoundingClientRect();
  return Boolean(rect && point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom);
}

type PlanScrollSnapshot = { node: Element; top: number; left: number }[];
function capturePlanScroll(root: HTMLElement | null): PlanScrollSnapshot {
  if (!root) return [];
  const nodes: Element[] = Array.from(root.querySelectorAll('[data-testid="timeline-scroll"],[data-testid="calendar-horizontal-scroll"],[data-testid="month-horizontal-scroll"]'));
  const main = root.closest('main');
  if (main) nodes.push(main);
  return nodes.map(node => ({ node, top: node.scrollTop, left: node.scrollLeft }));
}
function restorePlanScroll(snapshot: PlanScrollSnapshot) {
  for (const { node, top, left } of snapshot) if (node.isConnected) { node.scrollTop = top; node.scrollLeft = left; }
}

type Mode = 'day' | 'week' | 'month';
function readPlanMode(): Mode {
  const stored = localStorage.getItem('dovun.plan.mode');
  return stored === 'day' || stored === 'week' || stored === 'month' ? stored : 'week';
}
type Props = {
  topics: Topic[]; tags: Tag[];
  onOpen: (id: string) => void;
  onToggle: (task: Task) => Promise<Task | undefined> | void;
  onSave: (task: Task, patch: SchedulePatch) => Promise<Task | undefined> | void;
  onCreate: (input: { title: string; topicId: string | null; parentId: null } & ScheduleValue) => Promise<unknown>;
  onDelete: (task: Task) => void; busy: boolean;
  /** 规划页是否作为可见页面显示；助手独立页或设置、回收站等页面覆盖时为 false。 */
  visible: boolean;
  detailOpen: boolean;
};
const hourHeight = PLAN_HOUR_HEIGHT;
const timelineHeight = hourHeight * 24;
const weekdayIds = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
function dateLabel(value: string, options: Intl.DateTimeFormatOptions) {
  const [year, month, day] = value.split('-').map(Number);
  return new Intl.DateTimeFormat(intlLocale(), options).format(new Date(year, month - 1, day));
}
function rangeLabel(mode: Mode, anchor: string, range: [string, string]) {
  return mode === 'day' ? `${dateLabel(anchor, { month: 'numeric', day: 'numeric' })} ${dateLabel(anchor, { weekday: 'short' })}` : mode === 'week' ? `${range[0]} — ${range[1]}` : dateLabel(anchor, { year: 'numeric', month: 'long' });
}
function DropTarget({ id, className, style, children }: { id: string; className?: string; style?: CSSProperties; children?: ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return <div ref={setNodeRef} data-drop-id={id} data-over={isOver ? '' : undefined} style={style} className={cn(className, isOver && 'bg-primary/10 outline-2 outline-primary/40')}>{children}</div>;
}
type LaneGroup = { groupKey: string; dateKey: string; startMin: number; endMin: number };
function DragTask({ task, instance, busy, staged, offset = 0, className, style, lane, laneCount, laneGroup, children }: { task: Task; instance: string; busy: boolean; staged?: boolean; offset?: number; className?: string; style?: CSSProperties; lane?: number; laneCount?: number; laneGroup?: LaneGroup; children: ReactNode }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: `${task.id}:${instance}`, data: { task, offset, laneGroup, staged }, disabled: busy });
  return <div ref={setNodeRef} style={{ ...style, touchAction: staged ? 'none' : 'manipulation' }} data-mobile-nav-ignore={staged || undefined} className={cn('plan-drag-source', className, isDragging && 'opacity-40')} {...listeners} {...attributes} data-dragging={isDragging || undefined} data-lane={lane} data-lane-count={laneCount}>{children}</div>;
}
function ResizeHandle({ task, edge, busy, onOpen }: { task: Task; onOpen: Props['onOpen']; edge: 'start' | 'end'; busy: boolean }) {
  const { t } = useTranslation('plan');
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: `${task.id}:resize:${edge}`, data: { task, edge }, disabled: busy });
  return <Button variant="plain" size="bare" type="button" ref={setNodeRef} {...attributes} {...listeners} data-mobile-nav-ignore data-dragging={isDragging || undefined} onPointerDown={(event) => { event.stopPropagation(); listeners?.onPointerDown?.(event); }} onMouseDown={(event) => { event.stopPropagation(); listeners?.onMouseDown?.(event); }} onTouchStart={(event) => { event.stopPropagation(); listeners?.onTouchStart?.(event); }} aria-label={t(edge === 'start' ? 'plan.resizeStart' : 'plan.resizeEnd', { title: task.title })} title={t('plan.resizeHint')} style={{ touchAction: 'none' }} onClick={(event) => { event.stopPropagation(); onOpen(task.id); }} className={cn('absolute inset-x-1 z-10 h-2 cursor-ns-resize rounded focus-visible:bg-primary/30', edge === 'start' ? 'top-0' : 'bottom-0')} />;
}
function Check({ task, busy, onToggle }: { task: Task; busy: boolean; onToggle: Props['onToggle'] }) {
  const { t } = useTranslation('plan');
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef({ task, onToggle });
  latest.current = { task, onToggle };
  // dnd-kit swallows every document click for 50ms after a drag ends (capture-phase stopPropagation),
  // so React's click-driven onChange can miss a real click on this checkbox while the native box still flips.
  // The native change event is not swallowed: toggle from it and snap the box back to the saved status.
  useEffect(() => {
    const node = input.current;
    if (!node) return;
    const change = () => {
      const { task: current, onToggle: toggle } = latest.current;
      node.checked = current.status === 'done';
      void Promise.resolve(toggle(current)).catch(() => undefined);
    };
    node.addEventListener('change', change);
    return () => node.removeEventListener('change', change);
  }, []);
  return <Checkbox ref={input} shape="round"  className="task-checkbox size-4 shrink-0 accent-primary" checked={task.status === 'done'} disabled={busy} aria-label={t(task.status === 'done' ? 'plan.reopenTask' : 'plan.completeTask', { title: task.title })} onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()} onTouchStart={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()} onChange={() => undefined} />;
}
function clock(min: number) {
  if (min >= 1440) return '24:00';
  const value = Math.max(0, Math.floor(min));
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}
function timedRange(block: TimedBlock) {
  return `${block.startsHere ? formatTime(block.task.scheduledStart!) : '00:00'}—${block.endsHere ? formatTime(block.task.scheduledEnd!) : '24:00'}`;
}
/** v2 focus marks on today's cards: the task in progress and the next one, from real schedules only. */
type FocusMarks = { currentId: string | null; nextId: string | null; nextInMinutes: number };
function TimedTask({ block, dateKey, busy, left, width, lane, laneCount, groupKey, groupSpan, groupTaskIds, laneDrop, detailOpen, focus, onOpen, onToggle, skipClick }: { block: TimedBlock; dateKey: string; busy: boolean; left: number; width: number; lane: number; laneCount: number; groupKey: string; groupSpan: { startMin: number; endMin: number }; groupTaskIds: string[]; laneDrop: PlanLaneDrop | null; detailOpen: boolean; focus: FocusMarks | null; onOpen: Props['onOpen']; onToggle: Props['onToggle']; skipClick: { current: boolean } }) {
  const { t } = useTranslation('plan');
  const task = block.task;
  const mark = focus?.currentId === task.id ? 'current' : focus?.nextId === task.id ? 'next' : undefined;
  const flag = mark === 'current' ? t('plan.inProgress') : mark === 'next' ? t('plan.nextIn', { count: focus!.nextInMinutes }) : '';
  const { setNodeRef: setDropRef } = useDroppable({ id: `lane:${dateKey}:${task.id}`, disabled: busy, data: { laneDrop: { groupKey, dateKey, taskId: task.id, groupTaskIds } } });
  const minutes = block.endMin - block.startMin;
  const tier = block.point ? 'point' : minutes <= 18 ? 'micro' : minutes <= 35 ? 'compact' : 'normal';
  const height = block.point ? 28 : Math.max(24, minutes / 60 * hourHeight - 2);
  const top = Math.min(block.startMin / 60 * hourHeight, timelineHeight - height);
  const offset = minutesBetween(task.scheduledStart!, addMinutes(`${dateKey}T00:00`, block.startMin));
  const range = timedRange(block);
  const title = <>{block.point && <span>● {formatTime(task.scheduledStart!)} </span>}{!block.startsHere && '↳ '}{task.title}</>;
  const blockTitle = t('plan.blockTitle', { title: task.title, schedule: scheduleLabel(task) });
  const dropping = laneDrop?.targetTaskId === task.id && laneDrop.groupKey === groupKey ? laneDrop : null;
  return <DragTask task={task} instance={dateKey} offset={offset} busy={busy} lane={lane} laneCount={laneCount} laneGroup={{ groupKey, dateKey, ...groupSpan }} className="plan-lane-card pointer-events-auto absolute z-[2]" style={{ top, height, left: `calc(${left * 100}% + 2px)`, width: `calc(${width * 100}% - 4px)` }}>
    <article ref={setDropRef} data-testid="task-block" data-task-id={task.id} data-date={dateKey} data-point={block.point} data-tier={tier} data-done={task.status === 'done' ? '' : undefined} data-focus={mark} data-lane-drop={dropping?.side} style={dropping ? { boxShadow: dropping.side === 'before' ? 'inset 0 3px 0 var(--primary)' : 'inset 0 -3px 0 var(--primary)' } : undefined} className={cn('plan-timed-task relative h-full overflow-hidden', block.point && 'flex items-center border-dashed')}>
      {!block.point && block.startsHere && <ResizeHandle task={task} edge="start" busy={busy} onOpen={onOpen} />}
      <Tooltip content={detailOpen ? null : blockTitle} side="bottom">
        <Button variant="row" size="bare" type="button" className="plan-task-open flex min-w-0 flex-col items-stretch text-left" aria-label={t('plan.openTask', { title: task.title })} onClick={() => { if (!skipClick.current) onOpen(task.id); }}>
          {/* v2: a tall card puts the flag above the title instead of the time range; a short one prefixes it to the title. */}
          {flag && tier === 'normal' && !block.point && <span className="plan-task-flag shrink-0">{flag}</span>}
          <span className={cn('plan-task-title min-w-0', tier === 'normal' && !block.point ? 'flex-1' : 'flex items-center')}>{flag && (tier !== 'normal' || block.point) && <span className="plan-task-flag">{flag} · </span>}{title}</span>
          {tier === 'normal' && !block.point && !flag && <span className="plan-timed-when shrink-0">{range}</span>}
        </Button>
      </Tooltip>
      {tier !== 'micro' && tier !== 'point' && (
        <label className="plan-task-check">
          <Check task={task} busy={busy} onToggle={onToggle} />
        </label>
      )}
      {!block.point && block.endsHere && <ResizeHandle task={task} edge="end" busy={busy} onOpen={onOpen} />}
    </article>
  </DragTask>;
}
function LaneMoreButton({ more, onOpen }: { more: LaneMore; onOpen: (button: HTMLButtonElement, taskIds: string[]) => void }) {
  const { t } = useTranslation('plan');
  const height = Math.max(24, (more.endMin - more.startMin) / 60 * hourHeight - 2);
  const top = Math.min(more.startMin / 60 * hourHeight, timelineHeight - height);
  const count = more.blocks.length;
  return <Button variant="plain" size="bare" type="button" data-testid="plan-lane-more" aria-haspopup="dialog" className="plan-lane-more pointer-events-auto absolute z-[3]" style={{ top, height, left: `calc(${more.left * 100}% + 2px)`, width: `calc(${more.width * 100}% - 4px)` }} aria-label={t('plan.laneMoreLabel', { count, start: clock(more.startMin), end: clock(more.endMin) })} title={more.blocks.map((block) => `${clock(block.startMin)}—${clock(block.endMin)} ${block.task.title}`).join('\n')} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => onOpen(event.currentTarget, more.blocks.map((block) => block.task.id))}>{t('plan.laneMore', { count })}</Button>;
}
/** Local 'YYYY-MM-DDTHH:mm', refreshed every 30s; the state only changes when the minute does. */
function useLocalNow() {
  const [now, setNow] = useState(localDateTime);
  useEffect(() => { const timer = window.setInterval(() => setNow(localDateTime()), 30000); return () => window.clearInterval(timer); }, []);
  return now;
}
function NowLine({ dateKey, today }: { dateKey: string; today: string }) {
  const { t } = useTranslation('plan');
  const now = useLocalNow();
  if (dateKey !== today) return null;
  const minutes = minutesOf(now);
  // v2 shows the time only; "now" stays available to assistive technology.
  return <div className="plan-now-line" style={{ top: minutes / 60 * hourHeight }}><span className="plan-now-label">{clock(minutes)}<span className="sr-only"> {t('plan.now')}</span></span></div>;
}
const allDayPreviewLimit = 2;
function Timeline({ days, tasks, today, busy, bands, allDayOpen, onAllDayOpen, detailOpen, focus, onOpen, onToggle, onCreate, activeTaskId, skipClick, manualOrders, laneDrop }: { days: string[]; tasks: Task[]; today: string; busy: boolean; bands: readonly PlanTimeBand[]; allDayOpen: boolean | null; onAllDayOpen: (open: boolean) => void; detailOpen: boolean; focus: FocusMarks; onOpen: Props['onOpen']; onToggle: Props['onToggle']; onCreate: (value: ScheduleValue) => void; activeTaskId: string | null; skipClick: { current: boolean }; manualOrders: PlanLaneOrders; laneDrop: PlanLaneDrop | null }) {
  const { t } = useTranslation('plan');
  const scroller = useRef<HTMLDivElement>(null);
  const calendar = useRef<HTMLDivElement>(null);
  const overlapOpener = useRef<HTMLButtonElement | null>(null);
  const openingTask = useRef(false);
  const [overlap, setOverlap] = useState<{ day: string; taskIds: string[] } | null>(null);
  const [laneCaps, setLaneCaps] = useState<Record<string, number>>({});
  const overlapTasks = overlap ? overlap.taskIds.flatMap((id) => { const task = tasks.find((item) => item.id === id); return task ? [task] : []; }) : [];
  const week = days.length === 7;
  // v2: in the week the today column is 1.8× as wide as the other days.
  const columns = `${planTimeline.hourGutter}px ${days.map((day) => week && day === today ? 'minmax(0, 1.8fr)' : 'minmax(0, 1fr)').join(' ')}`;
  const bandDays = new Set(days.filter((day) => resolveTimeBandSegments(bands, isoWeekday(day)).length > 0));
  const allDayByDay = new Map(days.map((day) => [day, tasks.filter((task) => !task.scheduledStart && task.dueDate === day)]));
  const hasAllDay = [...allDayByDay.values()].some((items) => items.length > 0);
  const allDayExpanded = allDayOpen ?? ![...allDayByDay.values()].some((items) => items.length > allDayPreviewLimit);
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = Math.max(0, minutesOf(localDateTime()) / 60 * hourHeight - 120); }, [days[0], days.length]);
  useLayoutEffect(() => {
    const root = calendar.current;
    if (!root) return;
    const measure = () => {
      const next: Record<string, number> = {};
      for (const lane of root.querySelectorAll<HTMLElement>('[data-testid="plan-task-lane"]')) {
        const day = lane.closest<HTMLElement>('[data-testid="time-band-day"]')?.dataset.date;
        if (day) next[day] = laneCap(lane.clientWidth);
      }
      setLaneCaps((prev) => Object.keys(next).some((day) => (prev[day] ?? laneCap(0)) !== next[day]) ? next : prev);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const lane of root.querySelectorAll<HTMLElement>('[data-testid="plan-task-lane"]')) observer.observe(lane);
    return () => observer.disconnect();
  }, [days[0], days.length]);
  return <><div ref={calendar} role="region" aria-label={t('plan.grid')} tabIndex={-1} data-testid="calendar-horizontal-scroll" data-plan-span={days.length > 1 ? 'week' : 'day'} className={cn('plan-calendar min-w-0 overflow-x-auto', days.length > 1 && 'plan-calendar-week')}><div style={{ minWidth: planTimelineMinWidth(days.length) }}>
    <div className="plan-grid-head grid" style={{ gridTemplateColumns: columns }}>
      <div className="min-h-0 self-start p-1 text-center text-[10px] text-muted-foreground">{hasAllDay ? <Button variant="row" size="bare" type="button" aria-expanded={allDayExpanded} aria-label={allDayExpanded ? t('plan.collapseAllDay') : t('plan.expandAllDay')} className="flex w-full flex-col items-center gap-0.5 rounded py-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]" onClick={() => onAllDayOpen(!allDayExpanded)}><span className="disclosure-chevron" data-open={allDayExpanded || undefined} aria-hidden="true" />{t('plan.allDay')}</Button> : t('plan.allDay')}</div>
      {days.map((day) => {
        const items = allDayByDay.get(day) ?? [];
        const visible = allDayExpanded ? items : items.slice(0, allDayPreviewLimit);
        const hidden = items.length - visible.length;
        // v2: today is marked by weight and size (see plan-hierarchy.css), not by a filled primary circle.
        return <div key={day} className="plan-day-column-head min-h-0 min-w-0 border-[var(--glass-divider)]" data-today={day === today || undefined}>
          <DropTarget id={`dayhead:${day}`} className="plan-day-heading p-1 text-center text-xs"><Button variant="row" size="bare" type="button" onClick={() => onCreate({ dueDate: day, scheduledStart: null, scheduledEnd: null })} aria-label={t('plan.addAllDay', { date: day })} aria-current={day === today ? 'date' : undefined} className="flex w-full items-center justify-center gap-2 rounded py-2"><span className="plan-day-weekday text-muted-foreground">{dateLabel(day, { weekday: 'short' })}</span><span className="plan-day-number inline-grid size-7 place-items-center rounded-full text-sm">{Number(day.slice(8))}</span></Button></DropTarget>
          <DropTarget id={`allday:${day}`} className={cn('min-h-12 space-y-1 p-1', allDayExpanded && 'max-h-36 overflow-y-auto')}>
            {visible.map((task) => <DragTask key={task.id} task={task} instance={`all:${day}`} busy={busy}><div className={cn('plan-allday-item flex items-center gap-1 rounded px-1 py-1 text-xs', task.status === 'done' && 'opacity-55 line-through')}><Check task={task} busy={busy} onToggle={onToggle} /><Button variant="row" size="bare" type="button" className="min-w-0 flex-1 truncate text-left" onClick={() => { if (!skipClick.current) onOpen(task.id); }}>{task.title}</Button></div></DragTask>)}
            {hidden > 0 && <Button variant="plain" size="bare" type="button" className="task-fold min-w-0" onClick={() => onAllDayOpen(true)}><span className="min-w-0 truncate">{t('plan.more', { count: hidden })}</span></Button>}
          </DropTarget>
        </div>;
      })}
    </div>
    <div ref={scroller} data-testid="timeline-scroll" className="max-h-[65vh] overflow-y-auto border-t border-[var(--glass-divider)]">
      <div className="plan-grid-body grid" style={{ gridTemplateColumns: columns, height: timelineHeight }}>
        <div>{Array.from({ length: 24 }, (_, hour) => <div key={hour} className="border-b border-[var(--glass-divider)] pr-1 text-right text-[10px] tabular-nums text-muted-foreground" style={{ height: hourHeight }}>{String(hour).padStart(2, '0')}:00</div>)}</div>
        {days.map((day) => {
          const banded = bandDays.has(day);
          const blocks = layoutTimed(tasks, day);
          const occupied = blocks.filter((block) => !block.point).map((block) => ({ start: block.startMin, end: block.endMin }));
          const { placed, mores } = layoutLanes(blocks, laneCaps[day] ?? laneCap(0), { pinnedTaskId: activeTaskId ?? undefined, manualOrders });
          // Minutes each lane group covers on this day; a horizontal drag inside them only reorders.
          const groupSpans = new Map<string, { startMin: number; endMin: number }>();
          for (const item of placed) {
            const end = item.block.point ? item.block.startMin + 28 / hourHeight * 60 : item.block.endMin;
            const span = groupSpans.get(item.groupKey);
            groupSpans.set(item.groupKey, span ? { startMin: Math.min(span.startMin, item.block.startMin), endMin: Math.max(span.endMin, end) } : { startMin: item.block.startMin, endMin: end });
          }
          return <div key={day} data-testid="time-band-day" data-date={day} data-today={day === today || undefined} className="relative isolate border-[var(--glass-divider)]">
            <TimeBandLayer bands={bands} dateKey={day} occupied={occupied} />
            {Array.from({ length: 48 }, (_, index) => {
              const start = addMinutes(`${day}T00:00`, index * 30);
              const id = `slot:${day}:${start.slice(11, 13)}:${start.slice(14, 16)}`;
              return <DropTarget key={id} id={id} className="absolute inset-x-0 z-[1]" style={{ top: index * hourHeight / 2, height: hourHeight / 2 }}><Button variant="row" size="bare" type="button" disabled={busy} aria-label={t('plan.addAt', { when: start.replace('T', ' ') })} className="h-full w-full bg-transparent hover:bg-primary/5 focus-visible:bg-primary/10" onClick={() => onCreate({ dueDate: day, scheduledStart: start, scheduledEnd: addMinutes(start, 60) })} /></DropTarget>;
            })}
            {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="pointer-events-none absolute inset-x-0 z-[1] border-b border-[var(--glass-divider)]" style={{ top: hour * hourHeight, height: hourHeight }} />)}
            <div data-testid="plan-task-lane" className="pointer-events-none absolute inset-y-0 right-0 z-[2]" style={{ left: banded && !week ? 'var(--plan-context-inset, 20px)' : 0 }}>
              {placed.map((item) => <TimedTask key={item.block.id} block={item.block} dateKey={day} left={item.left} width={item.width} lane={item.lane} laneCount={item.laneCount} groupKey={item.groupKey} groupSpan={groupSpans.get(item.groupKey)!} groupTaskIds={item.groupTaskIds} laneDrop={laneDrop} detailOpen={detailOpen} focus={day === today ? focus : null} busy={busy} onOpen={onOpen} onToggle={onToggle} skipClick={skipClick} />)}
              {mores.map((more) => <LaneMoreButton key={more.id} more={more} onOpen={(button, taskIds) => { overlapOpener.current = button; openingTask.current = false; setOverlap({ day, taskIds }); }} />)}
            </div>
            <NowLine dateKey={day} today={today} />
          </div>;
        })}
      </div>
    </div>
  </div></div>
    <Dialog open={Boolean(overlap)} onOpenChange={(open) => { if (!open) setOverlap(null); }}><DialogContent surface="glass" onCloseAutoFocus={(event) => { if (openingTask.current) return; event.preventDefault(); (overlapOpener.current?.isConnected ? overlapOpener.current : calendar.current)?.focus({ preventScroll: true }); }}><DialogHeader><DialogTitle>{t('plan.overlapTitle')}</DialogTitle><DialogDescription>{t('plan.overlapDescription', { day: overlap?.day ?? '' })}</DialogDescription></DialogHeader><div className="max-h-[60vh] space-y-2 overflow-y-auto">{overlapTasks.length ? overlapTasks.map((task) => <div key={task.id} className="flex items-start gap-3 rounded-lg border border-[var(--glass-divider)] p-3"><Check task={task} busy={busy} onToggle={onToggle} /><Button variant="row" size="bare" type="button" className="min-w-0 flex-1 text-left" onClick={() => { openingTask.current = true; setOverlap(null); onOpen(task.id); }}><span className="block break-words text-sm">{task.title}</span><span className="text-xs text-muted-foreground">{scheduleLabel(task)}</span></Button></div>) : <p className="text-sm text-muted-foreground">{t('plan.overlapEmpty')}</p>}</div></DialogContent></Dialog>
  </>;
}
function CreateScheduledTask({ initial, topics, onClose, onCreate }: { initial: ScheduleValue; topics: Topic[]; onClose: () => void; onCreate: Props['onCreate'] }) {
  const { t } = useTranslation('plan');
  const [value, setValue] = useState(initial);
  const [title, setTitle] = useState('');
  const [topicId, setTopicId] = useState('');
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const composing = useRef(false);
  return <Dialog open onOpenChange={(open) => { if (!open && !lock.current) onClose(); }}><DialogContent surface="glass" className="max-h-[90dvh] overflow-y-auto" onPointerDownOutside={keepSchedulePickerOpen} onInteractOutside={keepSchedulePickerOpen} onFocusOutside={keepSchedulePickerOpen}><DialogHeader><DialogTitle>{t('plan.createTitle')}</DialogTitle><DialogDescription>{t('plan.createDescription')}</DialogDescription></DialogHeader>
    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (lock.current || composing.current || !title.trim() || scheduleError(value)) return; lock.current = true; setSaving(true); void onCreate({ title: title.trim(), topicId: topicId || null, parentId: null, ...value }).then(onClose).catch(() => undefined).finally(() => { lock.current = false; setSaving(false); }); }}>
      <Input aria-label={t('plan.taskTitle')} autoFocus value={title} disabled={saving} onChange={(event) => setTitle(event.target.value)} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={(event) => { if (event.key === 'Enter' && (composing.current || isCompositionKey(event.nativeEvent))) event.preventDefault(); }} />
      <label className="block text-sm">{t('plan.list')}<NativeSelect aria-label={t('plan.list')} className="glass-control mt-1 h-9 w-full rounded px-2" value={topicId} disabled={saving} onChange={(event) => setTopicId(event.target.value)}><option value="">{t('plan.inbox')}</option>{topics.filter((topic) => !topic.archivedAt).map((topic) => <option key={topic.id} value={topic.id}>{topic.name}</option>)}</NativeSelect></label>
      <ScheduleFields value={value} onChange={setValue} disabled={saving} />
      <div className="flex justify-end gap-2"><Button type="button" variant="ghost" disabled={saving} onClick={onClose}>{t('shared.cancel')}</Button><Button type="submit" disabled={saving || !title.trim() || Boolean(scheduleError(value))}>{saving ? t('plan.creating') : t('plan.create')}</Button></div>
    </form>
  </DialogContent></Dialog>;
}

/**
 * v2 phone day view (page-visual-hierarchy-v2 PlanAgenda): a list of the day's real tasks.
 * Rows open the task; moving and resizing stay in the time grid this list switches to.
 */
function PlanAgendaList({ tasks, day, today, now, focus, label, onOpen, onShowGrid }: { tasks: Task[]; day: string; today: string; now: string; focus: FocusMarks; label: string; onOpen: (id: string) => void; onShowGrid: () => void }) {
  const { t } = useTranslation('plan');
  const agenda = planAgenda(tasks, day);
  const marks = day === today ? focus : null;
  const empty = !agenda.allDay.length && !agenda.timed.length;
  return <>
    <Surface tone="sheet" className="workspace-rows plan-agenda" data-testid="plan-agenda" aria-label={t('plan.agendaLabel', { date: label })} role="region">
      {empty && <p className="plan-agenda-empty">{t('plan.agendaEmpty')}</p>}
      {agenda.allDay.map((task) => <Button key={task.id} type="button" variant="row" size="bare" className="workspace-row plan-agenda-row" data-done={task.status === 'done' || undefined} aria-label={t('plan.openTask', { title: task.title })} onClick={() => onOpen(task.id)}>
        <span className="plan-agenda-time">{t('plan.agendaAllDay')}</span>
        <span className="plan-agenda-body"><span className="plan-agenda-title">{task.title}</span></span>
      </Button>)}
      {agenda.timed.map(({ task, continued }) => {
        const current = marks?.currentId === task.id;
        const next = marks?.nextId === task.id;
        const end = task.scheduledEnd ? formatTime(task.scheduledEnd) : null;
        const meta = current && end ? t('plan.agendaCurrent', { end }) : next && end ? t('plan.agendaNextIn', { count: marks!.nextInMinutes, end }) : end ? t('plan.agendaUntil', { end }) : null;
        return <div key={task.id} className="contents">
          {next && <div className="plan-agenda-now" data-testid="plan-agenda-now">{t('plan.agendaNow', { time: formatTime(now) })}</div>}
          <Button type="button" variant="row" size="bare" className="workspace-row plan-agenda-row" data-done={task.status === 'done' || undefined} data-next={next || undefined} data-current={current || undefined} aria-label={t('plan.openTask', { title: task.title })} onClick={() => onOpen(task.id)}>
            <span className="plan-agenda-time">{continued ? t('plan.agendaContinued') : formatTime(task.scheduledStart!)}</span>
            <span className="plan-agenda-body">
              <span className="plan-agenda-title">{task.title}</span>
              {meta && <span className="plan-agenda-meta">{meta}</span>}
            </span>
            {next && <Badge className="shrink-0">{t('plan.agendaNext')}</Badge>}
            {current && <Badge variant="secondary" className="shrink-0">{t('plan.inProgress')}</Badge>}
          </Button>
        </div>;
      })}
    </Surface>
    <Button type="button" variant="ghost" size="sm" className="plan-agenda-grid text-muted-foreground" onClick={onShowGrid}>{t('plan.openDayGrid')}<ChevronRight /></Button>
  </>;
}

export function PlanPage({ topics, onOpen, onToggle, onSave, onCreate, busy, visible, detailOpen }: Props) {
  const { t } = useTranslation('plan');
  const today = useLocalDate();
  const timeBands = usePlanTimeBands();
  const [mode, setMode] = useState<Mode>(readPlanMode);
  const chooseMode = (next: Mode) => { setMode(next); localStorage.setItem('dovun.plan.mode', next); };
  // 日期只属于本次浏览：每次进入规划都从本地当天开始，只保留日、周、月偏好。
  // 停留本页（含打开任务详情、助手侧栏）时翻日期照常，不会跳回今天。
  const [anchor, setAnchor] = useState(today);
  const chooseAnchor = (next: string) => setAnchor(next);
  const wasVisible = useRef(visible);
  useLayoutEffect(() => {
    if (visible && !wasVisible.current) setAnchor(localDate());
    wasVisible.current = visible;
  }, [visible]);
  useEffect(() => { localStorage.removeItem('dovun.plan.anchor'); }, []);
  const [showCompleted, setShowCompleted] = useState(() => localStorage.getItem('dovun.plan.showCompleted') === 'true');
  const [showBands, setShowBands] = useState(() => localStorage.getItem('dovun.plan.showBands') !== 'false');
  const [trayOpen, setTrayOpen] = useState(false); // Desktop tray retains its existing behavior.
  const [mobileTrayOpen, setMobileTrayOpen] = useState(false);
  const [stagedIds, setStagedIds] = useState<string[]>([]);
  const [dockHidden, setDockHidden] = useState(false);
  const planRoot = useRef<HTMLDivElement>(null);
  const mobileEntry = useRef<HTMLButtonElement>(null);
  const dockLayoutScroll = useRef<PlanScrollSnapshot | null>(null);
  const stagedDragScroll = useRef<PlanScrollSnapshot>([]);
  const stagedRelease = useRef<PlanPoint | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [bandsOpen, setBandsOpen] = useState(false);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const [pickingDate, setPickingDate] = useState(false);
  const [dateDraft, setDateDraft] = useState(anchor);
  const [allDayOpen, setAllDayOpen] = useState<boolean | null>(() => {
    const stored = localStorage.getItem('dovun.plan.allDayOpen');
    return stored === 'true' ? true : stored === 'false' ? false : null;
  });
  const [trayFilter, setTrayFilter] = useState('unplanned');
  const [search, setSearch] = useState('');
  const [dragging, setDragging] = useState<Task | null>(null);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [manualOrders, setManualOrders] = useState<PlanLaneOrders>(loadPlanLaneOrders);
  const [laneDrop, setLaneDrop] = useState<PlanLaneDrop | null>(null);
  const [preview, setPreview] = useState<{ task: Task; patch: SchedulePatch } | null>(null);
  const [creating, setCreating] = useState<ScheduleValue | null>(null);
  // Intent and source group are frozen per drag; collision detection updates intent so it matches the same frame's handlers.
  const dragSession = useRef(createPlanDragSession());
  const collisionDetection = useMemo<CollisionDetection>(() => {
    const base = createPlanCollisionDetection((pointer) => trackPlanDragIntent(dragSession.current, pointer), () => dragSession.current.source);
    return args => {
      if (!args.active.data.current?.staged) return base(args);
      const area = stagedDropArea(args.pointerCoordinates, planRoot.current);
      return area ? base({ ...args, droppableContainers: args.droppableContainers.filter(target =>
        stagedTarget(String(target.id)) && target.node.current && area.contains(target.node.current)) }) : [];
    };
  }, []);
  const previewRef = useRef(preview);
  const candidateRef = useRef<PlanDropCandidate | null>(null);
  const dragData = useRef<{ task: Task; edge?: 'start' | 'end'; offset?: number; source?: PlanLaneSource | null; staged?: boolean } | null>(null);
  const skipClick = useRef(false);
  const savedTouchAction = useRef<string | null>(null);
  const narrow = useMediaQuery('(max-width: 639px)');
  // Capture the real release before dnd-kit handles it. This rejects a release outside
  // the visible/highlighted grid even when a sensor's last collision frame is stale.
  useEffect(() => {
    const release = (event: TouchEvent | MouseEvent) => {
      if (!dragData.current?.staged) return;
      const touch = 'changedTouches' in event ? event.changedTouches[0] : event;
      stagedRelease.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
    };
    window.addEventListener('touchend', release, true);
    window.addEventListener('mouseup', release, true);
    return () => { window.removeEventListener('touchend', release, true); window.removeEventListener('mouseup', release, true); };
  }, []);
  // Phone day view: the v2 agenda list by default; the time grid (drag, resize) stays one switch away.
  const [dayGrid, setDayGrid] = useState(() => localStorage.getItem('dovun.plan.phoneDayGrid') === 'true');
  const chooseDayGrid = (next: boolean) => { clearDrag(); setDayGrid(next); localStorage.setItem('dovun.plan.phoneDayGrid', String(next)); };
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const range = rangeOf(mode, anchor);
  const span = t(mode === 'day' ? 'plan.spanDay' : mode === 'week' ? 'plan.spanWeek' : 'plan.spanMonth');
  const headerTitle = mode === 'day'
    ? `${dateLabel(anchor, { month: 'numeric', day: 'numeric' })} · ${dateLabel(anchor, { weekday: 'short' })}`
    : mode === 'week' ? rangeLabel('week', anchor, range) : dateLabel(anchor, { year: 'numeric', month: 'long' });
  const addAtAnchor = () => {
    const start = `${anchor}T${localDateTime().split('T')[1]}`;
    setCreating({ dueDate: anchor, scheduledStart: start, scheduledEnd: addMinutes(start, 60) });
  };
  usePageContext('plan', { label: t('plan.contextLabel', { span, from: range[0], to: range[1] }), taskFilter: { status: showCompleted ? 'all' : 'open', scheduledFrom: range[0], scheduledTo: range[1] }, pageState: { layout: mode, dateFrom: range[0], dateTo: range[1], anchor, showCompleted } });
  const planned = useTasks({ status: showCompleted ? 'all' : 'open', scheduledFrom: range[0], scheduledTo: range[1] });
  const trayQuery = useTasks({ status: 'open', sort: 'date' });
  const tasks = (planned.data ?? []).map((task) => preview?.task.id === task.id ? { ...task, ...preview.patch } : task);
  const tray = useMemo(() => (trayQuery.data ?? []).filter((task) => (trayFilter === 'all' || (trayFilter === 'unplanned' ? !scheduleDateKey(task) : Boolean(scheduleDateKey(task)))) && task.title.toLocaleLowerCase().includes(search.toLocaleLowerCase())).sort((a, b) => Number(isOverdue(b, today)) - Number(isOverdue(a, today)) || (scheduleDateKey(a) ?? '').localeCompare(scheduleDateKey(b) ?? '') || a.id.localeCompare(b.id)), [trayQuery.data, trayFilter, search, today]);
  // v2 focus line and notice: derived from the open tasks the tray already loads, so no extra request.
  const now = useLocalNow();
  const focus = useMemo(() => planFocus(trayQuery.data ?? [], now), [trayQuery.data, now]);
  const overdue = useMemo(() => oldestOverdue(trayQuery.data ?? [], today), [trayQuery.data, today]);
  const focusMarks = useMemo<FocusMarks>(() => ({ currentId: focus.current?.id ?? null, nextId: focus.next?.id ?? null, nextInMinutes: focus.nextInMinutes }), [focus]);
  const unplannedCount = (trayQuery.data ?? []).filter((task) => !scheduleDateKey(task)).length;
  const mobileTasks = useMemo(() => mobileTrayTasks(trayQuery.data ?? [], today), [trayQuery.data, today]);
  // IDs (not stale task copies) are staged. A conflict refresh supplies the latest
  // revision/fields to the next deliberate drop. Tasks deleted or completed elsewhere
  // are no longer draggable; the shared task query is the authority for availability.
  const stagedTasks = useMemo(() => stagedIds.flatMap(id => {
    const task = trayQuery.data?.find(item => item.id === id && item.status !== 'done');
    return task ? [task] : [];
  }), [stagedIds, trayQuery.data]);
  const dockVisible = narrow && visible && !dockHidden && stagedTasks.length > 0;
  const dockRows = Math.min(3, stagedTasks.length);
  const positionKey = useRef('');
  positionKey.current = `${mode}:${anchor}:${dayGrid}`;
  const rememberLayoutScroll = () => { dockLayoutScroll.current = capturePlanScroll(planRoot.current); };
  const closeMobileTray = () => setMobileTrayOpen(false);
  const openMobileTray = () => setMobileTrayOpen(true);
  const hideDock = () => {
    rememberLayoutScroll();
    setDockHidden(true);
    mobileEntry.current?.focus({ preventScroll: true });
  };
  const restoreDock = () => { rememberLayoutScroll(); setDockHidden(false); closeMobileTray(); };
  const removeStaged = (id: string) => { rememberLayoutScroll(); setStagedIds(current => current.filter(item => item !== id)); };
  useLayoutEffect(() => {
    if (!dockLayoutScroll.current) return;
    restorePlanScroll(dockLayoutScroll.current);
    dockLayoutScroll.current = null;
  });
  // A breakpoint/navigation change closes only the mobile sheet, never the staged IDs.
  useEffect(() => { if (!narrow || !visible) setMobileTrayOpen(false); }, [narrow, visible]);
  const navLabel = mode === 'week' ? t('plan.weekRange', { from: dateLabel(range[0], { month: 'short', day: 'numeric' }), to: range[0].slice(0, 7) === range[1].slice(0, 7) ? dateLabel(range[1], { day: 'numeric' }) : dateLabel(range[1], { month: 'short', day: 'numeric' }) })
    : mode === 'day' ? `${dateLabel(anchor, { month: 'short', day: 'numeric' })} ${dateLabel(anchor, { weekday: 'short' })}` : headerTitle;
  const disabled = busy || saving;
  const phoneDay = narrow && mode === 'day';
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
  );
  const clearDrag = () => {
    setDragging(null); setActiveTaskId(null); setLaneDrop(null); setPreview(null); previewRef.current = null; candidateRef.current = null; dragData.current = null; dragSession.current = createPlanDragSession();
    if (savedTouchAction.current !== null) { document.body.style.touchAction = savedTouchAction.current; savedTouchAction.current = null; }
  };
  const save = async (task: Task, patch: SchedulePatch) => {
    if (saveLock.current) return;
    saveLock.current = true; setSaving(true);
    try { return await onSave(task, patch); } catch { /* Shared writer displays errors and refreshes version conflicts. */ return undefined; }
    finally { saveLock.current = false; setSaving(false); }
  };
  const onDragStart = (event: DragStartEvent) => {
    // Mouse drags: dnd-kit already swallows the click that follows the drop. Only a touch drag needs the 400ms guard and must stop native panning.
    if (typeof TouchEvent !== 'undefined' && event.activatorEvent instanceof TouchEvent) {
      skipClick.current = true;
      if (savedTouchAction.current === null) { savedTouchAction.current = document.body.style.touchAction; document.body.style.touchAction = 'none'; }
    }
    const data = event.active.data.current;
    stagedRelease.current = null;
    stagedDragScroll.current = data?.staged ? capturePlanScroll(planRoot.current) : [];
    const source = planLaneSource(data);
    startPlanDragSession(dragSession.current, planActivatorPoint(event.activatorEvent), source);
    candidateRef.current = null;
    dragData.current = data ? { task: data.task, edge: data.edge, offset: data.offset, source, staged: data.staged } : null;
    setDragging(data?.edge ? null : data?.task ?? null);
    setActiveTaskId(data?.task?.id ?? null);
  };
  /** Show one canonical candidate; skip state updates while it is unchanged so the grid does not re-render every pointer move. */
  const showCandidate = (event: DragMoveEvent | DragOverEvent) => {
    const data = dragData.current;
    if (!data || data.edge) return;
    const next = planDropCandidate(event, dragSession.current.horizontal, data);
    if (planDropCandidateKey(next) === planDropCandidateKey(candidateRef.current)) return;
    candidateRef.current = next;
    setLaneDrop(next?.kind === 'lane' ? next.drop : null);
    setPreview(next?.kind === 'move' ? { task: data.task, patch: next.patch } : null);
  };
  const onDragMove = (event: DragMoveEvent) => {
    const data = dragData.current;
    if (!data?.edge) { showCandidate(event); return; }
    const patch = resizeSchedule(data.task, data.edge, event.delta.y / hourHeight * 60);
    previewRef.current = patch ? { task: data.task, patch } : null;
    setPreview(previewRef.current);
  };
  const onDragEnd = (event: DragEndEvent) => {
    const data = dragData.current;
    const stageScroll = stagedDragScroll.current;
    const releaseValid = !data?.staged || (event.over && stagedReleaseMatches(planRoot.current, stagedRelease.current, String(event.over.id)));
    const final = data?.edge || !releaseValid ? null : planFinalDropCandidate(event, dragSession.current.horizontal, data, candidateRef.current);
    const reorder = final?.kind === 'lane' ? final.drop : null;
    const patch = data?.edge ? previewRef.current?.patch : final?.kind === 'move' ? final.patch : null;
    clearDrag();
    window.setTimeout(() => { skipClick.current = false; }, 400);
    if (reorder && !disabled) {
      const current = manualOrders[reorder.groupKey] ?? reorder.taskIds;
      const next = movePlanLaneOrder(current, reorder.sourceTaskId, reorder.targetTaskId, reorder.side);
      setManualOrders(savePlanLaneOrder(reorder.groupKey, next, undefined, Date.now(), planLaneOrderLimit, manualOrders));
    } else if (data?.task && patch && !disabled) {
      if (!data.staged) void save(data.task, patch);
      else {
        const originalPosition = positionKey.current;
        void save(data.task, patch).then(result => {
          if (stagedDropAcknowledged(data.task.id, patch, result)) removeStaged(data.task.id);
          else if (positionKey.current === originalPosition) requestAnimationFrame(() => restorePlanScroll(stageScroll));
        });
      }
    } else if (data?.staged) requestAnimationFrame(() => restorePlanScroll(stageScroll));
    stagedDragScroll.current = [];
    stagedRelease.current = null;
  };
  const onDragCancel = () => {
    const snapshot = stagedDragScroll.current;
    stagedDragScroll.current = [];
    stagedRelease.current = null;
    clearDrag();
    if (snapshot.length) requestAnimationFrame(() => restorePlanScroll(snapshot));
    window.setTimeout(() => { skipClick.current = false; }, 400);
  };
  const days = eachDate(range[0], range[1]);
  const error = planned.error || trayQuery.error;
  const overlayDate = dragging ? (preview?.patch.dueDate ?? scheduleDateKey(dragging)) : null;
  const overlayDetail = !dragging ? null : narrow ? (overlayDate ? t('plan.movePreview', { date: formatPlanDay(overlayDate, intlLocale()), weekday: t(`weekday.${weekdayIdOf(overlayDate)}.short`) }) : null) : scheduleLabel({ ...dragging, ...preview?.patch });
  return <DndContext sensors={sensors} autoScroll={planAutoScroll(mode, narrow, dragging)} collisionDetection={collisionDetection} onDragStart={onDragStart} onDragMove={onDragMove} onDragOver={showCandidate} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
    <div ref={planRoot} data-testid="plan-page" data-staging={dockVisible || undefined} style={dockVisible ? { '--plan-dock-rows': dockRows } as CSSProperties : undefined} className="plan-page plan-v2 mx-auto p-4 pb-10 sm:p-6">
      {/* v2 (page-visual-hierarchy-v2, variant "new"): focus line, then the navigation row, then one notice. */}
      <header className="plan-focus" data-testid="plan-focus">
        <div className="min-w-0">
          {focus.next ? <>
            <p className="plan-focus-kicker">{t('plan.focusKicker', { date: `${dateLabel(today, { month: 'short', day: 'numeric' })} ${dateLabel(today, { weekday: 'short' })}` })}</p>
            <h1 className="plan-focus-title">{t('plan.focusTitle', { time: formatTime(focus.next.scheduledStart!), title: focus.next.title })}</h1>
            <p className="plan-focus-sub">
              {t('plan.focusStartsIn', { count: focus.nextInMinutes })}
              {focus.current && <>{t('plan.focusCurrent')}<strong>{focus.current.title}</strong>{t('plan.focusCurrentUntil', { end: formatTime(focus.current.scheduledEnd!) })}</>}
              {t('plan.focusRemaining', { count: focus.remaining })}
            </p>
          </> : <>
            {/* No timed item left today: keep the existing eyebrow and period title. */}
            <p className="plan-focus-kicker">{dateLabel(anchor, { year: 'numeric' })} · {t('plan.title')}</p>
            <h1 className="plan-focus-title">{headerTitle}</h1>
          </>}
        </div>
        <div className="plan-focus-actions">
          <Button aria-label={t('plan.addTask')} onClick={addAtAnchor}><Plus />{t('plan.addTask')}</Button>
          <ActionMenu open={moreOpen} onOpenChange={setMoreOpen} trigger={<Button ref={moreTrigger} variant="ghost" size="icon" aria-label={t('plan.moreActions')}><Ellipsis /></Button>}>
            <DropdownMenuCheckboxItem checked={showCompleted} onCheckedChange={(checked) => { const next = checked === true; setShowCompleted(next); localStorage.setItem('dovun.plan.showCompleted', String(next)); }}>{t('shared.showCompleted')}</DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem checked={showBands} onCheckedChange={(checked) => { const next = checked === true; setShowBands(next); localStorage.setItem('dovun.plan.showBands', String(next)); }}>{t('plan.showBands')}</DropdownMenuCheckboxItem>
            {phoneDay && <DropdownMenuCheckboxItem checked={dayGrid} onCheckedChange={(checked) => chooseDayGrid(checked === true)}>{t('plan.dayGrid')}</DropdownMenuCheckboxItem>}
            <DropdownMenuSeparator />
            <ActionMenuItem onSelect={() => setBandsOpen(true)}>{t('timeBand.manage')}</ActionMenuItem>
          </ActionMenu>
        </div>
      </header>
      <div className="plan-navrow" data-testid="plan-navrow">
        <Button variant="ghost" size="icon-sm" aria-label={t('plan.previous')} onClick={() => chooseAnchor(mode === 'month' ? shiftMonth(anchor, -1) : addDays(anchor, mode === 'week' ? -7 : -1))}><ChevronLeft /></Button>
        {/* The period label keeps opening the date picker. */}
        <Button variant="plain" size="bare" type="button" className="plan-nav-label" aria-label={t('plan.pickDate', { current: headerTitle })} onClick={() => { setDateDraft(anchor); setPickingDate(true); }}>{navLabel}</Button>
        <Button variant="ghost" size="icon-sm" aria-label={t('plan.next')} onClick={() => chooseAnchor(mode === 'month' ? shiftMonth(anchor, 1) : addDays(anchor, mode === 'week' ? 7 : 1))}><ChevronRight /></Button>
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => chooseAnchor(today)}>{t('plan.today')}</Button>
        <span className="plan-spacer" />
        <Surface as="div" tone="input" role="group" aria-label={t('plan.viewMode')} className="plan-view-switch inline-flex items-center gap-0.5 rounded-xl p-1">
          {(['day', 'week', 'month'] as const).map((item) => <Button variant="tab" size="bare" key={item} type="button" data-plan-mode={item} aria-pressed={mode === item} className="px-3 py-1 text-xs" onClick={() => { clearDrag(); chooseMode(item); }}>{t(item === 'day' ? 'plan.spanDay' : item === 'week' ? 'plan.spanWeek' : 'plan.spanMonth')}</Button>)}
        </Surface>
      </div>
      {narrow ? <MobilePlanNotice count={mobileTasks.unplanned.length} overdue={mobileTasks.overdue.length > 0} hiddenCount={dockHidden ? stagedTasks.length : 0} stagedCount={stagedTasks.length} entry={mobileEntry} onOpen={openMobileTray} open={mobileTrayOpen} /> : <Surface tone="subtle" className="plan-notice" data-testid="plan-notice">
        {overdue && <>
          <Badge variant="outline" className="text-destructive">{t('plan.overdueDays', { count: overdue.days })}</Badge>
          <span className="plan-notice-title">{overdue.task.title}</span>
        </>}
        {!narrow && <span className="plan-spacer" />}
        <Button variant="ghost" size="sm" className="text-muted-foreground" aria-expanded={trayOpen} aria-controls="plan-task-tray" onClick={() => setTrayOpen(!trayOpen)}>{t(overdue ? 'plan.trayRest' : 'plan.trayCount', { count: unplannedCount })}<ChevronRight /></Button>
      </Surface>}
      {error ? <p role="alert" className="text-destructive">{error.message}</p> : planned.isLoading || trayQuery.isLoading ? <p className="py-12 text-center text-muted-foreground">{t('shared.loadingTasks')}</p> : <div className="plan-layout" data-tray-open={!narrow && trayOpen || undefined}>
        <div className="min-w-0">
          <TimeBandLoadError />
          {phoneDay && !dayGrid ? <PlanAgendaList tasks={tasks} day={anchor} today={today} now={now} focus={focusMarks} label={navLabel} onOpen={onOpen} onShowGrid={() => chooseDayGrid(true)} /> : mode !== 'month' ? <Timeline days={days} tasks={tasks} today={today} busy={disabled} bands={showBands ? timeBands.data?.bands ?? [] : []} allDayOpen={allDayOpen} onAllDayOpen={(open) => { setAllDayOpen(open); localStorage.setItem('dovun.plan.allDayOpen', String(open)); }} onOpen={onOpen} onToggle={onToggle} onCreate={setCreating} detailOpen={detailOpen || (narrow && mobileTrayOpen)} focus={focusMarks} activeTaskId={activeTaskId} skipClick={skipClick} manualOrders={manualOrders} laneDrop={laneDrop} /> : <div data-testid="month-horizontal-scroll" className="plan-month-scroll overflow-x-auto max-sm:overflow-visible"><div className="min-w-[560px] max-sm:min-w-0">
            <div className="grid grid-cols-7 py-2 text-center text-xs text-muted-foreground">{weekdayIds.map((day) => <div key={day}>{t(`weekday.${day}.narrow`)}</div>)}</div>
            <div className="grid grid-cols-7">{days.map((day) => {
              const items = tasks.filter((task) => occursOn(task, day)).sort((a, b) => (a.scheduledStart ?? '').localeCompare(b.scheduledStart ?? '') || a.id.localeCompare(b.id));
              return <DropTarget key={day} id={`cell:${day}`} className={cn('plan-month-cell min-h-[76px] sm:min-h-28 min-w-0 border-t border-[var(--glass-divider)] p-1 [&:nth-child(7n)]:border-r', day.slice(0, 7) !== anchor.slice(0, 7) && 'opacity-50')}>
                <div className="mb-1 flex justify-between"><Button variant="plain" size="bare" type="button" aria-label={t('plan.viewDay', { date: day })} className={cn('rounded px-1 text-sm', day === today && 'bg-primary text-primary-foreground')} onClick={() => { chooseAnchor(day); chooseMode('day'); }}>{Number(day.slice(8))}</Button><Button variant="plain" size="bare" type="button" aria-label={t('plan.addAllDay', { date: day })} className="plan-month-add max-sm:hidden" disabled={disabled} onClick={() => setCreating({ dueDate: day, scheduledStart: null, scheduledEnd: null })}>{t('plan.addMark')}</Button></div>
                {items.slice(0, 3).map((task) => {
                  const continued = scheduleDateKey(task) !== day;
                  return <DragTask key={task.id} task={task} instance={`month:${day}`} offset={task.scheduledStart && day !== task.scheduledStart.slice(0, 10) ? minutesBetween(task.scheduledStart, `${day}T00:00`) : 0} busy={disabled}><Button variant="plain" size="bare" type="button" title={scheduleLabel(task)} className={cn('plan-month-task mb-1 flex w-full min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left text-[11px]', task.status === 'done' && 'opacity-55 line-through')} onClick={() => { if (!skipClick.current) onOpen(task.id); }}>{continued ? <span className="shrink-0 tabular-nums text-muted-foreground">↳</span> : task.scheduledStart ? <span className="plan-month-time max-sm:hidden shrink-0 tabular-nums text-muted-foreground">{formatTime(task.scheduledStart)}</span> : null}<span className="min-w-0 flex-1 truncate">{task.title}</span></Button></DragTask>;
                })}
                {items.length > 3 && <Button variant="plain" size="bare" type="button" className="px-1 text-xs text-muted-foreground" aria-label={t('plan.moreTasks', { date: day, count: items.length - 3 })} onClick={() => { chooseAnchor(day); chooseMode('day'); }}>+{items.length - 3}</Button>}
              </DropTarget>;
            })}</div>
          </div></div>}
        </div>
        {!narrow && <aside id="plan-task-tray" aria-label={t('plan.trayLabel')} hidden={!trayOpen} className="plan-task-tray min-w-0 rounded-xl border border-[var(--glass-divider)] p-4">
          <PanelHeader as="div" className="mb-3 gap-2 text-sm font-medium" actions={<GroupedFilterMenu groups={[{
            title: t('plan.filterLabel'), value: trayFilter, clearValue: 'all', onChange: setTrayFilter,
            options: [{ value: 'unplanned', label: t('schedule.unscheduled') }, { value: 'planned', label: t('plan.scheduled') }, { value: 'all', label: t('plan.all') }],
          }]} onClear={() => setTrayFilter('all')} />} nav={{ close: { onClick: () => setTrayOpen(false), label: t('plan.hideTray') } }}><span className="truncate">{t('plan.trayTitle', { total: tray.length })}</span></PanelHeader>
          {mode === 'day' && (() => {
            const dayTasks = tasks.filter((task) => occursOn(task, anchor));
            const openCount = dayTasks.filter((task) => task.status !== 'done').length;
            const doneCount = dayTasks.length - openCount;
            const percent = dayTasks.length ? Math.round((doneCount / dayTasks.length) * 100) : 0;
            return <div className="plan-day-stats" data-testid="plan-day-stats">
              <div className="plan-day-stat"><strong>{openCount}</strong><small>{t('plan.statOpen')}</small></div>
              <div className="plan-day-stat"><strong>{doneCount}</strong><small>{t('plan.statDone')}</small></div>
              <div className="plan-day-completion">
                <div className="plan-day-completion-caption"><span>{t('plan.dayCompletion')}</span><span>{doneCount} / {dayTasks.length}</span></div>
                <div className="plan-day-completion-track"><i style={{ width: `${percent}%` }} /></div>
              </div>
            </div>;
          })()}
          <Input type="search" aria-label={t('plan.searchLabel')} placeholder={t('plan.searchPlaceholder')} value={search} onChange={(event) => setSearch(event.target.value)} />
          <DropTarget id="unschedule" className="mb-2 rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">{t('plan.dropUnschedule')}</DropTarget>
          <div className="max-h-64 space-y-1 overflow-y-auto xl:max-h-[60vh]">{!tray.length && <p className="py-6 text-center text-sm text-muted-foreground">{t('plan.noMatches')}</p>}{tray.map((task) => <DragTask key={task.id} task={task} instance="tray" busy={disabled}><Button variant="row" size="bare" type="button" data-testid="tray-item" className="block w-full cursor-grab rounded-lg px-2 py-2 text-left" onClick={() => { if (!skipClick.current) onOpen(task.id); }}><span className="block truncate text-sm">{task.title}</span><span className={cn('block truncate text-[10px] text-muted-foreground', isOverdue(task, today) && 'text-destructive')}>{isOverdue(task, today) ? t('plan.overdue', { label: scheduleLabel(task) }) : scheduleLabel(task)}</span></Button></DragTask>)}</div>
        </aside>}
      </div>}
    </div>
    {/* Keep the fixed dock outside the scrollable main's inline-size container. A
        React portal preserves the real DndContext and the shell's floating layers. */}
    {dockVisible && !mobileTrayOpen && !detailOpen && createPortal(<MobilePlanDock tasks={stagedTasks} busy={disabled} agenda={phoneDay && !dayGrid} onOpen={openMobileTray} onHide={hideDock}
      renderDrag={(task, children) => <DragTask key={task.id} task={task} instance="staged" staged busy={disabled} className="plan-mobile-drag-row">{children}</DragTask>} />, planRoot.current?.closest('.dovun-workspace') ?? document.body)}
    {narrow && visible && <MobilePlanTraySheet open={mobileTrayOpen} staged={stagedTasks} unplanned={mobileTasks.unplanned} overdue={mobileTasks.overdue} today={today} dockHidden={dockHidden} busy={disabled}
      onClose={closeMobileTray} onRestore={restoreDock} onStage={task => { rememberLayoutScroll(); setStagedIds(current => addStagedTask(current, task.id)); }} onRemove={removeStaged} opener={mobileEntry} />}
    <DragOverlay modifiers={narrow ? narrowOverlayModifiers : undefined} style={narrow ? (dragData.current?.staged ? stagedOverlayStyle : narrowOverlayStyle) : undefined}>{dragging && <Surface as="div" tone="input" data-testid="plan-drag-overlay" className={cn('glass-control rounded-lg px-3 py-2 text-sm shadow-lg', narrow ? 'max-w-[calc(100vw-16px)]' : 'max-w-64')}><p className="truncate">{dragging.title}</p>{overlayDetail ? <p className={cn('text-xs text-muted-foreground', narrow && 'whitespace-nowrap')}>{overlayDetail}</p> : null}</Surface>}</DragOverlay>
    <TimeBandDialog open={bandsOpen} onOpenChange={setBandsOpen} returnFocusRef={moreTrigger} />
    {creating && <CreateScheduledTask initial={creating} topics={topics} onClose={() => setCreating(null)} onCreate={onCreate} />}
    <Dialog open={pickingDate} onOpenChange={(open) => { if (!open) setPickingDate(false); }}>
      <DialogContent surface="glass" className="max-w-xs">
        <DialogHeader><DialogTitle>{t('plan.pickDateTitle')}</DialogTitle></DialogHeader>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (/^\d{4}-\d{2}-\d{2}$/.test(dateDraft)) chooseAnchor(dateDraft); setPickingDate(false); }}>
          <Input type="date" aria-label={t('plan.pickDateTitle')} value={dateDraft} onChange={(event) => setDateDraft(event.target.value)} />
          <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={() => setPickingDate(false)}>{t('shared.cancel')}</Button><Button type="submit">{t('plan.viewDate')}</Button></div>
        </form>
      </DialogContent>
    </Dialog>
  </DndContext>;
}
