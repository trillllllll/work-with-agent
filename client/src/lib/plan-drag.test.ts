import { describe, expect, it } from 'vitest';
import type { CollisionDetection, DragEndEvent, DragOverEvent, Modifier } from '@dnd-kit/core';
import { clampPlanDragOverlay, createPlanCollisionDetection, createPlanDragSession, formatPlanDay, horizontalPlanDrag, nextPlanDragIntent, planActivatorPoint, planAutoScroll, planDropCandidate, planDropCandidateKey, planFinalDropCandidate, planLaneDrop, startPlanDragSession, trackPlanDragIntent, weekdayIdOf } from './plan-drag.js';

function scrollElement(testId: string | null): Element {
  return { getAttribute: (name: string) => (name === 'data-testid' ? testId : null) } as unknown as Element;
}

function modifierArgs(patch: Partial<Parameters<Modifier>[0]>): Parameters<Modifier>[0] {
  return {
    activatorEvent: null,
    active: null,
    activeNodeRect: null,
    draggingNodeRect: null,
    containerNodeRect: null,
    over: null,
    overlayNodeRect: null,
    scrollableAncestors: [],
    scrollableAncestorRects: [],
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1 },
    windowRect: null,
    ...patch,
  };
}

describe('plan drag labels', () => {
  it('maps local weekdays onto the plan weekday ids', () => {
    expect(weekdayIdOf('2026-10-12')).toBe('mon');
    expect(weekdayIdOf('2026-10-14')).toBe('wed');
    expect(weekdayIdOf('2026-10-16')).toBe('fri');
    expect(weekdayIdOf('2026-10-18')).toBe('sun');
  });

  it('formats the move-preview day without a year', () => {
    expect(formatPlanDay('2026-10-16', 'zh-CN')).toBe('10月16日');
    expect(formatPlanDay('2026-10-16', 'en-US')).toBe('October 16');
  });
});

describe('plan autoscroll', () => {
  const dragging = { id: 'task' };

  it('slows vertical scroll and skips the month scroller on a narrow month drag', () => {
    const options = planAutoScroll('month', true, dragging);
    expect(options).toMatchObject({ threshold: { x: 0.2, y: 0.1 }, acceleration: 1, interval: 16 });
    if (typeof options === 'boolean' || !options.canScroll) throw new Error('expected month canScroll');
    expect(options.canScroll(scrollElement('month-horizontal-scroll'))).toBe(false);
    expect(options.canScroll(scrollElement('calendar-horizontal-scroll'))).toBe(true);
    expect(options.canScroll(scrollElement('timeline-scroll'))).toBe(true);
    expect(options.canScroll(scrollElement(null))).toBe(true);
  });

  it('keeps default speed and skips only the week scroller on a narrow week drag', () => {
    const options = planAutoScroll('week', true, dragging);
    expect(options).toEqual({ canScroll: expect.any(Function) });
    if (typeof options === 'boolean' || !options.canScroll) throw new Error('expected week canScroll');
    expect(options.threshold).toBeUndefined();
    expect(options.acceleration).toBeUndefined();
    expect(options.interval).toBeUndefined();
    expect(options.canScroll(scrollElement('calendar-horizontal-scroll'))).toBe(false);
    expect(options.canScroll(scrollElement('month-horizontal-scroll'))).toBe(true);
    expect(options.canScroll(scrollElement('timeline-scroll'))).toBe(true);
    expect(options.canScroll(scrollElement(null))).toBe(true);
  });

  it('stays a boolean everywhere else, including a resize with no dragging task', () => {
    expect(planAutoScroll('month', false, dragging)).toBe(true);
    expect(planAutoScroll('week', false, dragging)).toBe(true);
    expect(planAutoScroll('day', true, dragging)).toBe(true);
    expect(planAutoScroll('day', false, dragging)).toBe(true);
    expect(planAutoScroll('month', true, null)).toBe(false);
    expect(planAutoScroll('week', true, null)).toBe(false);
    expect(planAutoScroll('day', true, null)).toBe(false);
    expect(planAutoScroll('month', false, null)).toBe(false);
  });
});

