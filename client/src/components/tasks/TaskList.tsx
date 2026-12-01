import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import { Button } from '@/components/ui/button.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { forwardRef, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DndContext, DragOverlay, MouseSensor, TouchSensor, closestCenter, pointerWithin, useSensor, useSensors, type CollisionDetection, type DragEndEvent, type DragMoveEvent, type DragOverEvent, type DragStartEvent, type DraggableSyntheticListeners } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { CalendarDays, Clock, GripVertical, Repeat } from 'lucide-react';
import type { Tag, Task, Topic } from '@/lib/api.js';
import { priorities, statuses } from '@/lib/api.js';
import type { TaskDraft } from '@/lib/todo.js';
import { localDate } from '@/lib/todo.js';
import { Tooltip } from '@/components/ui/tooltip.js';
import { TaskInlineContent } from './TaskInlineContent.js';
import { inlineSchedule } from './task-inline.js';
import { scheduleLabel } from '@/lib/schedule.js';
import { recurrenceLabel } from '@/lib/recurrence.js';
import { cn } from '@/lib/utils.js';
import { completeReorder, completeSiblingIds, completeSubsetReorder, mergeSubsetOrder, dragIndentOffset, projectTaskDrop, reorderTaskGroup, sortTasks, type OrderRow } from './task-order.js';
import { useTaskCollapse } from './task-collapse.js';
import { TaskActions, TaskMenuButton, type TaskActionProps } from './TaskActionsMenu.js';

/**
 * Display-only grouping of root tasks (the v2 inbox groups). Children always stay under their root,
 * the done fold stays below the groups, and drags stay inside one group. A reorder rearranges only the
 * group's own slots in the persisted sibling order (completeSubsetReorder), so other tasks keep their order.
 */
export type TaskSections = {
  order: readonly string[];
  of: (task: Task) => string;
  render: (id: string, count: number, rows: ReactNode) => ReactNode;
  /** Optional status marker at the end of a row (e.g. the overdue badge). */
  badge?: (task: Task) => ReactNode;
};
type Props = { sections?: TaskSections; tasks: Task[]; topics: Topic[]; tags: Tag[]; onOpen: (id: string) => void; onToggle: (task: Task) => Promise<unknown>; onMove: (task: Task, topicId: string | null) => Promise<unknown>; onDelete: (task: Task) => void; onSave: (task: Task, patch: Partial<TaskDraft>) => Promise<Task | undefined>; onCreate: (input: { title: string; topicId: string | null; parentId: string | null }) => Promise<unknown>; onReorder?: (tasks: Task[], parentId: string | null) => Promise<unknown>; onNest?: (task: Task, parentId: string | null, orderedIds: string[]) => Promise<unknown>; onDragSettled?: () => void; hierarchical?: boolean; foldDone?: boolean; readonly?: boolean; busy?: boolean; selectedTaskId?: string; textDirty?: boolean };
type Actions = Pick<Props, 'topics' | 'tags' | 'onOpen' | 'onToggle' | 'onMove' | 'onDelete' | 'onSave' | 'onCreate' | 'onReorder' | 'hierarchical' | 'readonly' | 'busy' | 'selectedTaskId' | 'textDirty'> & { reserveDisclosure?: boolean; dropParentId?: string; onToggleChildren?: (parentId: string) => void; draggable?: boolean; hidePriority?: boolean; hideTopic?: boolean; badge?: (task: Task) => ReactNode };
type SortScope = 'tree' | 'siblings';
type TaskDragData = { groupId: string; hierarchical: boolean; hasChildren: boolean; sortScope: SortScope; section?: string };
type DragState = { id: string; width: number; overId: string; x: number; sortScope: SortScope; section?: string };

