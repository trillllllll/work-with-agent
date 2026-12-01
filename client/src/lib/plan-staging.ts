import type { Task } from './api.js';
import { isOverdue, scheduleDateKey, type SchedulePatch } from './schedule.js';
import { oldestOverdue } from './plan-focus.js';

/** Separate counts: an overdue dated task is never an unplanned task. */
export function mobileTrayTasks(tasks: readonly Task[], today: string) {
  const open = tasks.filter(task => task.status !== 'done');
  return {
    unplanned: open.filter(task => !scheduleDateKey(task)),
    overdue: open.filter(task => isOverdue(task, today)).sort((a, b) => (oldestOverdue([b], today)?.days ?? 0) - (oldestOverdue([a], today)?.days ?? 0) || a.id.localeCompare(b.id)),
  };
}

export function addStagedTask(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? [...ids] : [...ids, id];
}

/** The writer returns the acknowledged task after invalidation. A rejected, cancelled,
 * void or mismatched result must not discard a staged ID or imply any schedule was saved. */
export function stagedDropAcknowledged(id: string, patch: SchedulePatch, result: Task | undefined | void): boolean {
  return Boolean(result && result.id === id && scheduleDateKey(result) &&
    (patch.dueDate === undefined || result.dueDate === patch.dueDate) &&
    (patch.scheduledStart === undefined || result.scheduledStart === patch.scheduledStart) &&
    (patch.scheduledEnd === undefined || result.scheduledEnd === patch.scheduledEnd));
}