describe('plan overlay clamp', () => {
  const windowRect = { top: 0, left: 0, right: 412, bottom: 839, width: 412, height: 839 };

  it('pulls the overlay back inside an 8px inset when the right edge passes 412', () => {
    const overlayNodeRect = { top: 40, left: 250, right: 450, bottom: 96, width: 200, height: 56 };
    const next = clampPlanDragOverlay(modifierArgs({ transform: { x: 0, y: 0, scaleX: 1, scaleY: 1 }, overlayNodeRect, windowRect }));
    expect(overlayNodeRect.right + next.x).toBe(412 - 8);
    expect(next.y).toBe(0);
    expect(next.scaleX).toBe(1);
    expect(next.scaleY).toBe(1);
  });

  it('leaves the transform unchanged when the overlay sits inside the viewport', () => {
    const transform = { x: 6, y: -2, scaleX: 1, scaleY: 1 };
    const overlayNodeRect = { top: 32, left: 24, right: 180, bottom: 88, width: 156, height: 56 };
    const next = clampPlanDragOverlay(modifierArgs({ transform, overlayNodeRect, windowRect }));
    expect(next).toBe(transform);
  });
});


describe('plan lane drag', () => {
  const rect = { left: 0, top: 0, right: 100, bottom: 56, width: 100, height: 56 };
  const container = (id: string, laneDrop?: unknown) => ({
    id, key: id, disabled: false,
    data: { current: laneDrop ? { laneDrop } : {} },
    node: { current: null }, rect: { current: rect },
  });
  const lane = { groupKey: 'group', dateKey: '2026-10-16', taskId: 'b', groupTaskIds: ['a', 'b'] };
  const collisionArgs = (target = lane): Parameters<CollisionDetection>[0] => {
    const containers = [container('slot:2026-10-16:10:00'), container('lane:2026-10-16:b', target)] as unknown as Parameters<CollisionDetection>[0]['droppableContainers'];
    return {
      active: { data: { current: { task: { id: 'a' }, laneGroup: { groupKey: 'group', dateKey: '2026-10-16' } } } },
      collisionRect: rect,
      droppableRects: new Map(containers.map((item) => [item.id, rect])),
      droppableContainers: containers,
      pointerCoordinates: { x: 25, y: 20 },
    } as unknown as Parameters<CollisionDetection>[0];
  };
  const dragEvent = (delta: { x: number; y: number }, target = lane): DragOverEvent => ({
    delta,
    active: { data: { current: { task: { id: 'a' }, laneGroup: { groupKey: 'group', dateKey: '2026-10-16' } } } },
    over: { id: 'lane:2026-10-16:b', data: { current: { laneDrop: target } } },
    collisions: [{ id: 'lane:2026-10-16:b', data: { laneSide: 'before' } }],
  }) as unknown as DragOverEvent;

  it('requires a clear horizontal intent', () => {
    expect(horizontalPlanDrag({ x: 20, y: 2 })).toBe(true);
    expect(horizontalPlanDrag({ x: 8, y: 0 })).toBe(false);
    expect(horizontalPlanDrag({ x: 20, y: 20 })).toBe(false);
  });

  it('prefers a same-group lane only during horizontal dragging', () => {
    expect(createPlanCollisionDetection(() => false)(collisionArgs()).map((item) => item.id)).toEqual(['slot:2026-10-16:10:00', 'lane:2026-10-16:b']);
    const collisions = createPlanCollisionDetection(() => true)(collisionArgs());
    expect(collisions.map((item) => item.id)).toEqual(['lane:2026-10-16:b', 'slot:2026-10-16:10:00']);
    expect(collisions[0].data?.laneSide).toBe('before');
    expect(createPlanCollisionDetection(() => true)(collisionArgs({ ...lane, dateKey: '2026-10-17' }))[0].id).toBe('slot:2026-10-16:10:00');
  });

  it('creates a reorder-only drop for a valid same-group target', () => {
    expect(planLaneDrop(dragEvent({ x: 30, y: 2 }))).toEqual({ groupKey: 'group', sourceTaskId: 'a', targetTaskId: 'b', taskIds: ['a', 'b'], side: 'before' });
    expect(planLaneDrop(dragEvent({ x: 2, y: 30 }))).toBeNull();
    expect(planLaneDrop(dragEvent({ x: 30, y: 2 }, { ...lane, groupKey: 'other' }))).toBeNull();
    expect(planLaneDrop(dragEvent({ x: 30, y: 2 }, { ...lane, dateKey: '2026-10-17' }))).toBeNull();
  });
});

