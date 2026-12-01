import { describe, expect, it } from 'vitest';
import type { Task } from './api.js';
import { inboxFocus, inboxSection } from './inbox-focus.js';

const task = (id: string, patch: Partial<Task> = {}) => ({ id, title: id, status: 'todo', scheduledStart: null, scheduledEnd: null, dueDate: null, ...patch }) as Task;

describe('inbox focus', () => {
  it('maps the reference groups onto real state: overdue, today or doing, the rest', () => {
    // Same shape as the v2 fixture: 1 overdue, 3 for today (one only "doing"), 5 for later, plus a done task.
    const focus = inboxFocus([
      task('overdue', { dueDate: '2026-10-22' }),
      task('timed', { scheduledStart: '2026-10-23T14:00', scheduledEnd: '2026-10-23T14:30', dueDate: '2026-10-23' }),
      task('doing', { status: 'doing' }),
      task('due-today', { dueDate: '2026-10-23' }),
      task('a'), task('b'), task('c'), task('d'), task('e', { dueDate: '2026-10-30' }),
      task('done', { status: 'done', dueDate: '2026-10-20' }),
    ], '2026-10-23');
    expect(focus).toEqual({ total: 9, overdue: { title: 'overdue', days: 1 }, today: 3, later: 5 });
  });

  it('has no overdue focus when nothing is overdue', () => {
    expect(inboxFocus([task('a'), task('b', { dueDate: '2026-10-23' })], '2026-10-23')).toEqual({ total: 2, overdue: null, today: 1, later: 1 });
  });

  it('counts an overdue task that is also doing only as overdue', () => {
    expect(inboxFocus([task('a', { status: 'doing', dueDate: '2026-10-01' })], '2026-10-23')).toMatchObject({ total: 1, today: 0, later: 0 });
  });

  it('counts roots only: subtasks travel with their root, orphans count as roots', () => {
    const focus = inboxFocus([
      task('root', { dueDate: '2026-10-23' }),
      task('child', { parentId: 'root', dueDate: '2026-10-01' }),
      task('orphan', { parentId: 'not-loaded' }),
    ], '2026-10-23');
    expect(focus).toEqual({ total: 2, overdue: null, today: 1, later: 1 });
  });

  it('places each task in one group', () => {
    expect(inboxSection(task('a', { dueDate: '2026-10-22' }), '2026-10-23')).toBe('need');
    expect(inboxSection(task('b', { status: 'doing' }), '2026-10-23')).toBe('today');
    expect(inboxSection(task('c', { dueDate: '2026-10-23' }), '2026-10-23')).toBe('today');
    expect(inboxSection(task('d'), '2026-10-23')).toBe('later');
  });
});
