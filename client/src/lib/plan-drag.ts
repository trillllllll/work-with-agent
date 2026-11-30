import { pointerWithin, type AutoScrollOptions, type CollisionDetection, type DragEndEvent, type DragMoveEvent, type DragOverEvent, type Modifier, type Translate } from '@dnd-kit/core';
import { addDays, addMinutes, applyDrop, minutesBetween, type SchedulePatch } from './schedule.js';

export type PlanLaneDrop = { groupKey: string; sourceTaskId: string; targetTaskId: string; taskIds: string[]; side: 'before' | 'after' };
type PlanDragEvent = DragOverEvent | DragEndEvent | DragMoveEvent;
type Point = { x: number; y: number };
type LaneTarget = { groupKey?: string; dateKey?: string; taskId?: string; groupTaskIds?: string[] };
/** The dragged card's lane group, frozen at drag start. startMin/endMin bound the group's minutes on dateKey. */
export type PlanLaneSource = { taskId: string; groupKey?: string; dateKey?: string; startMin?: number; endMin?: number };

export function horizontalPlanDrag(delta: Translate) {
  return Math.abs(delta.x) >= 12 && Math.abs(delta.x) > Math.abs(delta.y) * 1.25;
}

/**
 * Horizontal intent with hysteresis: enter as horizontalPlanDrag does, leave only once the drag is
 * clearly vertical (|dy| > 1.25·|dx|) or back within 8px. Between the two the previous intent holds,
 * so a diagonal drag near the threshold does not swap lane and slot targets on every pixel.
 */
export function nextPlanDragIntent(horizontal: boolean, delta: Point) {
  if (!horizontal) return horizontalPlanDrag(delta);
  const dx = Math.abs(delta.x);
  return dx >= 8 && Math.abs(delta.y) <= dx * 1.25;
}

/** Per-drag state shared by collision detection and the drag handlers. */
export type PlanDragSession = { horizontal: boolean; origin: Point | null; source: PlanLaneSource | null };
export function createPlanDragSession(): PlanDragSession {
  return { horizontal: false, origin: null, source: null };
}
export function startPlanDragSession(session: PlanDragSession, origin: Point | null, source: PlanLaneSource | null) {
  session.horizontal = false;
  session.origin = origin;
  session.source = source;
}
/** Client coordinates of the press that started a drag, or null when it carried none. */
export function planActivatorPoint(event: Event | null): Point | null {
  if (!event) return null;
  const touch = (event as TouchEvent).touches?.[0] ?? (event as TouchEvent).changedTouches?.[0];
  if (touch) return { x: touch.clientX, y: touch.clientY };
  const mouse = event as MouseEvent;
  return typeof mouse.clientX === 'number' && typeof mouse.clientY === 'number' ? { x: mouse.clientX, y: mouse.clientY } : null;
}

/** Updates intent from pointer travel, so collisions and handlers read the intent of the same frame. Repeating a call with the same pointer is a no-op. */
export function trackPlanDragIntent(session: PlanDragSession, pointer: Point | null) {
  if (!pointer) return session.horizontal;
  if (!session.origin) { session.origin = pointer; return session.horizontal; }
  session.horizontal = nextPlanDragIntent(session.horizontal, { x: pointer.x - session.origin.x, y: pointer.y - session.origin.y });
  return session.horizontal;
}

export function planLaneSource(data: Record<string, unknown> | undefined): PlanLaneSource | null {
  const taskId = (data?.task as { id?: string } | undefined)?.id;
  if (!taskId) return null;
  const group = data?.laneGroup as Omit<PlanLaneSource, 'taskId'> | undefined;
  return { ...group, taskId };
}

/** A half-hour slot on the source day that overlaps the source group's minutes. */
function insideSourceSpan(id: string, source: PlanLaneSource | null) {
  const slot = /^slot:(\d{4}-\d{2}-\d{2}):(\d{2}):(\d{2})$/.exec(id);
  if (!slot || !source?.dateKey || source.startMin === undefined || source.endMin === undefined || slot[1] !== source.dateKey) return false;
  const minute = Number(slot[2]) * 60 + Number(slot[3]);
  return minute < source.endMin && minute + 30 > source.startMin;
}

