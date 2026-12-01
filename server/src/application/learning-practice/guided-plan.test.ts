import { describe, expect, it } from 'vitest';
import { chooseGuidedGoal, declaredPrerequisites } from './guided-plan.js';
const nodes = [
  { id: 'new', title: 'SQLite 事务回滚', status: 'todo' },
  { id: 'old', title: 'Pulsar 消费位置', status: 'review' },
  { id: 'due', title: '订阅确认', status: 'learning' },
];
const schedules = [{ nodeId: 'due', dueDay: '2026-11-30', lastVerifiedDay: '2026-11-20', paused: false }];
const today = '2026-12-02';
describe('one goal in the start card', () => {
  it('uses only labelled, directional dependencies, including the reverse label', () => {
    const data = ['data-edge-from="new" data-edge-to="due" data-edge-label="需要先学"', 'data-edge-from="old" data-edge-to="new" data-edge-label="先修于"', 'data-edge-from="new" data-edge-to="old" data-edge-label="相似"'];
    const edges = declaredPrerequisites('<svg>' + data.map(a => '<g ' + a + '/>').join('') + '</svg>');
    expect(edges).toEqual([{ before: 'due', after: 'new' }, { before: 'old', after: 'new' }]);
    expect(chooseGuidedGoal(nodes, schedules, [], edges, today, false)).toMatchObject({ nodeId: 'old', reason: 'prerequisite' });
  });
  it('protects time for new material even with a persistent backlog', () => {
    expect(chooseGuidedGoal(nodes, schedules, [], [], today, false)).toMatchObject({ nodeId: 'due', reason: 'due' });
    for (const [override, alreadyReviewed] of [[true, false], [false, true]]) {
      expect(chooseGuidedGoal(nodes, schedules, [], [], today, override, alreadyReviewed)).toMatchObject({ nodeId: 'new', intent: 'new' });
    }
  });
  it('honours a manual pause and considers previous observed work before calling a node new', () => {
    expect(chooseGuidedGoal(nodes, schedules.map(r => ({ ...r, paused: true })), [], [], today, false)).toMatchObject({ nodeId: 'old', reason: 'unverified' });
    expect(chooseGuidedGoal(nodes, [], [{ nodeId: 'new', submittedAt: '2026-12-01T08:00:00Z' }], [], today, true)?.nodeId).toBe('old');
    expect(chooseGuidedGoal([], [], [], [], today, false)).toBeNull();
  });
});
