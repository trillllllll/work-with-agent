import type { Task } from './api.js';
import { oldestOverdue } from './plan-focus.js';
import { isOverdue, occursOn } from './schedule.js';

type FocusTask = Pick<Task, 'id' | 'title' | 'status' | 'scheduledStart' | 'scheduledEnd' | 'dueDate'> & { parentId?: string | null };

/** The v2 inbox groups, in display order. */
export const inboxSectionOrder = ['need', 'today', 'later'] as const;
export type InboxSection = (typeof inboxSectionOrder)[number];

/**
 * Maps the reference's groups onto real task state: overdue → "needs attention first";
 * scheduled today or in progress ('doing') → "today"; everything else → "sort later".
 */
export function inboxSection(task: FocusTask, today: string): InboxSection {
  if (isOverdue(task, today)) return 'need';
  if (occursOn(task, today) || task.status === 'doing') return 'today';
  return 'later';
}

/** Whole days a task is overdue (0 when it is not overdue or is done). */
export function overdueDays(task: FocusTask, today: string): number {
  return oldestOverdue([task], today)?.days ?? 0;
}

export type InboxFocus = {
  /** Open root tasks in the inbox (subtasks travel with their root). */
  total: number;
  /** The task overdue the longest; the v2 focus line names it. */
  overdue: { title: string; days: number } | null;
  /** Open root tasks in the "today" group. */
  today: number;
  /** Open root tasks in the "sort later" group. */
  later: number;
};

/** Open roots: tasks whose parent is not in the list. Done tasks sit in the existing done fold. */
export function openRoots<T extends FocusTask>(tasks: readonly T[]): T[] {
  const ids = new Set(tasks.map((task) => task.id));
  return tasks.filter((task) => task.status !== 'done' && (!task.parentId || !ids.has(task.parentId)));
}

/**
 * Counts for the v2 inbox focus line, the same groups the list shows.
 * Display only: it never changes task order, parents or folding.
 */
export function inboxFocus(tasks: readonly FocusTask[], today: string): InboxFocus {
  const roots = openRoots(tasks);
  const count = (section: InboxSection) => roots.filter((task) => inboxSection(task, today) === section).length;
  const oldest = oldestOverdue(roots, today);
  return {
    total: roots.length,
    overdue: oldest ? { title: oldest.task.title, days: oldest.days } : null,
    today: count('today'),
    later: count('later'),
  };
}