/**
 * Prefer same-group cards only for a horizontal drag; otherwise preserve time-slot drops.
 * The dragged card's own lane is never a target: the preview moves that card under the pointer.
 * A horizontal drag inside its own group only reorders, so slots there are not targets either.
 */
export function createPlanCollisionDetection(isHorizontal: (pointer: Point | null) => boolean, getSource?: () => PlanLaneSource | null): CollisionDetection {
  return (args) => {
    const source = getSource?.() ?? planLaneSource(args.active.data.current);
    const containers = new Map(args.droppableContainers.map((container) => [String(container.id), container]));
    const horizontal = isHorizontal(args.pointerCoordinates);
    return pointerWithin(args).flatMap((collision) => {
      const id = String(collision.id);
      const container = containers.get(id);
      const target = container?.data.current?.laneDrop as LaneTarget | undefined;
      if (target && source && target.taskId === source.taskId) return [];
      if (horizontal && insideSourceSpan(id, source)) return [];
      const eligible = Boolean(horizontal && target && source?.groupKey && target.groupKey === source.groupKey && target.dateKey === source.dateKey);
      const isLane = Boolean(target);
      const rank = eligible ? 0 : horizontal ? isLane ? 2 : 1 : isLane ? 1 : 0;
      const rect = container?.rect.current;
      const laneSide = args.pointerCoordinates && rect ? args.pointerCoordinates.x < rect.left + rect.width / 2 ? 'before' : 'after' : undefined;
      return [{ collision, rank, laneSide }];
    }).sort((a, b) => a.rank - b.rank).map(({ collision, laneSide }) => laneSide ? { ...collision, data: { ...collision.data, laneSide } } : collision);
  };
}

export function planLaneDrop(event: PlanDragEvent, horizontal = horizontalPlanDrag(event.delta), source = planLaneSource(event.active.data.current)): PlanLaneDrop | null {
  if (!event.over || !horizontal) return null;
  const target = event.over.data.current?.laneDrop as LaneTarget | undefined;
  if (!source?.groupKey || !target?.groupKey || !target.taskId || !target.groupTaskIds?.length) return null;
  if (source.groupKey !== target.groupKey || source.dateKey !== target.dateKey || source.taskId === target.taskId) return null;
  const collision = event.collisions?.find((item) => String(item.id) === String(event.over!.id));
  const side = collision?.data?.laneSide === 'before' ? 'before' : collision?.data?.laneSide === 'after' ? 'after' : event.delta.x >= 0 ? 'after' : 'before';
  return { groupKey: target.groupKey, sourceTaskId: source.taskId, targetTaskId: target.taskId, taskIds: [...target.groupTaskIds], side };
}

type PlanDropTask = Parameters<typeof applyDrop>[0];
/** The schedule patch for dropping a task on a target id. offset is the grabbed segment's minutes after the task start. */
export function planDropPatch(task: PlanDropTask, offset: number, target: string): SchedulePatch | null {
  const patch = applyDrop(task, target);
  if (!patch || !offset || !task.scheduledStart) return patch;
  // Grabbing a continuation moves the grabbed day's segment, not the original first day.
  if (target.startsWith('slot:') && patch.scheduledStart) {
    patch.scheduledStart = addMinutes(patch.scheduledStart, -offset);
    patch.scheduledEnd = task.scheduledEnd ? addMinutes(patch.scheduledStart, minutesBetween(task.scheduledStart, task.scheduledEnd)) : null;
    patch.dueDate = patch.scheduledStart.slice(0, 10);
  } else if ((target.startsWith('dayhead:') || target.startsWith('cell:')) && patch.dueDate) {
    const dayOffset = Math.round(minutesBetween(`${task.scheduledStart.slice(0, 10)}T00:00`, addMinutes(task.scheduledStart, offset).slice(0, 10) + 'T00:00') / 1440);
    return applyDrop(task, `cell:${addDays(patch.dueDate, -dayOffset)}`);
  }
  return patch;
}

