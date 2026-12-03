// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentOwnsPan, drawerSettleDuration, drawerSettlesOpen, NavigationDrawerMotion, VelocityTracker } from './navigation-drawer-motion.js';

describe('contentOwnsPan', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the gesture with a horizontal scroller at either boundary and leaves outside targets to navigation', () => {
    const ordinary = { closest: () => null, clientWidth: 350, scrollWidth: 350, parentElement: null };
    const table = { ...ordinary, scrollWidth: 600, scrollLeft: 0, parentElement: ordinary };
    const cell = { ...ordinary, parentElement: table };
    vi.stubGlobal('getComputedStyle', (node: unknown) => ({ overflowX: node === table ? 'auto' : 'visible' }));
    expect(contentOwnsPan(cell as unknown as Element)).toBe(true);
    table.scrollLeft = table.scrollWidth - table.clientWidth;
    expect(contentOwnsPan(cell as unknown as Element)).toBe(true);
    expect(contentOwnsPan(ordinary as unknown as Element)).toBe(false);
  });
});

describe('drawerSettlesOpen', () => {
  it('opens on a rightward flick that travelled far enough', () => {
    expect(drawerSettlesOpen(80, 320, 1.2)).toBe(true);
  });
  it('keeps short flicks closed', () => {
    expect(drawerSettlesOpen(30, 320, 1.2)).toBe(false);
  });
  it('closes on a leftward flick even past halfway', () => {
    expect(drawerSettlesOpen(250, 320, -0.8)).toBe(false);
  });
  it('settles on the nearer side when released slowly', () => {
    expect(drawerSettlesOpen(120, 320, 0)).toBe(false);
    expect(drawerSettlesOpen(200, 320, 0)).toBe(true);
  });
  it('ignores velocity when the browser cancelled the touch', () => {
    expect(drawerSettlesOpen(80, 320, 2, true)).toBe(false);
    expect(drawerSettlesOpen(240, 320, -2, true)).toBe(true);
  });
});

describe('drawerSettleDuration', () => {
  it('finishes faster after a fast flick and stays within bounds', () => {
    expect(drawerSettleDuration(240, 3, false)).toBe(170);
    expect(drawerSettleDuration(240, 0, false)).toBe(340);
    expect(drawerSettleDuration(100, 0.9, false)).toBeGreaterThan(170);
  });
  it('skips the animation for reduced motion', () => {
    expect(drawerSettleDuration(240, 0, true)).toBe(0);
  });
});

describe('VelocityTracker', () => {
  it('measures recent movement', () => {
    const tracker = new VelocityTracker();
    for (let t = 0; t <= 50; t += 10) tracker.push(t, t * 2);
    expect(tracker.velocity(55)).toBeCloseTo(2);
  });
  it('treats a finger that paused before lifting as stopped', () => {
    const tracker = new VelocityTracker();
    tracker.push(0, 0);
    tracker.push(16, 40);
    expect(tracker.velocity(200)).toBe(0);
  });
  it('only keeps the last ~90ms of samples', () => {
    const tracker = new VelocityTracker();
    tracker.push(0, 0);
    tracker.push(100, 300);
    tracker.push(150, 310);
    tracker.push(200, 320);
    expect(tracker.velocity(205)).toBeCloseTo(0.2);
  });
});


describe('left and right drawer motion', () => {
  afterEach(() => vi.unstubAllGlobals());
  for (const side of ['left', 'right'] as const) {
    it(`paints the ${side} sheet under the finger and restores its starting state on cancel`, () => {
      const node = () => Object.assign(new EventTarget(), {
        offsetWidth: 280, dataset: {}, children: [], style: { setProperty: vi.fn() }, ownerDocument: new EventTarget(),
      });
      const sheet = node(), veil = node();
      vi.stubGlobal('window', globalThis);
      vi.stubGlobal('matchMedia', () => ({ matches: true }));
      vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 1; });
      vi.stubGlobal('cancelAnimationFrame', () => {});
      const motion = new NavigationDrawerMotion(side);
      motion.onClosed = vi.fn();
      motion.beginDrag();
      motion.setSheet(sheet as unknown as HTMLElement);
      motion.setVeil(veil as unknown as HTMLElement);
      motion.drag(200);
      expect(sheet.style.setProperty).toHaveBeenLastCalledWith('--nav-drawer-x', side === 'left' ? '-80px' : '80px');
      expect(veil.style).toHaveProperty(side, '199px');
      motion.release(2, true);
      expect(motion.onClosed).toHaveBeenCalledOnce();
      motion.drag(200);
      motion.release(0, false);
      expect(sheet.style.setProperty).toHaveBeenLastCalledWith('--nav-drawer-x', '0px');
      motion.drag(10);
      motion.release(-2, true);
      expect(sheet.style.setProperty).toHaveBeenLastCalledWith('--nav-drawer-x', '0px');
      expect(motion.onClosed).toHaveBeenCalledOnce();
      motion.setSheet(null);
      motion.setVeil(null);
    });
  }

  it('only dismisses a click whose pointer started and ended on this backdrop', () => {
    const doc = Object.assign(new EventTarget(), { elementFromPoint: vi.fn() });
    class TestElement extends EventTarget {
      ownerDocument = doc;
      offsetWidth = 320;
      dataset = {};
      children = [];
      style = { setProperty: vi.fn() };
      getBoundingClientRect() { return { width: this.offsetWidth }; }
      contains(node: unknown) { return node === this; }
    }
    const sheet = new TestElement(), backdrop = new TestElement();
    vi.stubGlobal('Node', TestElement);
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const motion = new NavigationDrawerMotion();
    const close = vi.spyOn(motion, 'close').mockImplementation(() => {});
    motion.prepareOpen();
    motion.setSheet(sheet as unknown as HTMLElement);
    motion.setVeil(backdrop as unknown as HTMLElement);
    const pointer = (type: string, target: TestElement, id = 1) => {
      const event = Object.assign(new Event(type), { pointerId: id, isPrimary: true, button: 0, clientX: 20, clientY: 30 });
      Object.defineProperty(event, 'target', { value: target });
      doc.dispatchEvent(event);
    };
    const click = () => backdrop.dispatchEvent(new Event('click'));
    doc.elementFromPoint.mockReturnValue(backdrop);
    pointer('pointerdown', sheet);
    pointer('pointerup', backdrop);
    click();
    pointer('pointerdown', backdrop);
    pointer('pointercancel', backdrop);
    pointer('pointerup', backdrop);
    click();
    pointer('pointerdown', backdrop);
    pointer('pointerup', backdrop, 2);
    click();
    pointer('pointerdown', backdrop);
    // Touch capture can report the backdrop even when the finger lifts over the sheet.
    doc.elementFromPoint.mockReturnValue(sheet);
    pointer('pointerup', backdrop);
    click();
    expect(close).not.toHaveBeenCalled();
    doc.elementFromPoint.mockReturnValue(backdrop);
    pointer('pointerdown', backdrop);
    pointer('pointerup', backdrop);
    click();
    click();
    expect(close).toHaveBeenCalledOnce();
    motion.setSheet(null);
  });
});
