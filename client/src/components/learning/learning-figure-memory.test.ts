import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { learningFigureMemory } from './learning-figure-memory.js';

const values = new Map<string, string>();
const anchor = { scale: 1.5, centerX: 720, centerY: 125 };
const memory = (scope = 'account A', map = 'map A', revision = 1, mode: 'inline' | 'fullscreen' = 'inline') =>
  learningFigureMemory(scope, map, revision, mode)!;

describe('learning figure view preference', () => {
  beforeEach(() => {
    values.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('stores only version and geometry, isolated by scope, map, artwork revision and mode', () => {
    expect(memory().read()).toBeNull();
    memory().write(anchor);
    expect(JSON.parse([...values.values()][0])).toEqual({ version: 1, view: anchor });
    expect(memory().read()).toEqual(anchor);
    for (const other of [memory('account B'), memory(undefined, 'map B'), memory(undefined, undefined, 2), memory(undefined, undefined, 1, 'fullscreen')]) {
      expect(other.read()).toBeNull();
      other.write('fit');
    }
    expect(memory().read()).toEqual(anchor);
    memory().write('fit');
    expect(memory().read()).toBe('fit');
    expect(learningFigureMemory(undefined, 'map A', 1, 'inline')).toBeUndefined();
  });

  it('ignores damaged, out-of-range and unknown-version records', () => {
    memory().write(anchor);
    const key = [...values.keys()][0];
    for (const invalid of ['{', 'null', '[]', '{"version":2,"view":"fit"}', '{"version":1,"view":[]}',
      ...[{ ...anchor, scale: 0 }, { ...anchor, scale: 4 }, { ...anchor, centerX: -1 }, { ...anchor, centerY: '20' }].map(view => JSON.stringify({ version: 1, view }))]) {
      values.set(key, invalid);
      expect(memory().read()).toBeNull();
    }
  });

  it('works without browser storage access', () => {
    vi.stubGlobal('localStorage', {
      getItem() { throw new Error('Storage is disabled'); },
      setItem() { throw new Error('Storage is full'); },
    });
    expect(memory().read()).toBeNull();
    expect(() => memory().write(anchor)).not.toThrow();
  });
});
