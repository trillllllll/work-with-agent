/** Follow-the-finger motion for the mobile task detail sheet.
 *  At rest the sheet's box is exactly what is visible (3/4 of the viewport or all of it),
 *  so its scroller and footer are never pushed off screen. While a finger drags it, the
 *  sheet briefly spans the whole viewport and moves with a transform, then settles back
 *  to a real top. Positions are written straight to the DOM so a drag never re-renders React. */
import { VelocityTracker } from './navigation-drawer-motion.js';

export type TaskSheetSnap = 'half' | 'full';
export type TaskSheetTarget = TaskSheetSnap | 'close';

/** Share of the viewport the sheet covers when it opens. */
export const TASK_SHEET_HALF = 0.75;
export const TASK_SHEET_FLING = 0.5; // px/ms
const DRAG_SLOP = 8;
const OVERDRAG = 0.3;

/** The half sheet's top edge, in px from the top of the viewport. */
export function taskSheetHalfTop(viewportHeight: number) {
  return Math.round(viewportHeight * (1 - TASK_SHEET_HALF));
}

/** How far below the half position a release closes the sheet. */
export function taskSheetCloseDistance(viewportHeight: number) {
  return Math.max(96, Math.round(viewportHeight * TASK_SHEET_HALF * 0.3));
}

/** Where a released sheet goes. `top` is where its top edge was let go; velocity is px/ms, positive downward. */
export function taskSheetSettle(top: number, viewportHeight: number, velocity: number, from: TaskSheetSnap): TaskSheetTarget {
  const half = taskSheetHalfTop(viewportHeight);
  const closeAt = half + taskSheetCloseDistance(viewportHeight);
  if (velocity < -TASK_SHEET_FLING) return 'full';
  if (velocity > TASK_SHEET_FLING) {
    // A quick flick down from full stops at half; only a flick that already passed half closes.
    if (from === 'full' && top < half + DRAG_SLOP) return 'half';
    return top > half + DRAG_SLOP * 3 ? 'close' : 'half';
  }
  if (top >= closeAt) return 'close';
  return top < half / 2 ? 'full' : 'half';
}

/** A drag may move the sheet a little past full (with resistance) and down off the screen. */
export function taskSheetDragTop(rawTop: number, viewportHeight: number) {
  if (rawTop < 0) return rawTop * OVERDRAG;
  return Math.min(rawTop, viewportHeight);
}

export function taskSheetSettleDuration(distance: number, velocity: number, reducedMotion: boolean) {
  if (reducedMotion) return 0;
  return Math.round(Math.min(320, Math.max(160, distance / Math.max(Math.abs(velocity), 1) * 1.6)));
}

/** Where a drag may start: the grip and the sheet header. Controls inside them still get taps. */
const dragRegion = '[data-task-sheet-drag]';
const ownedByContent = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"]';

function viewportHeight() {
  const value = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--assistant-viewport-height'));
  return Number.isFinite(value) && value > 0 ? value : window.visualViewport?.height ?? window.innerHeight;
}

export class TaskSheetMotion {
  /** Snap changes after a release, a grip tap or a reset. */
  onSnap: (snap: TaskSheetSnap) => void = () => {};
  /** A drag took over the sheet from its resting position. The owner records which
   *  drawer session the gesture belongs to, so its close never outlives that session. */
  onDragStart: () => void = () => {};
  /** A drag-down asked to close. The owner runs its normal close path (unsaved-edit guard included). */
  onRequestClose: () => void = () => {};
  private sheet: HTMLElement | null = null;
  private snap: TaskSheetSnap = 'half';
  private timer = 0;
  private frame = 0;
  /** Bumped whenever a new motion takes over, so a superseded settle's frame or timer does nothing. */
  private generation = 0;
  /** Where the sheet is heading; differs from `snap` only while a settle is in flight. */
  private heading: TaskSheetSnap = 'half';
  private suppressClick = false;
  private detach: (() => void) | null = null;
  private readonly reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

  get current() { return this.snap; }

  attach(sheet: HTMLElement | null) {
    if (sheet === this.sheet) return;
    this.release();
    this.sheet = sheet;
    if (!sheet) return;
    this.snap = 'half';
    this.heading = 'half';
    this.place(this.snap);
    this.detach = this.listen(sheet);
  }

  /** Grip button or keyboard: move to a snap with the same easing a drag release uses. */
  moveTo(snap: TaskSheetSnap) {
    const sheet = this.sheet;
    if (!sheet || snap === this.heading) return;
    const from = this.takeOver();
    this.settle(snap, from, 0, viewportHeight());
  }

  /** Recompute the half position after a rotation, a resize or the keyboard opening. */
  relayout() {
    if (this.sheet && !this.sheet.hasAttribute('data-dragging')) this.place(this.snap);
  }

  /** Stop whatever is moving the sheet (entrance animation, a settle in flight, a close bounce) exactly where it is
   *  drawn now, and switch to the drag layout from that spot. Returns the drawn top edge. */
  private takeOver() {
    const sheet = this.sheet!;
    const top = sheet.getBoundingClientRect().top - (sheet.offsetParent?.getBoundingClientRect().top ?? 0);
    this.generation += 1;
    window.clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    // The entrance animation's translate would add to the drag transform; drop it once its position is read.
    for (const animation of sheet.getAnimations()) animation.cancel();
    this.beginTravel(top);
    return top;
  }

  private release() {
    this.generation += 1;
    window.clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    this.detach?.();
    this.detach = null;
    const sheet = this.sheet;
    if (!sheet) return;
    delete sheet.dataset.dragging;
    for (const name of ['--task-sheet-top', '--task-sheet-shift', '--task-sheet-transition']) sheet.style.removeProperty(name);
    this.sheet = null;
  }

