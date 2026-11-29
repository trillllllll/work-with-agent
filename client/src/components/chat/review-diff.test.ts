import { describe, expect, it } from 'vitest';
import type { AppReviewEntity, AppReviewField } from '../../../../server/src/domain/task-batch-types.js';
import { diffCounts, diffTree, flatten, isLongField, opOf, referenceTitle, scheduleText, textSegments, toneOf, valueKind } from './review-diff.js';

function field(key: string, before: unknown, after: unknown, beforeText = String(before ?? '未设置'), afterText = String(after ?? '未设置')): AppReviewField {
  return { key, label: key, before, after, beforeText, afterText };
}

function task(id: string, operation: string, fields: AppReviewField[], title = id): AppReviewEntity {
  return {
    entityType: 'task', entityId: id, operation, origin: 'explicit', fields,
    titleBefore: operation === 'create' ? null : title, titleAfter: operation === 'delete' ? null : title,
    revisionBefore: operation === 'create' ? null : 1, revisionAfter: operation === 'create' ? 1 : 2,
  };
}

describe('review diff model', () => {
  it('nests a new child under its parent from the same proposal and shows the parent once', () => {
    const parent = task('p', 'update', [field('scheduledStart', '2026-10-15T14:00', '2026-10-15T19:00'), field('scheduledEnd', '2026-10-15T15:00', '2026-10-15T20:00')], '安排核验');
    const child = task('c', 'create', [field('title', null, '核验子任务'), field('parentId', null, 'p')], '核验子任务');
    const roots = diffTree([child, parent]);
    expect(roots.map((node) => node.entity.entityId)).toEqual(['p']);
    expect(roots[0].op).toBe('update');
    expect(roots[0].fields.map((item) => item.key)).toEqual(['scheduledStart', 'scheduledEnd']);
    expect(roots[0].children.map((node) => node.entity.entityId)).toEqual(['c']);
    // The nested position already says where the child goes.
    expect(roots[0].children[0].fields.map((item) => item.key)).toEqual(['title']);
    expect(flatten(roots).map((node) => node.entity.entityId)).toEqual(['p', 'c']);
  });

  it('keeps a child at the root when its parent is not part of the review', () => {
    const child = task('c', 'create', [field('parentId', null, 'unchanged-parent')]);
    const roots = diffTree([child]);
    expect(roots).toHaveLength(1);
    expect(roots[0].fields.map((item) => item.key)).toEqual(['parentId']);
    expect(referenceTitle([child], 'unchanged-parent', 'after')).toBeNull();
  });

  it('does not nest under a deleted task and breaks parent cycles', () => {
    const gone = task('g', 'delete', [field('deletedAt', null, '2026-10-15T00:00:00.000Z')]);
    const orphan = task('o', 'update', [field('parentId', null, 'g')]);
    const a = task('a', 'update', [field('parentId', null, 'b')]);
    const b = task('b', 'update', [field('parentId', null, 'a')]);
    const roots = diffTree([gone, orphan, a, b]);
    expect(flatten(roots)).toHaveLength(4);
    expect(roots.find((node) => node.entity.entityId === 'g')?.fields).toEqual([]);
    expect(roots.map((node) => node.entity.entityId)).toContain('o');
  });

  it('labels tense from the API state and never claims a proposal was executed', () => {
    expect(toneOf('pending')).toBe('will');
    expect(toneOf('approving')).toBe('will');
    expect(toneOf('rejecting')).toBe('will');
    expect(toneOf('executed')).toBe('done');
    expect(toneOf('rejected')).toBe('not');
    expect(toneOf('failed')).toBe('not');
    for (const state of ['unknown', 'superseded', 'unreadable', 'capability_removed'] as const) expect(toneOf(state)).toBe('plain');
  });

  it('tells an unset value from a cleared one', () => {
    expect(valueKind(null)).toBe('unset');
    expect(valueKind(undefined)).toBe('unset');
    expect(valueKind('')).toBe('cleared');
    expect(valueKind([])).toBe('cleared');
    expect(valueKind('x')).toBe('value');
    expect(valueKind(0)).toBe('value');
  });

  it('marks only the changed middle of long text', () => {
    expect(textSegments('周一下班前补齐，并同步', '评审会后补齐，并同步给测试')).toEqual({ prefix: '', was: '周一下班前补齐，并同步', now: '评审会后补齐，并同步给测试', suffix: '' });
    expect(textSegments('如有缺失请在周一下班前补齐', '如有缺失请在评审会后补齐')).toEqual({ prefix: '如有缺失请在', was: '周一下班前', now: '评审会后', suffix: '补齐' });
    expect(textSegments('同样', '同样')).toEqual({ prefix: '同样', was: '', now: '', suffix: '' });
    expect(isLongField(field('description', 'a', 'b'))).toBe(true);
    expect(isLongField(field('title', 'a', 'b'))).toBe(false);
    expect(isLongField(field('title', 'a', 'x'.repeat(41)))).toBe(true);
  });

  it('formats schedule times and counts operations', () => {
    expect(scheduleText('scheduledStart', '2026-10-15T19:00', 'raw')).toBe('2026-10-15 19:00');
    expect(scheduleText('dueDate', '2026-10-15', 'raw')).toBe('raw');
    const entities = [task('p', 'update', [field('scheduledStart', 'a', 'b'), field('scheduledEnd', 'a', 'b')]), task('c', 'create', [field('title', null, 'c')]), task('d', 'delete', []), task('r', 'restore', [])];
    expect(diffCounts(entities)).toEqual({ create: 1, update: 1, delete: 1, other: 1, fields: 2 });
    expect(opOf({ ...entities[0], operation: 'mystery' })).toBe('update');
  });

  it('resolves references inside the review and marks created ones', () => {
    const created = task('n', 'create', [], '新父任务');
    expect(referenceTitle([created], 'n', 'after')).toEqual({ title: '新父任务', created: true });
    expect(referenceTitle([created], null, 'after')).toBeNull();
  });
});