const levelCollision: CollisionDetection = (args) => {
  const data = args.active.data.current as Partial<TaskDragData> | undefined;
  const sameSection = (container: (typeof args.droppableContainers)[number]) => data?.section === undefined || container.data.current?.section === data.section;
  const containers = data?.sortScope === 'siblings'
    ? args.droppableContainers.filter((container) => container.data.current?.sortScope === 'siblings' && container.data.current?.groupId === data.groupId)
    : args.droppableContainers.filter((container) => {
      if (container.data.current?.sortScope !== 'tree' || !sameSection(container)) return false;
      if (!data?.hierarchical || data.hasChildren) return container.data.current?.groupId === data?.groupId;
      return Boolean(container.data.current?.hierarchical);
    });
  const scoped = { ...args, droppableContainers: containers };
  const hits = pointerWithin(scoped);
  if (hits.length < 2) return hits.length ? hits : closestCenter(scoped);
  return [...hits].sort((left, right) => {
    const a = args.droppableRects.get(left.id);
    const b = args.droppableRects.get(right.id);
    return (a ? a.width * a.height : Number.POSITIVE_INFINITY) - (b ? b.width * b.height : Number.POSITIVE_INFINITY);
  }).slice(0, 1);
};
function stopDrag(event: { stopPropagation: () => void }) { event.stopPropagation(); }

