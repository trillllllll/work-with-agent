import { nextRecurrenceDate, type RecurrenceRule } from '../../domain/recurrence.js';

const hour = 3_600_000;
const day = 24 * hour;
const formatter = (timeZone: string) => new Intl.DateTimeFormat('sv-SE', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23',
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
function wallAt(format: Intl.DateTimeFormat, ms: number) {
  const parts = Object.fromEntries(format.formatToParts(ms).map(part => [part.type, part.value]));
  return [`${parts.year}-${parts.month}-${parts.day}`, `${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}`] as const;
}

export function scheduleWallTime(timeZone: string, instant: string) {
  return wallAt(formatter(timeZone), Date.parse(instant));
}

function occurrence(format: Intl.DateTimeFormat, date: string, wallTime: string) {
  const local = Date.parse(`${date}T${wallTime}Z`);
  // Probe both sides of offset changes, including date-line jumps. An overlap
  // has two exact candidates. A gap uses the first candidate on its far side.
  const options = new Set<number>();
  for (const sample of [local - 2 * day, local, local + 2 * day]) {
    const [sampleDate, sampleTime] = wallAt(format, sample);
    const offset = Date.parse(`${sampleDate}T${sampleTime}Z`) - sample;
    options.add(local - offset);
  }
  const candidates = [...options].sort((a, b) => a - b);
  const wanted = date + wallTime;
  const first = candidates.find(ms => wallAt(format, ms).join('') >= wanted);
  if (first === undefined) throw new RangeError('Unresolvable wall time');
  return new Date(first).toISOString();
}

export function dueOccurrences(
  row: { nextDueAt: string; nextDate: string; timeZone: string; wallTime: string; repeat: RecurrenceRule },
  now: string,
) {
  const format = formatter(row.timeZone);
  let { nextDueAt, nextDate } = row;
  if (row.repeat.unit !== 'month') {
    // Skip whole calendar periods in old backlogs. Keep two days of slack
    // around the current local date for offset changes.
    const [today] = wallAt(format, Date.parse(now));
    const step = row.repeat.step * (row.repeat.unit === 'week' ? 7 : 1);
    const elapsed = (Date.parse(today) - Date.parse(nextDate)) / day;
    const skip = Math.max(0, Math.floor((elapsed - 2) / step));
    if (skip) {
      nextDate = nextRecurrenceDate({ unit: 'day', step: skip * step }, nextDate);
      nextDueAt = occurrence(format, nextDate, row.wallTime);
    }
  }
  let dueAt = nextDueAt;
  do {
    dueAt = nextDueAt;
    nextDate = nextRecurrenceDate(row.repeat, nextDate);
    nextDueAt = occurrence(format, nextDate, row.wallTime);
  } while (nextDueAt <= now);
  return { dueAt, nextDate, nextDueAt };
}
