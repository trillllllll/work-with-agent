import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarDays, CornerDownRight, Flag } from 'lucide-react';
import { priorities, statuses, type Tag, type Task, type Topic } from '@/lib/api.js';
import type { TaskDraft } from '@/lib/todo.js';
import { Button } from '@/components/ui/button.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { Surface } from '@/components/ui/surface.js';
import { Skeleton } from '@/components/ui/skeleton.js';
import { TaskActions, TaskMenuButton } from '@/components/tasks/TaskActionsMenu.js';
import { cn } from '@/lib/utils.js';

/** The Done column shows this many cards before folding the rest. */
export const DONE_VISIBLE = 3;
/** Class the phone sheet styles hook onto; also used by the card menu and its right-click twin. */
export const LIST_BOARD_MENU_CLASS = 'list-board-menu';

const dayMs = 86_400_000;
const daysFrom = (date: string, today: string) => Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / dayMs);

type Actions = {
  topics: Topic[];
  tags: Tag[];
  readonly: boolean;
  busy: boolean;
  textDirty: boolean;
  onOpen: (id: string) => void;
  onToggle: (task: Task) => Promise<unknown>;
  onMove: (task: Task, topicId: string | null) => Promise<unknown>;
  onDelete: (task: Task) => void;
  onSave: (task: Task, patch: Partial<TaskDraft>) => Promise<Task | undefined>;
  onCreate: (input: { title: string; topicId: string | null; parentId: string | null }) => Promise<unknown>;
};

type Props = Actions & {
  tasks: Task[];
  today: string;
  loading: boolean;
  /** Menu filters applied (status, tag, dates). Drives the "no results" state. */
  filtered: boolean;
  statusFilter: string;
  selectedTaskId: string;
  /** Task id to highlight once it renders (just created, completed or moved). */
  flashId: string;
  onFlashed: () => void;
  onClearFilters: () => void;
  /** Reports failures that are not already shown by the write layer. */
  run: (work: Promise<unknown>) => void;
};

/** List page "Board" layout: four status columns, no cross-column dragging. */
export function ListBoard({ tasks, today, loading, filtered, statusFilter, selectedTaskId, flashId, onFlashed, onClearFilters, run, ...actions }: Props) {
  const { t } = useTranslation('plan');
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [column, setColumn] = useState(0);
  const [movedId, setMovedId] = useState('');
  const boardRef = useRef<HTMLDivElement>(null);
  const target = flashId || movedId;

  // Phone: the dot under the header follows whichever column is snapped to the left edge.
  const onScroll = () => {
    const board = boardRef.current;
    if (!board) return;
    const columns = [...board.children] as HTMLElement[];
    const left = board.scrollLeft; // .list-board is positioned, so column offsets are relative to it
    let nearest = 0;
    columns.forEach((item, index) => { if (Math.abs(item.offsetLeft - left) < Math.abs(columns[nearest].offsetLeft - left)) nearest = index; });
    setColumn(nearest);
  };

  // Waits for the refetched list to contain the card; a card hidden by the current filters is never found and simply not highlighted.
  useEffect(() => {
    if (!target) return;
    const card = boardRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(target)}"]`);
    if (!card) return;
    card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    card.classList.remove('is-flash');
    void card.offsetWidth;
    card.classList.add('is-flash');
    if (flashId) onFlashed();
    setMovedId('');
  }, [target, flashId, tasks, onFlashed]);
  // A card that lands in the folded part of Done (or is filtered out) is never found; drop the request instead of flashing it later.
  useEffect(() => {
    if (!target) return;
    const timer = window.setTimeout(() => { setMovedId(''); if (flashId) onFlashed(); }, 3000);
    return () => window.clearTimeout(timer);
  }, [target, flashId, onFlashed]);

  if (loading) return <div className="list-board-shell">
    <div className="list-board" aria-busy="true" aria-label={t('listBoard.loading')}>
      {statuses.map(({ value, label }, index) => <Surface as="section" tone="sheet" key={value} className="list-board-column" aria-label={label}>
        <div className="list-board-column-head"><h2>{label}</h2></div>
        <div className="list-board-cards">{Array.from({ length: [3, 2, 1, 3][index] }, (_, item) => <Skeleton key={item} className={cn('list-board-skeleton', item === 1 && 'is-short')} />)}</div>
      </Surface>)}
    </div>
    <p className="sr-only" role="status">{t('listBoard.loading')}</p>
  </div>;

  if (filtered && tasks.length === 0) return <div className="list-board-empty">
    <p>{t('listBoard.noMatches')}</p>
    <Button variant="outline" size="sm" onClick={onClearFilters}>{t('listBoard.clearFilters')}</Button>
  </div>;

  const byId = new Map(tasks.map((task) => [task.id, task]));
  const listEmpty = !filtered && tasks.length === 0;
  // Same handlers as every other task surface; only adds the highlight once the card lands in its new column.
  const cardActions: Actions = {
    ...actions,
    onToggle: (task) => { const work = actions.onToggle(task).then((result) => { if (result) setMovedId(task.id); return result; }); run(work); return work; },
    onSave: (task, patch) => actions.onSave(task, patch).then((result) => { if (result && patch.status) setMovedId(task.id); return result; }),
  };

  return <div className="list-board-shell">
    <div className="list-board-pager" aria-hidden="true">{statuses.map(({ value }, index) => <i key={value} className={index === column ? 'is-on' : undefined} />)}</div>
    <div ref={boardRef} className="list-board" onScroll={onScroll}>
      {statuses.map(({ value, label }) => {
        const all = tasks.filter((task) => task.status === value);
        const foldable = value === 'done' && all.length > DONE_VISIBLE;
        const shown = foldable && !doneExpanded ? all.slice(0, DONE_VISIBLE) : all;
        const hiddenByStatus = (statusFilter === 'open' && value === 'done') || (statusFilter === 'done' && value !== 'done');
        const headingId = `list-board-col-${value}`;
        return <Surface as="section" tone="sheet" key={value} className="list-board-column" data-column={value} aria-labelledby={headingId}>
          <div className="list-board-column-head">
            <h2 id={headingId}>{label}</h2>
            <span className="list-board-count" aria-label={t('listBoard.count', { count: all.length })}>{all.length}</span>
          </div>
          {shown.length
            ? <div className="list-board-cards">{shown.map((task) => <ListBoardCard key={task.id} task={task} parent={task.parentId ? byId.get(task.parentId) ?? null : null} today={today} selected={selectedTaskId === task.id} {...cardActions} />)}</div>
            : listEmpty && value === 'todo'
              ? <p className="list-board-column-empty is-lead">{t('listBoard.emptyList')}</p>
              : <p className="list-board-column-empty">{hiddenByStatus ? t('listBoard.hiddenByStatus') : t('listBoard.none')}</p>}
          {foldable && <Button variant="ghost" size="sm" className="list-board-fold" aria-expanded={doneExpanded} onClick={() => setDoneExpanded((open) => !open)}>
            {doneExpanded ? t('listBoard.collapseDone') : t('listBoard.showMoreDone', { count: all.length - DONE_VISIBLE })}
          </Button>}
        </Surface>;
      })}
    </div>
  </div>;
}

