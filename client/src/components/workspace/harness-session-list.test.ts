import { describe, expect, it } from 'vitest';
import { formatActivityTime, holdOrder, needsApproval } from './harness-session-list.js';

// 本地时区的合成时间，避免依赖运行机器的时区。
const now = new Date(2026, 11, 1, 15, 30);
const local = (...parts: [number, number, number, number?, number?]) => new Date(parts[0], parts[1], parts[2], parts[3] ?? 0, parts[4] ?? 0).toISOString();

describe('formatActivityTime', () => {
  it('shows the time of day for today', () => {
    expect(formatActivityTime(local(2026, 11, 1, 9, 5), now, 'zh-CN')).toBe('09:05');
  });
  it('shows yesterday as a word', () => {
    expect(formatActivityTime(local(2026, 10, 30, 23, 59), now, 'zh-CN')).toBe('昨天');
    expect(formatActivityTime(local(2026, 10, 30, 8), now, 'en')).toBe('Yesterday');
  });
  it('shows month and day this year and adds the year before that', () => {
    expect(formatActivityTime(local(2026, 2, 4), now, 'zh-CN')).toBe('3月4日');
    expect(formatActivityTime(local(2025, 11, 31), now, 'zh-CN')).toBe('2025年12月31日');
  });
  it('returns null for an invalid time', () => {
    expect(formatActivityTime('invalid', now, 'zh-CN')).toBeNull();
  });
});

describe('holdOrder', () => {
  it('keeps the previous positions while content changes order', () => {
    expect(holdOrder(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['a', 'b', 'c']);
  });
  it('drops removed rows and appends new rows in their new order', () => {
    expect(holdOrder(['a', 'b', 'c'], ['d', 'c', 'a', 'e'])).toEqual(['a', 'c', 'd', 'e']);
  });
  it('uses the new order when nothing was shown before', () => {
    expect(holdOrder([], ['b', 'a'])).toEqual(['b', 'a']);
  });
});

describe('needsApproval', () => {
  it('counts only online, unarchived sessions waiting for approval', () => {
    expect(needsApproval({ online: true, activity: 'approval' })).toBe(true);
    expect(needsApproval({ online: false, activity: 'approval' })).toBe(false);
    expect(needsApproval({ online: true, activity: 'running' })).toBe(false);
    expect(needsApproval({ online: true, activity: 'approval', archived: true })).toBe(false);
  });
});