describe('plan drag intent', () => {
  // Diagonal jitter: |dx|/|dy| alternates between 1.4 and 1.1, straddling the 1.25 entry ratio.
  const jitter = Array.from({ length: 30 }, (_, index) => ({ x: -(20 + index * 4), y: (20 + index * 4) / (index % 2 ? 1.1 : 1.4) }));
  const flips = (values: boolean[]) => values.slice(1).filter((value, index) => value !== values[index]).length;

  it('holds the intent while a diagonal drag jitters around the threshold', () => {
    expect(flips(jitter.map(horizontalPlanDrag))).toBeGreaterThan(20);
    let horizontal = false;
    const intents = jitter.map((delta) => (horizontal = nextPlanDragIntent(horizontal, delta)));
    expect(flips(intents)).toBeLessThanOrEqual(1);
    expect(intents[intents.length - 1]).toBe(true);
  });

  it('enters like horizontalPlanDrag and leaves only on a clearly vertical or short drag', () => {
    expect(nextPlanDragIntent(false, { x: 20, y: 2 })).toBe(true);
    expect(nextPlanDragIntent(false, { x: 20, y: 17 })).toBe(false);
    expect(nextPlanDragIntent(true, { x: 20, y: 17 })).toBe(true);
    expect(nextPlanDragIntent(true, { x: 20, y: 26 })).toBe(false);
    expect(nextPlanDragIntent(true, { x: 6, y: 0 })).toBe(false);
  });

  it('tracks pointer travel from the press point and is stable when a frame repeats', () => {
    const session = createPlanDragSession();
    startPlanDragSession(session, { x: 100, y: 100 }, { taskId: 'a' });
    expect(trackPlanDragIntent(session, { x: 125, y: 102 })).toBe(true);
    expect(trackPlanDragIntent(session, { x: 125, y: 102 })).toBe(true);
    expect(trackPlanDragIntent(session, { x: 125, y: 118 })).toBe(true);
    expect(trackPlanDragIntent(session, null)).toBe(true);
    expect(trackPlanDragIntent(session, { x: 102, y: 140 })).toBe(false);
    const lazy = createPlanDragSession();
    expect(trackPlanDragIntent(lazy, { x: 0, y: 0 })).toBe(false);
    expect(lazy.origin).toEqual({ x: 0, y: 0 });
  });

  it('reads the press point from mouse and touch activators', () => {
    expect(planActivatorPoint({ clientX: 3, clientY: 4 } as unknown as Event)).toEqual({ x: 3, y: 4 });
    expect(planActivatorPoint({ touches: [{ clientX: 5, clientY: 6 }] } as unknown as Event)).toEqual({ x: 5, y: 6 });
    expect(planActivatorPoint(null)).toBeNull();
  });
});

