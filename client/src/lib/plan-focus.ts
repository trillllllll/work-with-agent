import type { Task } from './api.js';
import { isOverdue, minutesBetween, occursOn, scheduleLastDate } from './schedule.js';

type FocusTask = Pick<Task, 'id' | 'title' | 'status' | 'scheduledStart' | 'scheduledEnd' | 'dueDate'>;

export type PlanFocus<T extends FocusTask = FocusTask> = {
  /** First open timed task today that starts after now. */
  next: T | null;
  /** Minutes from now until `next` starts. */
  nextInMinutes: number;
  /** Open timed task today whose time range contains now (earliest start wins). */
  current: T | null;
  /** Open timed tasks starting today that have not ended yet (includes `current` and `next`). */
  remaining: number;
};

/**
 * The planning page focus line is computed only from real tasks:
 * the next timed item today, the one in progress and how many timed items are left today.
 * `now` is a local 'YYYY-MM-DDTHH:mm' string.
 */
export function planFocus<T extends FocusTask>(tasks: readonly T[], now: string): PlanFocus<T> {
  const today = now.slice(0, 10);
  const timed = tasks
    .filter((task) => task.status !== 'done' && task.scheduledStart && task.scheduledEnd && task.scheduledStart.slice(0, 10) === today)
    .sort((a, b) => a.scheduledStart!.localeCompare(b.scheduledStart!) || a.id.localeCompare(b.id));
  const current = timed.find((task) => task.scheduledStart! <= now && task.scheduledEnd! > now) ?? null;
  const next = timed.find((task) => task.scheduledStart! > now) ?? null;
  return {
    next,
    nextInMinutes: next ? minutesBetween(now, next.scheduledStart!) : 0,
    current,
    remaining: timed.filter((task) => task.scheduledEnd! > now).length,
  };
}

export type PlanAgenda<T extends FocusTask = FocusTask> = {
  /** Tasks dated on the day without a time, in id order. */
  allDay: T[];
  /** Timed tasks that occur on the day, by start time; `continued` when the task started on an earlier day. */
  timed: Array<{ task: T; continued: boolean }>;
};

/** The phone day agenda (v2 PlanAgenda): all-day items first, then the timed items of `day` by start. */
export function planAgenda<T extends FocusTask>(tasks: readonly T[], day: string): PlanAgenda<T> {
  const onDay = tasks.filter((task) => occursOn(task, day));
  return {
    allDay: onDay.filter((task) => !task.scheduledStart).sort((a, b) => a.id.localeCompare(b.id)),
    timed: onDay.filter((task) => task.scheduledStart)
      .sort((a, b) => a.scheduledStart!.localeCompare(b.scheduledStart!) || a.id.localeCompare(b.id))
      .map((task) => ({ task, continued: task.scheduledStart!.slice(0, 10) < day })),
  };
}

/** The open task that has been overdue the longest, with whole days overdue; null when nothing is overdue. */
export function oldestOverdue<T extends FocusTask>(tasks: readonly T[], today: string): { task: T; days: number } | null {
  let found: { task: T; last: string } | null = null;
  for (const task of tasks) {
    if (task.status === 'done' || !isOverdue(task, today)) continue;
    const last = scheduleLastDate(task)!;
    if (!found || last < found.last || (last === found.last && task.id < found.task.id)) found = { task, last };
  }
  if (!found) return null;
  return { task: found.task, days: Math.round(minutesBetween(`${found.last}T00:00`, `${today}T00:00`) / 1440) };
}