export type PlanDropDrag = { task: PlanDropTask; offset?: number; source?: PlanLaneSource | null };
/** The one drop result a drag shows and commits: a lane reorder, a schedule move, or nothing. */
export type PlanDropCandidate = { kind: 'lane'; overId: string; drop: PlanLaneDrop } | { kind: 'move'; overId: string; patch: SchedulePatch };

export function planDropCandidate(event: PlanDragEvent, horizontal: boolean, drag: PlanDropDrag | null): PlanDropCandidate | null {
  if (!drag || !event.over) return null;
  const overId = String(event.over.id);
  const source = drag.source ?? planLaneSource(event.active.data.current);
  if (event.over.data.current?.laneDrop) {
    const drop = planLaneDrop(event, horizontal, source);
    return drop ? { kind: 'lane', overId, drop } : null;
  }
  if (horizontal && insideSourceSpan(overId, source)) return null;
  const patch = planDropPatch(drag.task, drag.offset ?? 0, overId);
  return patch ? { kind: 'move', overId, patch } : null;
}

/** Equal keys mean the same visible result, so handlers can skip redundant state updates. */
export function planDropCandidateKey(candidate: PlanDropCandidate | null) {
  if (!candidate) return '';
  return candidate.kind === 'lane' ? `lane|${candidate.overId}|${candidate.drop.side}` : `move|${candidate.overId}`;
}

/** Commit what was last shown while the pointer is still on that target; a release elsewhere is recomputed, and a release over nothing commits nothing. */
export function planFinalDropCandidate(event: DragEndEvent, horizontal: boolean, drag: PlanDropDrag | null, last: PlanDropCandidate | null): PlanDropCandidate | null {
  if (!drag || !event.over) return null;
  return last && last.overId === String(event.over.id) ? last : planDropCandidate(event, horizontal, drag);
}

const weekdayIds = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const overlayInset = 8;

export function weekdayIdOf(iso: string) {
  const [year, month, day] = iso.split('-').map(Number);
  return weekdayIds[new Date(year, month - 1, day).getDay()];
}

export function formatPlanDay(iso: string, locale: string) {
  const [year, month, day] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric' }).format(new Date(year, month - 1, day));
}

function blocksScroll(testId: string) {
  return (element: Element) => element.getAttribute('data-testid') !== testId;
}

/** Narrow month and week drags opt out of the horizontal scroller. Everything else stays Boolean(dragging), including a null drag while resizing. */
export function planAutoScroll(mode: 'day' | 'week' | 'month', narrow: boolean, dragging: unknown): boolean | AutoScrollOptions {
  if (!narrow || !dragging) return Boolean(dragging);
  if (mode === 'month') {
    return {
      threshold: { x: 0.2, y: 0.1 },
      acceleration: 1,
      interval: 16,
      canScroll: blocksScroll('month-horizontal-scroll'),
    };
  }
  if (mode === 'week') return { canScroll: blocksScroll('calendar-horizontal-scroll') };
  return Boolean(dragging);
}

/** Keeps the drag overlay 8px inside the viewport. Rects are pre-transform, matching dnd-kit modifiers. */
export const clampPlanDragOverlay: Modifier = ({ transform, overlayNodeRect, windowRect }) => {
  if (!overlayNodeRect || !windowRect) return transform;
  let x = transform.x;
  let y = transform.y;
  const minLeft = windowRect.left + overlayInset;
  const maxRight = windowRect.right - overlayInset;
  const minTop = windowRect.top + overlayInset;
  const maxBottom = windowRect.bottom - overlayInset;
  const left = overlayNodeRect.left + x;
  const right = overlayNodeRect.right + x;
  const top = overlayNodeRect.top + y;
  const bottom = overlayNodeRect.bottom + y;
  if (left < minLeft) x += minLeft - left;
  else if (right > maxRight) x -= right - maxRight;
  if (top < minTop) y += minTop - top;
  else if (bottom > maxBottom) y -= bottom - maxBottom;
  if (x === transform.x && y === transform.y) return transform;
  return { ...transform, x, y };
};