describe('plan drop candidate', () => {
  const day = '2026-10-16';
  const rect = { left: 0, top: 0, right: 100, bottom: 56, width: 100, height: 56 };
  // Source "a" sits in a 10:00–11:00 group with "b"; frozen at drag start.
  const source = { taskId: 'a', groupKey: 'group', dateKey: day, startMin: 600, endMin: 660 };
  const task = { id: 'a', scheduledStart: `${day}T10:00`, scheduledEnd: `${day}T11:00`, dueDate: day, estimatedMinutes: null };
  const drag = { task, offset: 0, source };
  const laneOf = (taskId: string) => ({ groupKey: 'group', dateKey: day, taskId, groupTaskIds: ['a', 'b'] });
  const container = (id: string, laneDrop?: unknown) => ({ id, key: id, disabled: false, data: { current: laneDrop ? { laneDrop } : {} }, node: { current: null }, rect: { current: rect } });
  const collide = (horizontal: boolean, ids: [string, unknown?][]) => {
    const containers = ids.map(([id, laneDrop]) => container(id, laneDrop)) as unknown as Parameters<CollisionDetection>[0]['droppableContainers'];
    return createPlanCollisionDetection(() => horizontal, () => source)({
      active: { data: { current: { task, laneGroup: source } } },
      collisionRect: rect,
      droppableRects: new Map(containers.map((item) => [item.id, rect])),
      droppableContainers: containers,
      pointerCoordinates: { x: 75, y: 20 },
    } as unknown as Parameters<CollisionDetection>[0]).map((item) => String(item.id));
  };
  const event = (overId: string | null, laneDrop?: unknown, side: 'before' | 'after' = 'after'): DragEndEvent => ({
    delta: { x: 0, y: 0 },
    active: { data: { current: { task, laneGroup: source } } },
    over: overId ? { id: overId, data: { current: laneDrop ? { laneDrop } : {} } } : null,
    collisions: overId ? [{ id: overId, data: { laneSide: side } }] : [],
  }) as unknown as DragEndEvent;

  it('never offers the dragged card its own lane', () => {
    expect(collide(true, [[`lane:${day}:a`, laneOf('a')], [`slot:${day}:13:00`]])).toEqual([`slot:${day}:13:00`]);
    expect(collide(false, [[`lane:${day}:a`, laneOf('a')], [`slot:${day}:10:30`]])).toEqual([`slot:${day}:10:30`]);
  });

  it('drops slots inside the source group only during a horizontal drag', () => {
    expect(collide(true, [[`slot:${day}:10:30`], [`lane:${day}:b`, laneOf('b')]])).toEqual([`lane:${day}:b`]);
    expect(collide(true, [[`slot:${day}:10:30`]])).toEqual([]);
    expect(collide(false, [[`slot:${day}:10:30`], [`lane:${day}:b`, laneOf('b')]])).toEqual([`slot:${day}:10:30`, `lane:${day}:b`]);
    expect(collide(true, [['slot:2026-10-17:10:30']])).toEqual(['slot:2026-10-17:10:30']);
    expect(collide(true, [[`slot:${day}:11:00`]])).toEqual([`slot:${day}:11:00`]);
  });

  it('resolves to a lane reorder only with horizontal intent', () => {
    expect(planDropCandidate(event(`lane:${day}:b`, laneOf('b'), 'before'), true, drag)).toEqual({ kind: 'lane', overId: `lane:${day}:b`, drop: { groupKey: 'group', sourceTaskId: 'a', targetTaskId: 'b', taskIds: ['a', 'b'], side: 'before' } });
    expect(planDropCandidate(event(`lane:${day}:b`, laneOf('b')), false, drag)).toBeNull();
    expect(planDropCandidate(event(`lane:${day}:a`, laneOf('a')), true, drag)).toBeNull();
  });

  it('moves on slots with the duration kept, but not inside its own group when horizontal', () => {
    expect(planDropCandidate(event(`slot:${day}:13:00`), false, drag)).toEqual({ kind: 'move', overId: `slot:${day}:13:00`, patch: { dueDate: day, scheduledStart: `${day}T13:00`, scheduledEnd: `${day}T14:00` } });
    expect(planDropCandidate(event(`slot:${day}:10:30`), true, drag)).toBeNull();
    expect(planDropCandidate(event(`slot:${day}:10:30`), false, drag)?.kind).toBe('move');
    expect(planDropCandidate(event('slot:2026-10-17:10:30'), true, drag)).toMatchObject({ kind: 'move', patch: { dueDate: '2026-10-17', scheduledStart: '2026-10-17T10:30', scheduledEnd: '2026-10-17T11:30' } });
  });

  it('keeps unschedule, all-day and continuation semantics', () => {
    expect(planDropCandidate(event('unschedule'), true, drag)).toEqual({ kind: 'move', overId: 'unschedule', patch: { dueDate: null, scheduledStart: null, scheduledEnd: null } });
    expect(planDropCandidate(event(`allday:${day}`), false, drag)).toMatchObject({ patch: { dueDate: day, scheduledStart: null, scheduledEnd: null } });
    // Grabbing the second day of a 22:00 → 02:00 task and dropping it at 09:00 keeps the 4h block and moves its start back by the 2h offset.
    const overnight = { task: { ...task, scheduledStart: `${day}T22:00`, scheduledEnd: '2026-10-17T02:00' }, offset: 120, source: { taskId: 'a' } };
    expect(planDropCandidate(event('slot:2026-10-18:09:00'), false, overnight)).toMatchObject({ patch: { dueDate: '2026-10-18', scheduledStart: '2026-10-18T07:00', scheduledEnd: '2026-10-18T11:00' } });
  });

  it('has no candidate without a target or a drag', () => {
    expect(planDropCandidate(event(null), false, drag)).toBeNull();
    expect(planDropCandidate(event(`slot:${day}:13:00`), false, null)).toBeNull();
    expect(planDropCandidate(event('lane-more'), false, drag)).toBeNull();
    expect(planDropCandidateKey(null)).toBe('');
  });

  it('commits the last shown candidate on the same target and nothing over no target', () => {
    const shown = planDropCandidate(event(`lane:${day}:b`, laneOf('b'), 'before'), true, drag);
    expect(planFinalDropCandidate(event(`lane:${day}:b`, laneOf('b'), 'after'), true, drag, shown)).toBe(shown);
    expect(planFinalDropCandidate(event(`slot:${day}:13:00`), false, drag, shown)).toMatchObject({ kind: 'move', overId: `slot:${day}:13:00` });
    expect(planFinalDropCandidate(event(null), true, drag, shown)).toBeNull();
    expect(planFinalDropCandidate(event(`slot:${day}:13:00`), false, null, shown)).toBeNull();
    expect(planDropCandidateKey(shown)).toBe(`lane|lane:${day}:b|before`);
  });
});
