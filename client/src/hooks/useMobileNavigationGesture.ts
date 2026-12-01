import { useEffect, useRef } from 'react';
import { contentOwnsPan, atSystemEdge, VelocityTracker } from '@/lib/navigation-drawer-motion.js';

export type NavigationDrag = {
  /** Checked when a touch begins; false while the drawer is already open. Kept out of `enabled` so mounting the drawer mid-swipe does not drop the gesture. */
  available: (target: Element) => boolean;
  /** The swipe was recognised; mount the drawer under the finger. */
  start: () => void;
  /** Visible drawer width in px, measured from where the swipe was recognised. */
  move: (x: number) => void;
  /** Finger lifted (or the browser cancelled the touch); velocity is px/ms. */
  end: (velocity: number, cancelled: boolean) => void;
};

/** Observe touch input without taking scrolling, selection or dragging away from the page.
 *  Once a registered direction wins, the drawer follows the finger until it lifts. */
export function useMobileNavigationGesture(enabled: boolean, global: NavigationDrag, contextual?: NavigationDrag) {
  const handlers = useRef({ global, contextual });
  handlers.current = { global, contextual };
  useEffect(() => {
    if (!enabled) return;
    const tracker = new VelocityTracker();
    let gesture: { id: number; x: number; y: number; target: Element; time: number; origin: number | null; direction: number; drag?: NavigationDrag } | null = null;
    const finish = (velocity: number, cancelled: boolean) => {
      const drag = gesture?.drag;
      gesture = null;
      drag?.end(velocity, cancelled);
    };
    const reset = () => finish(0, true);
    const occupied = () => Boolean(document.querySelector('[data-dragging="true"]')) || window.getSelection()?.isCollapsed === false;
    const start = (event: TouchEvent) => {
      reset();
      if (event.touches.length !== 1 || occupied()) return;
      const target = event.target instanceof Element ? event.target : event.target instanceof Node ? event.target.parentElement : null;
      if (!target || contentOwnsPan(target) || target.closest('[data-slot="dialog-overlay"]')) return;
      const dialog = target.closest('[role="dialog"], [role="alertdialog"]');
      if (dialog && dialog.getAttribute('aria-modal') !== 'false' && !dialog.hasAttribute('data-mobile-nav-page')) return;
      const touch = event.touches[0];
      if (atSystemEdge(touch)) return;
      gesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY, target, time: event.timeStamp, origin: null, direction: 1 };
      tracker.reset();
    };
    const travel = (event: TouchEvent) => {
      if (!gesture) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch.identifier !== gesture.id) { reset(); return; }
      if (gesture.origin === null) {
        if (occupied() || !gesture.target.isConnected || event.timeStamp - gesture.time > 350) { reset(); return; }
        const dx = touch.clientX - gesture.x, dy = Math.abs(touch.clientY - gesture.y);
        if (dy >= 14 && dy >= Math.abs(dx) / 1.5) { reset(); return; }
        if (Math.abs(dx) < 12 || Math.abs(dx) < dy * 2) return;
        const drag = dx > 0 ? handlers.current.global : handlers.current.contextual;
        if (!drag?.available(gesture.target)) { reset(); return; }
        gesture.drag = drag;
        gesture.direction = Math.sign(dx);
        gesture.origin = gesture.x + gesture.direction * 12;
        drag.start();
      }
      const x = Math.max(0, (touch.clientX - gesture.origin) * gesture.direction);
      tracker.push(event.timeStamp, x);
      gesture.drag?.move(x);
    };
    const lift = (event: TouchEvent) => finish(tracker.velocity(event.timeStamp), false);
    const cancel = () => finish(0, true);
    // Touch events keep reporting after browser panning cancels pointer events.
    // Passive observation preserves native horizontal scrollers and pinch zoom.
    const options = { capture: true, passive: true };
    window.addEventListener('touchstart', start, options);
    window.addEventListener('touchmove', travel, options);
    window.addEventListener('touchend', lift, options);
    window.addEventListener('touchcancel', cancel, options);
    window.addEventListener('blur', cancel);
    window.addEventListener('hashchange', cancel);
    return () => {
      window.removeEventListener('touchstart', start, true);
      window.removeEventListener('touchmove', travel, true);
      window.removeEventListener('touchend', lift, true);
      window.removeEventListener('touchcancel', cancel, true);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('hashchange', cancel);
    };
  }, [enabled]);
}
