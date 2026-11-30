import { describe, expect, it } from 'vitest';
import { activeFilterCount, pageCount, pageSelection, toggleId, togglePage } from './selection.js';

describe('library selection helpers', () => {
  it('adds an id once and removes it again', () => {
    expect(toggleId([], 'a', true)).toEqual(['a']);
    expect(toggleId(['a'], 'a', true)).toEqual(['a']);
    expect(toggleId(['a', 'b'], 'a', false)).toEqual(['b']);
  });

  it('selects the page while keeping selections from other pages', () => {
    expect(togglePage(['x'], ['a', 'b'], true)).toEqual(['x', 'a', 'b']);
    expect(togglePage(['x', 'a', 'b'], ['a', 'b'], false)).toEqual(['x']);
  });

  it('reports none, some or all for the current page', () => {
    expect(pageSelection([], [])).toBe('none');
    expect(pageSelection(['x'], ['a', 'b'])).toBe('none');
    expect(pageSelection(['a'], ['a', 'b'])).toBe('some');
    expect(pageSelection(['a', 'b', 'x'], ['a', 'b'])).toBe('all');
  });

  it('counts type, linked list and each tag as filters', () => {
    expect(activeFilterCount({ kind: '', taskTopicId: '', tagIds: [] })).toBe(0);
    expect(activeFilterCount({ kind: 'text', taskTopicId: 'inbox', tagIds: ['t1', 't2'] })).toBe(4);
  });

  it('always has at least one page', () => {
    expect(pageCount(0, 40)).toBe(1);
    expect(pageCount(40, 40)).toBe(1);
    expect(pageCount(41, 40)).toBe(2);
  });
});
