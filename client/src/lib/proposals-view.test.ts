import { describe, expect, it } from 'vitest';
import { proposalHash, proposalsListPath, proposalsView } from './proposals-view.js';

describe('proposals page views', () => {
  it('defaults #/proposals to the memory-only list and asks the server for that scope', () => {
    const view = proposalsView({});
    expect(view).toEqual({ mode: 'memory' });
    expect(proposalsListPath(view, 'pending')).toBe('/api/v1/proposals?status=pending&scope=memory');
    expect(proposalsListPath(view, 'applied')).toBe('/api/v1/proposals?status=applied&scope=memory');
  });

  it('keeps the full list reachable without the memory scope', () => {
    const view = proposalsView({ scope: 'all' });
    expect(view).toEqual({ mode: 'all' });
    expect(proposalsListPath(view, 'pending')).toBe('/api/v1/proposals?status=pending');
  });

  it('opens one proposal of any kind from a deep link, ahead of the scope', () => {
    const view = proposalsView({ id: 'p 1/2', scope: 'all' });
    expect(view).toEqual({ mode: 'single', id: 'p 1/2' });
    expect(proposalsListPath(view, 'pending')).toBe('/api/v1/proposals/p%201%2F2');
    expect(proposalHash('p 1/2')).toBe('/proposals?id=p%201%2F2');
    expect(proposalsView({ id: '  ' })).toEqual({ mode: 'memory' });
  });
});
