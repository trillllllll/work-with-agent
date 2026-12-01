import { describe, expect, it } from 'vitest';
import type { Task } from './api.js';
import { oldestOverdue, planAgenda, planFocus } from './plan-focus.js';

const task = (id: string, patch: Partial<Task>) => ({ id, title: id, status: 'todo', scheduledStart: null, scheduledEnd: null, dueDate: null, ...patch }) as Task;
const timed = (id: string, start: string, end: string, status: Task['status'] = 'todo') => task(id, { scheduledStart: start, scheduledEnd: end, dueDate: start.slice(0, 10), status });

// Same timeline as the v2 reference fixture (Friday 2026-10-23, now 13:20), with neutral ids instead of its sample titles.
const day = [
  timed('morning', '2026-10-23T09:00', '2026-10-23T09:30', 'done'),
  timed('current', '2026-10-23T13:00', '2026-10-23T13:45'),
  timed('next', '2026-10-23T14:00', '2026-10-23T15:00'),
  timed('later', '2026-10-23T16:00', '2026-10-23T16:30'),
  timed('last', '2026-10-23T17:00', '2026-10-23T17:30'),
  timed('tomorrow', '2026-10-24T08:30', '2026-10-24T09:30'),
  task('all-day', { dueDate: '2026-10-23' }),
];

describe('plan focus', () => {
  it('finds the next item, the one in progress and the timed items left today', () => {
    const focus = planFocus(day, '2026-10-23T13:20');
    expect(focus.next?.id).toBe('next');
    expect(focus.nextInMinutes).toBe(40);
    expect(focus.current?.id).toBe('current');
    expect(focus.remaining).toBe(4);
  });

  it('ignores done tasks, other days and all-day tasks', () => {
    const focus = planFocus(day, '2026-10-23T17:40');
    expect(focus.next).toBeNull();
    expect(focus.current).toBeNull();
    expect(focus.remaining).toBe(0);
  });

  it('treats a task that starts exactly now as in progress, not next', () => {
    const focus = planFocus(day, '2026-10-23T14:00');
    expect(focus.current?.id).toBe('next');
    expect(focus.next?.id).toBe('later');
    expect(focus.nextInMinutes).toBe(120);
  });
});

describe('plan agenda', () => {
  it('lists all-day items, then the timed items of the day by start, including done ones', () => {
    const agenda = planAgenda(day, '2026-10-23');
    expect(agenda.allDay.map((item) => item.id)).toEqual(['all-day']);
    expect(agenda.timed.map((item) => item.task.id)).toEqual(['morning', 'current', 'next', 'later', 'last']);
    expect(agenda.timed.every((item) => !item.continued)).toBe(true);
  });

  it('keeps a task that started the day before as a continued item', () => {
    const overnight = timed('overnight', '2026-10-22T23:00', '2026-10-23T01:00');
    const agenda = planAgenda([overnight], '2026-10-23');
    expect(agenda.timed).toEqual([{ task: overnight, continued: true }]);
    expect(planAgenda([overnight], '2026-10-24').timed).toEqual([]);
  });
});

describe('oldest overdue', () => {
  it('returns the open task overdue the longest with whole days', () => {
    const result = oldestOverdue([
      task('a', { dueDate: '2026-10-22' }),
      task('b', { dueDate: '2026-10-20' }),
      task('c', { dueDate: '2026-10-18', status: 'done' }),
      task('d', { dueDate: '2026-10-23' }),
    ], '2026-10-23');
    expect(result?.task.id).toBe('b');
    expect(result?.days).toBe(3);
  });

  it('is null without overdue tasks', () => {
    expect(oldestOverdue([task('a', { dueDate: '2026-10-23' }), task('b', {})], '2026-10-23')).toBeNull();
  });
});