export function TaskList({ sections, tasks, topics, tags, onOpen, onToggle, onMove, onDelete, onSave, onCreate, onReorder, onNest, onDragSettled, hierarchical = false, foldDone = false, readonly = false, busy, selectedTaskId, textDirty }: Props) {
  const { t } = useTranslation('tasks');
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 6 } }), useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }));
  const skipClick = useRef(false);
  const [drag, setDrag] = useState<DragState | null>(null);
  const { collapsed, toggle: toggleChildren, expand: expandChildren } = useTaskCollapse();
  const collapsedSet = new Set(collapsed);
  const canSort = Boolean(onReorder) && !readonly;
  const ordered = hierarchical || onReorder ? sortTasks(tasks) : tasks;
  const roots = hierarchical ? ordered.filter((task) => !task.parentId || !ordered.some((parent) => parent.id === task.parentId)) : ordered;
  const visibleRoots = foldDone ? roots.filter((task) => task.status !== 'done') : roots;
  const foldedRoots = foldDone ? roots.filter((task) => task.status === 'done') : [];
  const childrenOf = (parentId: string) => ordered.filter((task) => task.parentId === parentId);
  // With sections, roots are shown group by group (each keeps the persisted relative order); rows follow the display.
  const rootsIn = (section: string) => visibleRoots.filter((task) => sections?.of(task) === section);
  const displayedRoots = sections ? sections.order.flatMap(rootsIn) : visibleRoots;
  const rowSection = new Map<string, string>();
  const rowsAll: OrderRow[] = displayedRoots.flatMap((root) => {
    const children = childrenOf(root.id);
    const hasChildren = children.length > 0;
    if (sections) { const section = sections.of(root); rowSection.set(root.id, section); children.forEach((child) => rowSection.set(child.id, section)); }
    if (collapsedSet.has(root.id)) return [{ id: root.id, parentId: null, hasChildren }];
    return [{ id: root.id, parentId: null, hasChildren }, ...children.map((child): OrderRow => ({ id: child.id, parentId: root.id, hasChildren: childrenOf(child.id).length > 0 }))];
  });
  const rowsFor = (section: string | undefined) => section === undefined ? rowsAll : rowsAll.filter((row) => rowSection.get(row.id) === section);
  const rows = rowsFor(drag?.section);
  const projection = drag && drag.sortScope === 'tree' && hierarchical && onNest ? projectTaskDrop(rows, drag.id, drag.overId, drag.x) : null;
  const activeRow = drag ? rows.find((row) => row.id === drag.id) : undefined;
  const activeNested = drag?.sortScope === 'siblings' || Boolean(activeRow?.parentId);
  const shift = drag?.sortScope === 'siblings' || !projection || !activeRow ? 0 : projection.parentId && !activeRow.parentId ? dragIndentOffset : !projection.parentId && activeRow.parentId ? -dragIndentOffset : 0;
  const createChild = hierarchical ? async (input: { title: string; topicId: string | null; parentId: string | null }) => {
    const result = await onCreate(input);
    if (input.parentId) expandChildren(input.parentId);
    return result;
  } : onCreate;
  const saveTask = hierarchical ? async (task: Task, patch: Partial<TaskDraft>) => {
    const result = await onSave(task, patch);
    if (result !== undefined && patch.parentId && patch.parentId !== task.id) expandChildren(patch.parentId);
    return result;
  } : onSave;
  const resting = { reserveDisclosure: hierarchical && roots.some(parent => childrenOf(parent.id).length > 0), topics, tags, onOpen, onToggle, onMove, onDelete, onSave: saveTask, onCreate: createChild, hierarchical, readonly, busy, selectedTaskId, textDirty, skipClick, dropParentId: '', onToggleChildren: toggleChildren, badge: sections?.badge };
  function openGroup(groupId: string, section?: string) {
    if (groupId === 'root' || groupId === 'flat') return section === undefined ? visibleRoots : rootsIn(section);
    return childrenOf(groupId);
  }
  // Root-level proposals from one section only cover that section, so they are merged into the full order.
  // When the proposal already covers every open root (one non-empty group), the ungrouped path is kept as is.
  const subsetRoots = (parentId: string | null, ids: string[]) => Boolean(sections) && parentId === null && visibleRoots.some((root) => !ids.includes(root.id));
  function completeScope(proposedIds: string[], parentId: string | null) {
    const siblingIds = ordered.filter((task) => (task.parentId ?? null) === parentId).map((task) => task.id);
    return subsetRoots(parentId, proposedIds) ? mergeSubsetOrder(siblingIds, proposedIds) : completeSiblingIds(proposedIds, siblingIds);
  }
  const submitReorder = (group: Task[], parentId: string | null): Promise<unknown> => {
    if (!onReorder) return Promise.resolve();
    return onReorder((subsetRoots(parentId, group.map((task) => task.id)) ? completeSubsetReorder : completeReorder)(ordered, group, parentId), parentId);
  };
  const submitNest = (task: Task, parentId: string | null, orderedIds: string[]) => onNest ? onNest(task, parentId, completeScope(orderedIds, parentId)) : Promise.resolve();
  const actions = { ...resting, onReorder: onReorder ? submitReorder : undefined, onNest: onNest ? submitNest : undefined, dropParentId: projection?.parentId ?? '' };
  function finishDrag(event: DragEndEvent) {
    const overId = event.over ? String(event.over.id) : '';
    const activeId = String(event.active.id);
    const activeData = event.active.data.current as Partial<TaskDragData> | undefined;
    setDrag(null);
    window.setTimeout(() => { skipClick.current = false; }, 400);
    if (!canSort || busy || !overId) return;
    if (activeData?.sortScope === 'siblings') {
      const group = childrenOf(String(activeData.groupId ?? ''));
      if (!group.some((item) => item.id === activeId) || !group.some((item) => item.id === overId)) return;
      const next = reorderTaskGroup(group, activeId, overId);
      if (!next) return;
      void submitReorder(next, String(activeData.groupId)).catch(() => undefined);
      onDragSettled?.();
      return;
    }
    if (hierarchical && onNest) {
      const sectionRows = rowsFor(activeData?.section);
      const next = projectTaskDrop(sectionRows, activeId, overId, event.delta.x);
      const task = ordered.find((item) => item.id === activeId);
      if (!next || !task) return;
      const displayedParent = sectionRows.find((row) => row.id === activeId)?.parentId ?? null;
      if (displayedParent !== next.parentId) {
        if (next.parentId) expandChildren(next.parentId);
        void submitNest(task, next.parentId, next.orderedIds).catch(() => undefined);
        onDragSettled?.();
        return;
      }
      const group = next.orderedIds.map((id) => ordered.find((item) => item.id === id)).filter((item): item is Task => Boolean(item));
      if (group.length === next.orderedIds.length) void submitReorder(group, next.parentId).catch(() => undefined);
      onDragSettled?.();
      return;
    }
    const groupId = String(activeData?.groupId ?? '');
    const next = reorderTaskGroup(openGroup(groupId, activeData?.section), activeId, overId);
    if (next) {
      void submitReorder(next, groupId === 'root' || groupId === 'flat' ? null : next[0]?.parentId ?? null).catch(() => undefined);
      onDragSettled?.();
    }
  }
  const renderChildren = (parent: Task, scope: SortScope, section?: string) => {
    if (!hierarchical || collapsedSet.has(parent.id)) return null;
    const children = childrenOf(parent.id);
    if (!children.length) return null;
    const rowsForChildren = canSort
      ? <SortableContext id={`${scope}:${parent.id}`} items={children.map((task) => task.id)} strategy={verticalListSortingStrategy}>{children.map((child, index) => <SortableTask key={child.id} task={child} group={children} index={index} groupId={parent.id} sortScope={scope} nested hasChildren={childrenOf(child.id).length > 0} actions={actions} section={scope === 'tree' ? section : undefined} />)}</SortableContext>
      : children.map((child, index) => <StaticTask key={child.id} task={child} group={children} index={index} nested actions={resting} />);
    return <div className="task-rows task-children border-t border-[var(--glass-divider)]">{rowsForChildren}</div>;
  };
  const list = (items: Task[], groupId: string, section?: string): ReactNode => <SortableContext id={section === undefined ? groupId : `${groupId}:${section}`} items={items.map((task) => task.id)} strategy={verticalListSortingStrategy}>{items.map((task, index) => {
    const children = childrenOf(task.id);
    return <SortableTask key={task.id} task={task} group={items} index={index} groupId={groupId} sortScope="tree" nested={false} hasChildren={children.length > 0} childrenCollapsed={collapsedSet.has(task.id)} actions={actions} section={section}>{renderChildren(task, 'tree', section)}</SortableTask>;
  })}</SortableContext>;
  const staticRoots = (items: Task[]) => items.map((task, index) => <StaticTask key={task.id} task={task} group={items} index={index} nested={false} hasChildren={childrenOf(task.id).length > 0} childrenCollapsed={collapsedSet.has(task.id)} actions={quiet}>{renderChildren(task, 'tree')}</StaticTask>);
  const activeTask = drag ? ordered.find((task) => task.id === drag.id) : undefined;
  const activeChildren = activeTask && drag?.sortScope !== 'siblings' && activeRow && !activeRow.parentId && !collapsedSet.has(activeTask.id) ? childrenOf(activeTask.id) : [];
  const folded = foldedRoots.length > 0 && <Disclosure className="disclosure mt-1 border-t border-[var(--glass-divider)] pt-1"><DisclosureTrigger className="task-fold">{t('taskList.completedCount', { count: foldedRoots.length })}</DisclosureTrigger><div className="task-rows">{foldedRoots.map((task, index) => {
    const children = childrenOf(task.id);
    return <StaticTask key={task.id} task={task} group={foldedRoots} index={index} nested={false} hasChildren={children.length > 0} childrenCollapsed={collapsedSet.has(task.id)} actions={resting}>{renderChildren(task, 'siblings')}</StaticTask>;
  })}</div></Disclosure>;
  const quiet = { ...actions, onReorder: undefined, onNest: undefined };
  const rootGroupId = hierarchical ? 'root' : 'flat';
  // Sections: one block per non-empty group, in the configured order; the done fold stays last.
  const grouped = sections && sections.order.map((id) => {
    const items = rootsIn(id);
    if (!items.length) return null;
    return <div key={id} data-task-section={id}>{sections.render(id, items.length, <div className="task-rows">{canSort ? list(items, rootGroupId, id) : staticRoots(items)}</div>)}</div>;
  });
  const body = !visibleRoots.length && !foldedRoots.length ? <p className="py-12 text-center text-sm text-muted-foreground">{t('taskList.empty')}</p> : <>{grouped ?? (visibleRoots.length > 0 && (canSort ? list(visibleRoots, rootGroupId) : staticRoots(visibleRoots)))}{folded}</>;
  const shellClass = sections ? 'task-sections' : 'task-rows';
  if (!canSort) return <div className={shellClass} data-testid="task-list">{body}</div>;
  return <DndContext sensors={sensors} collisionDetection={levelCollision} autoScroll={{ threshold: { x: 0, y: 0.15 } }} onDragStart={(event: DragStartEvent) => { skipClick.current = true; const data = event.active.data.current as Partial<TaskDragData> | undefined; setDrag({ id: String(event.active.id), width: event.active.rect.current.initial?.width ?? 320, overId: String(event.active.id), x: 0, sortScope: data?.sortScope === 'siblings' ? 'siblings' : 'tree', ...(data?.section === undefined ? {} : { section: data.section }) }); }} onDragMove={(event: DragMoveEvent) => setDrag((current) => current ? { ...current, x: event.delta.x } : current)} onDragOver={(event: DragOverEvent) => { const overId = event.over ? String(event.over.id) : ''; if (overId) setDrag((current) => current ? { ...current, overId } : current); }} onDragCancel={() => { setDrag(null); window.setTimeout(() => { skipClick.current = false; }, 400); }} onDragEnd={finishDrag}>
    <div className={shellClass} data-testid="task-list">{body}</div>
    <DragOverlay className="task-drag-host" zIndex={80} dropAnimation={null}>{activeTask && <div className="task-drag-overlay" style={{ width: drag?.width, transform: `translateX(${shift}px)` }} aria-hidden><TaskArticle task={activeTask} nested={activeNested} actions={actions} preview />{activeChildren.length > 0 && <div className="task-rows task-children border-t border-[var(--glass-divider)]">{activeChildren.map((child) => <TaskArticle key={child.id} task={child} nested actions={actions} preview />)}</div>}</div>}</DragOverlay>
  </DndContext>;
}