type CardProps = Actions & { task: Task; parent: Task | null; today: string; selected: boolean };

/**
 * One card, three targets: the round checkbox completes or reopens, the title and the card body open
 * the detail, "···" (and right-click) opens the task menu with "Move to" at the top.
 */
export function ListBoardCard({ task, parent, today, selected, ...actions }: CardProps) {
  const { t } = useTranslation('plan');
  const { t: tt } = useTranslation('tasks');
  const { readonly, onOpen, onToggle, tags } = actions;
  const done = task.status === 'done';
  const priority = task.priority ?? 'none';
  const priorityLabel = priorities.find((item) => item.value === priority)?.label ?? '';
  const due = task.dueDate ? daysFrom(task.dueDate, today) : null;
  const dueTone = done || due === null ? undefined : due < 0 ? 'is-late' : due <= 1 ? 'is-soon' : undefined;
  const taskTags = (task.tags?.length ? task.tags : (task.tagIds ?? []).map((id) => tags.find((tag) => tag.id === id)).filter((tag): tag is Tag => Boolean(tag))).slice(0, 2);
  const parentTitle = parent?.title ?? (task.parentId ? tt('shared.subtask') : '');
  const toggleLabel = tt(done ? 'shared.reopenTask' : 'shared.completeTask', { title: task.title });
  return <TaskActions task={task} {...actions} statusPlacement="top" menuClassName={LIST_BOARD_MENU_CLASS}>
    <Surface as="article" tone="row" data-testid={`task-card-${task.id}`} data-task-id={task.id} data-status={task.status} data-selected={selected || undefined}
      className="list-board-card"
      onClick={(event) => { const target = event.target; if (!(target instanceof Element) || target.closest('button, a, input, label, [role="menu"], [role="menuitem"]')) return; onOpen(task.id); }}>
      <label className="list-board-check" title={toggleLabel}>
        <Checkbox shape="round" className="task-checkbox" checked={done} disabled={readonly} aria-label={toggleLabel} onChange={() => { void onToggle(task).catch(() => undefined); }} />
      </label>
      <div className="list-board-card-main">
        <Button variant="row" size="bare" type="button" className="list-board-card-title" onClick={(event) => { event.stopPropagation(); onOpen(task.id); }}>{task.title}</Button>
        {parentTitle && <p className="list-board-parent" title={t('listBoard.parentTitle', { title: parentTitle })}><CornerDownRight aria-hidden /><span className="sr-only">{t('listBoard.parentPrefix')}</span><span className="truncate">{parentTitle}</span></p>}
        {(priority === 'high' || priority === 'medium' || task.dueDate || taskTags.length > 0) && <div className="list-board-meta">
          {(priority === 'high' || priority === 'medium') && <span className={`is-${priority}`} title={t('taskCard.priorityTitle', { priority: priorityLabel })}><Flag aria-hidden />{priorityLabel}</span>}
          {task.dueDate && due !== null && <span className={dueTone} title={t('taskCard.dueTitle', { date: task.dueDate })}><CalendarDays aria-hidden />{due === 0 ? t('listBoard.today') : due === 1 ? t('listBoard.tomorrow') : due === -1 ? t('listBoard.yesterday') : t('listBoard.monthDay', { month: Number(task.dueDate.slice(5, 7)), day: Number(task.dueDate.slice(8, 10)) })}{dueTone === 'is-late' ? ` · ${t('listBoard.overdue')}` : ''}</span>}
          {taskTags.map((tag) => <span key={tag.id} className="list-board-tag">{tag.name}</span>)}
        </div>}
        {task.resultSummary && <p className="list-board-result">{t('taskCard.result', { summary: task.resultSummary })}</p>}
      </div>
      <TaskMenuButton className="list-board-card-more" />
    </Surface>
  </TaskActions>;
}
