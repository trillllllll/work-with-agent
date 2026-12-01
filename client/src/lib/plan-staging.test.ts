import { describe, expect, it } from 'vitest';
import type { Task } from './api.js';
import { addStagedTask, mobileTrayTasks, stagedDropAcknowledged } from './plan-staging.js';
import { applyDrop } from './schedule.js';

const task = (id: string, patch: Partial<Task> = {}) => ({ id, title: id, status: 'todo', dueDate: null, scheduledStart: null, scheduledEnd: null, estimatedMinutes: null, ...patch }) as Task;
const today = '2026-10-23';

describe('mobile planning staging', () => {
  it('counts unplanned separately from overdue, excludes done, and keeps oldest overdue first', () => {
    const tasks = [task('queue'), task('done', { status: 'done' }), task('today', { dueDate: today }), task('recent', { dueDate: '2026-10-22' }), task('old', { dueDate: '2026-10-19' }), task('done-old', { status: 'done', dueDate: '2026-10-18' }), task('range', { scheduledStart: '2026-10-22T23:00', scheduledEnd: '2026-10-23T01:00' })];
    const result = mobileTrayTasks(tasks, today);
    expect(result.unplanned.map(t => t.id)).toEqual(['queue']);
    expect(result.overdue.map(t => t.id)).toEqual(['old', 'recent']);
    expect(mobileTrayTasks([tasks[1], tasks[2]], today)).toEqual({ unplanned: [], overdue: [] });
  });
  it('keeps all staged IDs in insertion order without duplicates', () => {
    let ids: string[] = [];
    for (const id of ['b', 'a', 'b', 'c', 'd']) ids = addStagedTask(ids, id);
    expect(ids).toEqual(['b', 'a', 'c', 'd']);
    expect(ids.slice(0, 3)).toEqual(['b', 'a', 'c']);
  });
  it('only acknowledges the exact returned schedule, never a failed or mismatched write', () => {
    const source = task('queue', { estimatedMinutes: 90 });
    const patch = applyDrop(source, `slot:${today}:10:00`)!;
    expect(patch).toEqual({ dueDate: today, scheduledStart: `${today}T10:00`, scheduledEnd: `${today}T11:30` });
    expect(stagedDropAcknowledged(source.id, patch, undefined)).toBe(false);
    expect(stagedDropAcknowledged(source.id, patch, source)).toBe(false);
    expect(stagedDropAcknowledged(source.id, patch, task('another', patch))).toBe(false);
    expect(stagedDropAcknowledged(source.id, patch, { ...source, ...patch, scheduledEnd: `${today}T11:00` })).toBe(false);
    expect(stagedDropAcknowledged(source.id, patch, { ...source, ...patch })).toBe(true);
    const unschedule = applyDrop(source, 'unschedule')!;
    expect(stagedDropAcknowledged(source.id, unschedule, source)).toBe(false);
  });
});
