// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { compactNavEdges, compactNavStepTarget } from './compact-nav-scroll.js';

describe('compact nav edges', () => {
  it('reserves nothing when the list fits the whole area', () => {
    expect(compactNavEdges(0, 600, 600, 600)).toEqual({ overflow: false, up: false, down: false });
    expect(compactNavEdges(0, 600.5, 600, 600)).toEqual({ overflow: false, up: false, down: false });
  });

  it('decides overflow from the whole area, so showing the slots cannot flip it back', () => {
    // 600px 内容、620px 区域：放得下，即使箭头区出现后滚动区只剩 580px 也不判溢出。
    expect(compactNavEdges(0, 600, 580, 620).overflow).toBe(false);
    expect(compactNavEdges(0, 900, 360, 400).overflow).toBe(true);
  });

  it('shows only the arrow whose direction still has content', () => {
    expect(compactNavEdges(0, 900, 360, 400)).toEqual({ overflow: true, up: false, down: true });
    expect(compactNavEdges(200, 900, 360, 400)).toEqual({ overflow: true, up: true, down: true });
    expect(compactNavEdges(540, 900, 360, 400)).toEqual({ overflow: true, up: true, down: false });
  });

  it('tolerates fractional scroll positions from display scaling', () => {
    expect(compactNavEdges(539.4, 900, 360, 400).down).toBe(false);
    expect(compactNavEdges(0.6, 900, 360, 400).up).toBe(false);
  });
});

describe('compact nav step target', () => {
  const tops = [42, 240, 440, 640, 800];

  it('moves down to the next group top and up to the previous one', () => {
    expect(compactNavStepTarget(0, 900, 360, tops, 1)).toBe(42);
    expect(compactNavStepTarget(42, 900, 360, tops, 1)).toBe(240);
    expect(compactNavStepTarget(240, 900, 360, tops, -1)).toBe(42);
    expect(compactNavStepTarget(42, 900, 360, tops, -1)).toBe(0);
  });

  it('clamps to the scroll range', () => {
    expect(compactNavStepTarget(440, 900, 360, tops, 1)).toBe(540);
    expect(compactNavStepTarget(540, 900, 360, tops, 1)).toBe(540);
    expect(compactNavStepTarget(0, 900, 360, tops, -1)).toBe(0);
  });

  it('pages by 80% when a group is taller than the visible area', () => {
    expect(compactNavStepTarget(0, 2000, 200, [600], 1)).toBe(160);
    expect(compactNavStepTarget(600, 2000, 200, [], -1)).toBe(440);
  });
});
