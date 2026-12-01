import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { Surface } from '@/components/ui/surface.js';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DndContext, DragOverlay, KeyboardSensor, PointerSensor, closestCenter, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import type { TaskPriority } from '@/lib/api.js';
import { quadrantDefinitions } from '@/lib/quadrant.js';
import { TaskRow, type TaskRowProps } from '@/components/tasks/TaskList.js';
type Task = TaskRowProps['task'];
type RowProps = Omit<TaskRowProps, 'task' | 'draggable' | 'hidePriority' | 'hideTopic' | 'listeners' | 'skipClick'>;
type Props = RowProps & {
  tasks: Task[];
  showCompleted: boolean;
  onShowCompleted: (show: boolean) => void;
  onMoveQuadrant: (task: Task, priority: TaskPriority) => Promise<unknown>;
  /** Render the board's own "show completed" toolbar row. Pages that put the toggle in their "···" menu pass false. */
  showCompletedToggle?: boolean;
};

function sortTasks(tasks: Task[]) {
  return [...tasks].sort((left, right) => {
    const due = (left.scheduledStart ?? left.dueDate ?? '9999-99-99').localeCompare(right.scheduledStart ?? right.dueDate ?? '9999-99-99');
    return due || (left.sortOrder ?? 0) - (right.sortOrder ?? 0) || left.id.localeCompare(right.id);
  });
}

function QuadrantLane({ definition, tasks, row, showCompleted, skipClick }: { definition: typeof quadrantDefinitions[number]; tasks: Task[]; row: RowProps; showCompleted: boolean; skipClick: { current: boolean } }) {
  const { t } = useTranslation('plan');
  const { setNodeRef, isOver } = useDroppable({ id: definition.id });
  const active = sortTasks(tasks.filter((task) => task.status !== 'done'));
  const completed = sortTasks(tasks.filter((task) => task.status === 'done'));
  return <section ref={setNodeRef} aria-label={t('quadrant.laneLabel', { title: definition.title, description: definition.description })} className="quadrant-lane" data-quadrant={definition.id} data-drag-over={isOver || undefined}>
    <header className="quadrant-lane-header">
      <span className="quadrant-dot" aria-hidden="true" />
      <h2 className="quadrant-lane-title">{definition.title}</h2>
      <span className="quadrant-lane-note">{definition.description}</span>
      <span className="quadrant-count" data-testid={`quadrant-count-${definition.id}`}>{active.length + (showCompleted ? completed.length : 0)}</span>
    </header>
    <div className="quadrant-lane-body glass-scrollbar">
      <div className="task-rows">
        {active.map((task) => <DraggableRow key={task.id} task={task} row={row} skipClick={skipClick} />)}
      </div>
      {!active.length && !completed.length && <p className="quadrant-empty">{t('quadrant.dropHere')}</p>}
      {!active.length && completed.length > 0 && !showCompleted && <p className="quadrant-empty">{t('quadrant.hiddenCompleted', { count: completed.length })}</p>}
      {showCompleted && completed.length > 0 && <Disclosure className="disclosure quadrant-completed"><DisclosureTrigger className="task-fold">{t('quadrant.completed', { count: completed.length })}</DisclosureTrigger><div className="task-rows">{completed.map((task) => <DraggableRow key={task.id} task={task} row={row} skipClick={skipClick} />)}</div></Disclosure>}
    </div>
  </section>;
}

function DraggableRow({ task, row, skipClick }: { task: Task; row: RowProps; skipClick: { current: boolean } }) {
  const { listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({ id: task.id, disabled: row.readonly || row.busy });
  return <div ref={setNodeRef} className="quadrant-row" data-mobile-nav-ignore data-dragging={isDragging || undefined}>
    <TaskRow ref={setActivatorNodeRef} {...row} task={task} draggable={!row.readonly} hidePriority hideTopic listeners={listeners} skipClick={skipClick} />
  </div>;
}

export function QuadrantBoard({ tasks, showCompleted, onShowCompleted, onMoveQuadrant, showCompletedToggle = true, ...row }: Props) {
  const { t } = useTranslation('plan');
  const skipClick = useRef(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }), useSensor(KeyboardSensor));
  const release = () => { window.setTimeout(() => { skipClick.current = false; }, 400); };
  // 拖拽跟随指针的浮层画在 portal 里：列表格自己滚动后，源格的滚动容器不再裁掉跨象限拖拽。
  const [dragId, setDragId] = useState('');
  const dragTask = dragId ? tasks.find((item) => item.id === dragId) : undefined;
  const handleDragEnd = (event: DragEndEvent) => {
    release();
    setDragId('');
    const target = typeof event.over?.id === 'string' ? event.over.id as TaskPriority : undefined;
    const task = tasks.find((item) => item.id === String(event.active.id));
    if (!target || !task || task.priority === target || !quadrantDefinitions.some((definition) => definition.id === target)) return;
    void onMoveQuadrant(task, target);
  };
  return <div className="quadrant-board" data-testid="quadrant-board">
    {showCompletedToggle && <div className="quadrant-toolbar"><label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"><Checkbox checked={showCompleted} onChange={(event) => onShowCompleted(event.target.checked)} />{t('shared.showCompleted')}</label></div>}
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragStart={(event: DragStartEvent) => { skipClick.current = true; setDragId(String(event.active.id)); }} onDragCancel={() => { release(); setDragId(''); }} onDragEnd={handleDragEnd}>
      <Surface as="div" tone="sheet" className="list-surface quadrant-matrix">{quadrantDefinitions.map((definition) => <QuadrantLane key={definition.id} definition={definition} tasks={tasks.filter((task) => task.priority === definition.id)} row={row} showCompleted={showCompleted} skipClick={skipClick} />)}</Surface>
      <DragOverlay>
        {dragTask && <div className="quadrant-row quadrant-drag-ghost">
          <TaskRow {...row} task={dragTask} draggable={false} hidePriority hideTopic />
        </div>}
      </DragOverlay>
    </DndContext>
    <p className="quadrant-hint">{t('quadrant.hint')}</p>
  </div>;
}