function SortableTask({ task, group, index, groupId, sortScope, nested, hasChildren = false, childrenCollapsed = false, actions, section, children }: { task: Task; group: Task[]; index: number; groupId: string; sortScope: SortScope; nested: boolean; hasChildren?: boolean; childrenCollapsed?: boolean; actions: Actions & { skipClick: { current: boolean } }; section?: string; children?: ReactNode }) {
  const data: TaskDragData = { groupId, hierarchical: Boolean(actions.hierarchical), hasChildren, sortScope, ...(section === undefined ? {} : { section }) };
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: task.id, data, disabled: Boolean(actions.busy) || Boolean(actions.readonly), transition: { duration: 200, easing: 'ease' } });
  return <div ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className="task-row-block" data-dragging={isDragging || undefined}><div className={isDragging ? 'invisible' : undefined}><TaskArticle ref={setActivatorNodeRef} task={task} group={group} index={index} nested={nested} hasChildren={hasChildren} childrenCollapsed={childrenCollapsed} actions={actions} listeners={listeners} />{children}</div></div>;
}

function StaticTask({ task, group, index, nested, hasChildren = false, childrenCollapsed = false, actions, children }: { task: Task; group: Task[]; index: number; nested: boolean; hasChildren?: boolean; childrenCollapsed?: boolean; actions: Actions & { skipClick: { current: boolean } }; children?: ReactNode }) {
  return <div><TaskArticle task={task} group={group} index={index} nested={nested} hasChildren={hasChildren} childrenCollapsed={childrenCollapsed} actions={actions} />{children}</div>;
}