  private place(snap: TaskSheetSnap) {
    const sheet = this.sheet;
    if (!sheet) return;
    sheet.style.setProperty('--task-sheet-top', `${snap === 'full' ? 0 : taskSheetHalfTop(viewportHeight())}px`);
  }

  /** Switch to the drag layout: the full-height box, shifted so nothing moves on screen. */
  private beginTravel(top: number) {
    const sheet = this.sheet;
    if (!sheet) return;
    window.clearTimeout(this.timer);
    sheet.dataset.dragging = '';
    sheet.style.setProperty('--task-sheet-transition', 'none');
    sheet.style.setProperty('--task-sheet-top', '0px');
    sheet.style.setProperty('--task-sheet-shift', `${top}px`);
  }

  private follow(top: number) {
    this.sheet?.style.setProperty('--task-sheet-shift', `${top}px`);
  }

  private settle(target: TaskSheetTarget, from: number, velocity: number, height: number) {
    const sheet = this.sheet;
    if (!sheet) return;
    const to = target === 'full' ? 0 : target === 'half' ? taskSheetHalfTop(height) : height;
    const ms = taskSheetSettleDuration(Math.abs(to - from), velocity, this.reducedMotion?.matches ?? false);
    const generation = this.generation;
    const current = () => this.sheet === sheet && this.generation === generation;
    if (target !== 'close') this.heading = target;
    const finish = () => {
      if (!current()) return;
      if (target === 'close') {
        this.onRequestClose();
        // The close may be held by the unsaved-edit dialog; if the sheet is still here, bring it back.
        this.timer = window.setTimeout(() => { if (current()) { this.beginTravel(to); this.settle('half', to, 0, viewportHeight()); } }, 120);
        return;
      }
      delete sheet.dataset.dragging;
      sheet.style.setProperty('--task-sheet-transition', 'none');
      sheet.style.setProperty('--task-sheet-shift', '0px');
      this.snap = target;
      this.place(target);
      this.onSnap(target);
    };
    if (ms === 0) { this.follow(to); finish(); return; }
    sheet.getBoundingClientRect();
    sheet.style.setProperty('--task-sheet-transition', `transform ${ms}ms var(--nav-drawer-ease)`);
    this.frame = requestAnimationFrame(() => { if (current()) this.follow(to); });
    this.timer = window.setTimeout(finish, ms + 20);
  }

  private listen(sheet: HTMLElement) {
    const tracker = new VelocityTracker();
    let gesture: { id: number; x: number; y: number; top: number; height: number; from: TaskSheetSnap; dragging: boolean; target: Element } | null = null;
    const down = (event: PointerEvent) => {
      gesture = null;
      this.suppressClick = false;
      if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(dragRegion) || target.closest(ownedByContent)) return;
      // A new contact may land while a snap is still travelling; it only takes the sheet over once it really drags,
      // so a tap on a header button during the motion leaves the motion alone.
      gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, top: 0, height: viewportHeight(), from: this.snap, dragging: false, target };
      tracker.reset();
    };
    const move = (event: PointerEvent) => {
      if (!gesture || event.pointerId !== gesture.id) return;
      const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
      if (!gesture.dragging) {
        if (Math.abs(dx) > DRAG_SLOP && Math.abs(dx) > Math.abs(dy)) { gesture = null; return; }
        if (Math.abs(dy) < DRAG_SLOP) return;
        gesture.dragging = true;
        gesture.y = event.clientY;
        try { gesture.target.setPointerCapture?.(event.pointerId); } catch { /* The pointer may already be gone. */ }
        // Grab the sheet where it is drawn right now, even mid-settle or mid-entrance, and follow this finger from there.
        gesture.from = this.heading;
        gesture.top = this.takeOver();
        this.onDragStart();
      }
      const top = taskSheetDragTop(gesture.top + event.clientY - gesture.y, gesture.height);
      tracker.push(event.timeStamp, top);
      this.follow(top);
      event.preventDefault();
    };
    const up = (event: PointerEvent) => {
      if (!gesture || event.pointerId !== gesture.id) return;
      const current = gesture;
      gesture = null;
      if (!current.dragging) return;
      this.suppressClick = true;
      window.setTimeout(() => { this.suppressClick = false; }, 350);
      const top = taskSheetDragTop(current.top + event.clientY - current.y, current.height);
      const cancelled = event.type === 'pointercancel';
      const velocity = cancelled ? 0 : tracker.velocity(event.timeStamp);
      const target = cancelled ? current.from : taskSheetSettle(top, current.height, velocity, current.from);
      this.settle(target, top, velocity, current.height);
    };
    // Keyboard activation (detail 0) is never the tail of a drag.
    const blockClickAfterDrag = (event: MouseEvent) => { if (this.suppressClick && event.detail !== 0) { event.preventDefault(); event.stopPropagation(); } };
    const resize = () => this.relayout();
    sheet.addEventListener('pointerdown', down);
    sheet.addEventListener('pointermove', move);
    sheet.addEventListener('pointerup', up);
    sheet.addEventListener('pointercancel', up);
    sheet.addEventListener('click', blockClickAfterDrag, true);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    return () => {
      sheet.removeEventListener('pointerdown', down);
      sheet.removeEventListener('pointermove', move);
      sheet.removeEventListener('pointerup', up);
      sheet.removeEventListener('pointercancel', up);
      sheet.removeEventListener('click', blockClickAfterDrag, true);
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
    };
  }
}
