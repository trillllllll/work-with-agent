import { expect, it } from 'vitest';
import { dueOccurrences, scheduleWallTime } from './calendar.js';

it('pushes a nonexistent wall time through the spring gap and restores the original phase', () => {
  const timeZone = 'America/New_York';
  const nextDueAt = '2026-03-07T07:30:00.000Z';
  const [nextDate, wallTime] = scheduleWallTime(timeZone, nextDueAt);
  expect(dueOccurrences({ nextDueAt, nextDate, wallTime, timeZone, repeat: { unit: 'day', step: 1 } }, '2026-03-08T08:00:00.000Z'))
    .toEqual({ dueAt: '2026-03-08T07:30:00.000Z', nextDate: '2026-03-09', nextDueAt: '2026-03-09T06:30:00.000Z' });
});

it('selects the earlier instant during an autumn overlap', () => {
  expect(dueOccurrences({
    nextDueAt: '2026-10-31T05:30:00.000Z', nextDate: '2026-10-31', wallTime: '01:30:00.000',
    timeZone: 'America/New_York', repeat: { unit: 'day', step: 1 },
  }, '2026-11-01T07:00:00.000Z')).toMatchObject({
    dueAt: '2026-11-01T05:30:00.000Z', nextDueAt: '2026-11-02T06:30:00.000Z',
  });
});

it('keeps the clamped month-day anchor across missed months', () => {
  expect(dueOccurrences({
    nextDueAt: '2026-01-31T12:00:00.000Z', nextDate: '2026-01-31', wallTime: '12:00:00.000',
    timeZone: 'UTC', repeat: { unit: 'month', step: 1 },
  }, '2026-04-01T00:00:00.000Z')).toEqual({
    dueAt: '2026-03-28T12:00:00.000Z', nextDate: '2026-04-28', nextDueAt: '2026-04-28T12:00:00.000Z',
  });
});