const TaskArticle = forwardRef<HTMLElement, { task: Task; group?: Task[]; index?: number; nested?: boolean; hasChildren?: boolean; childrenCollapsed?: boolean; actions: Actions & { skipClick: { current: boolean } }; listeners?: DraggableSyntheticListeners; preview?: boolean }>(function TaskArticle({ task, group = [], index = 0, nested = false, hasChildren = false, childrenCollapsed = false, actions, listeners, preview }, ref) {
  const { t } = useTranslation('tasks');
  const { topics, tags, onOpen, onToggle, onMove, onDelete, onSave, onCreate, onReorder, hierarchical, readonly, busy, selectedTaskId, textDirty, skipClick, draggable, hidePriority, hideTopic, badge } = actions;
  const selected = !preview && selectedTaskId === task.id;
  const showHandle = Boolean(onReorder) || Boolean(draggable) || preview;
  const open = () => { if (!skipClick.current) onOpen(task.id); };
  const schedule = inlineSchedule(task, localDate());
  const info = [
    ...(task.priority !== 'none' && !hidePriority ? [{ key: 'priority', text: priorities.find(value => value.value === task.priority)?.label ?? task.priority, className: 'task-meta-pill' }] : []),
    ...(!['todo', 'done'].includes(task.status) ? [{ key: 'status', text: statuses.find(value => value.value === task.status)?.label ?? task.status, className: 'task-meta-pill' }] : []),
    ...(!hierarchical && !hideTopic ? [{ key: 'topic', text: task.topic?.name ?? t('shared.inbox'), className: 'task-place-chip' }] : []),
    ...(!hierarchical && task.parentId ? [{ key: 'parent', text: t('shared.subtask'), className: 'task-meta-pill' }] : []),
  ];
  const article = <Surface as="article" tone="card" ref={ref} {...(preview ? {} : listeners)} data-testid={preview ? undefined : `task-row-${task.id}`} data-selected={selected || undefined} data-drop-parent={!preview && actions.dropParentId === task.id || undefined} onClick={(event) => { if (preview || skipClick.current) return; const target = event.target; if (!(target instanceof Element) || target.closest('button, a, select, label, input, [role="menu"], [role="menuitem"], [role="listbox"], [role="option"]')) return; open(); }} className={cn('task-row group', !preview && (onReorder || draggable) && 'cursor-grab', selected ? 'border-[var(--glass-border-soft)] bg-[var(--glass-hover)]' : 'hover:bg-[var(--glass-subtle)]')}>
    {showHandle && <span className="task-drag-handle cursor-grab text-muted-foreground/60" title={t('taskList.drag')}><GripVertical className="size-4" /></span>}
    {hierarchical && actions.reserveDisclosure && !nested && (hasChildren && !preview
      ? <Button variant="plain" size="bare" type="button" className="task-expand" aria-label={t(childrenCollapsed ? 'taskList.expandSubtasks' : 'taskList.collapseSubtasks', { title: task.title })} aria-expanded={!childrenCollapsed} onClick={(event) => { event.stopPropagation(); actions.onToggleChildren?.(task.id); }} onMouseDown={stopDrag} onTouchStart={stopDrag} onPointerDown={stopDrag}><span className="disclosure-chevron" data-open={!childrenCollapsed || undefined} aria-hidden="true" /></Button>
      : <span className="task-expand-placeholder" aria-hidden="true" />)}
    <label className="task-inline-check" onMouseDown={stopDrag} onTouchStart={stopDrag} onPointerDown={stopDrag}><Checkbox shape="round"  className="task-checkbox size-[18px] shrink-0 accent-primary" checked={task.status === 'done'} disabled={preview || readonly || busy} aria-label={t(task.status === 'done' ? 'shared.reopenTask' : 'shared.completeTask', { title: task.title })} onMouseDown={stopDrag} onTouchStart={stopDrag} onPointerDown={stopDrag} onChange={() => { void onToggle(task).catch(() => undefined); }} /></label>
    <TaskInlineContent task={task} info={info} preview={preview} onOpen={open} />
    {badge?.(task)}
    {task.recurrenceRule && <span className="task-inline-schedule task-inline-recurrence" aria-label={t('taskList.recurrenceAria', { label: recurrenceLabel(task.recurrenceRule) })} title={recurrenceLabel(task.recurrenceRule)}><Repeat aria-hidden="true" /></span>}
    {schedule && <Tooltip contentProps={{ onPointerDown: stopDrag, onMouseDown: stopDrag, onTouchStart: stopDrag, onClick: stopDrag }} content={<span onPointerDown={stopDrag} onMouseDown={stopDrag} onTouchStart={stopDrag} onClick={stopDrag}>{scheduleLabel(task)}</span>}><span className="task-inline-schedule" tabIndex={preview ? undefined : 0} aria-label={scheduleLabel(task)} onPointerDown={stopDrag} onMouseDown={stopDrag} onTouchStart={stopDrag} onClick={stopDrag}>{task.scheduledStart ? <Clock aria-hidden="true" /> : <CalendarDays aria-hidden="true" />}<time dateTime={schedule.dateTime}>{schedule.label}</time></span></Tooltip>}
    {preview ? <span className="task-menu-placeholder" /> : <TaskMenuButton />}
  </Surface>;
  if (preview) return article;
  const menu: TaskActionProps = { topics, tags, readonly, busy, textDirty, onOpen, onToggle, onMove, onDelete, onSave, onCreate, onReorder };
  return <TaskActions task={task} group={group} index={index} {...menu}>{article}</TaskActions>;
});

export type TaskRowProps = Pick<Props, 'topics' | 'tags' | 'onOpen' | 'onToggle' | 'onMove' | 'onDelete' | 'onSave' | 'onCreate' | 'readonly' | 'busy' | 'selectedTaskId' | 'textDirty'> & {
  task: Task;
  /** Show the drag handle and grab cursor when a parent wraps the row in its own drag source. */
  draggable?: boolean;
  hidePriority?: boolean;
  hideTopic?: boolean;
  listeners?: DraggableSyntheticListeners;
  /** Set while a drag is in progress so the release does not open the task. */
  skipClick?: { current: boolean };
};

/** One single-line task row shared by list pages and other task views (e.g. the quadrant board). */
export const TaskRow = forwardRef<HTMLElement, TaskRowProps>(function TaskRow({ task, listeners, skipClick, ...actions }, ref) {
  const idle = useRef(false);
  return <TaskArticle ref={ref} task={task} actions={{ ...actions, skipClick: skipClick ?? idle }} listeners={listeners} />;
});
