import { describe, expect, it } from 'vitest';
import {
  FIGURE_MAX_SCALE, FIGURE_READABLE_SCALE, canZoom, clampView, fitScale, fittedView, hiddenEdges, initialView, isFitted, panView, revealView,
  figureAnchor, restoreFigureView, svgContentSize, zoomAt, zoomStep,
} from './figure-view.js';

const none = { top: 0, right: 0, bottom: 0, left: 0 };
const pad = { top: 8, right: 8, bottom: 8, left: 8 };
const wide = { width: 1280, height: 410 };
const desktop = { width: 616, height: 340 };
const phone = { width: 270, height: 220 };

describe('figure view', () => {
  it('restores the same drawing coordinates after resizing a viewport with an asymmetric dock', () => {
    const inset = { top: 16, right: 16, bottom: 72, left: 16 };
    const view = { scale: 1.4, x: -250, y: -99 };
    const anchor = figureAnchor(view, desktop, inset);
    const restored = restoreFigureView(anchor, desktop, wide, inset);
    expect(restored.scale).toBe(view.scale);
    expect(restored.x).toBeCloseTo(view.x, 12);
    expect(restored.y).toBeCloseTo(view.y, 12);
    const resized = restoreFigureView(anchor, phone, wide, inset);
    const resizedAnchor = figureAnchor(resized, phone, inset);
    expect(resizedAnchor.scale).toBe(anchor.scale);
    expect(resizedAnchor.centerX).toBeCloseTo(anchor.centerX, 12);
    expect(resizedAnchor.centerY).toBeCloseTo(anchor.centerY, 12);
    expect(resized.x).not.toBe(view.x);
    expect(resized.y).not.toBe(view.y);
  });

  it('clamps restored positions and refits to the current viewport', () => {
    const anchor = { scale: 1, centerX: 0, centerY: wide.height };
    expect(restoreFigureView(anchor, phone, wide, pad)).toEqual({ scale: 1, x: 8, y: phone.height - 8 - wide.height });
    const larger = { width: 1500, height: 800 };
    expect(restoreFigureView({ ...anchor, scale: 0.3 }, larger, wide, pad)).toEqual(fittedView(larger, wide, pad));
    expect(restoreFigureView('fit', phone, wide, pad)).toEqual(fittedView(phone, wide, pad));
  });

  it('fits the whole figure inside the padded box and never enlarges past 100%', () => {
    expect(fitScale(desktop, wide, pad)).toBeCloseTo(600 / 1280);
    expect(fitScale({ width: 2000, height: 1000 }, { width: 440, height: 150 }, pad)).toBe(1);
    const view = fittedView(desktop, wide, pad);
    expect(view.x).toBe(8);
    expect(view.y).toBeCloseTo((340 - 410 * view.scale) / 2);
    expect(isFitted(view, desktop, wide, pad)).toBe(true);
    expect(hiddenEdges(view, desktop, wide)).toEqual({ left: false, right: false, top: false, bottom: false });
  });

  it('zooms between the fit and 300% and keeps the point under the cursor in place', () => {
    const fit = fittedView(desktop, wide, pad);
    expect(canZoom(fit, -1, desktop, wide, pad)).toBe(false);
    expect(canZoom(fit, 1, desktop, wide, pad)).toBe(true);
    const point = { x: 300, y: 170 };
    const zoomed = zoomAt(fit, 1, point, desktop, wide, pad);
    const before = { x: (point.x - fit.x) / fit.scale, y: (point.y - fit.y) / fit.scale };
    expect((point.x - zoomed.x) / zoomed.scale).toBeCloseTo(before.x);
    expect((point.y - zoomed.y) / zoomed.scale).toBeCloseTo(before.y);
    expect(zoomAt(fit, 99, point, desktop, wide, pad).scale).toBe(FIGURE_MAX_SCALE);
    expect(zoomAt(fit, 0.01, point, desktop, wide, pad).scale).toBeCloseTo(fit.scale);
  });

  it('steps by 25% and lands exactly on the fit when zooming back out', () => {
    const fit = fittedView(desktop, wide, pad);
    const once = zoomStep(fit, 1, desktop, wide, pad);
    expect(once.scale).toBeCloseTo(fit.scale * 1.25);
    expect(isFitted(once, desktop, wide, pad)).toBe(false);
    const back = zoomStep(once, -1, desktop, wide, pad);
    expect(isFitted(back, desktop, wide, pad)).toBe(true);
  });

  it('shrinks a chat drawing below fit, then restores its fitted size in the next step', () => {
    for (const width of [320, 390, 1280]) {
      const box = { width, height: 420, minimumFitRatio: 0.5 };
      const drawing = { width: 500, height: 250 };
      const fit = fittedView(box, drawing, pad);
      expect(canZoom(fit, -1, box, drawing, pad)).toBe(true);
      const smaller = zoomStep(fit, -1, box, drawing, pad);
      expect(smaller.scale).toBeCloseTo(fit.scale * 0.8);
      expect(isFitted(zoomStep(smaller, 1, box, drawing, pad), box, drawing, pad)).toBe(true);
      const minimum = zoomAt(fit, 0, { x: 0, y: 0 }, box, drawing, pad);
      expect(minimum.scale).toBeCloseTo(fit.scale / 2);
      expect(canZoom(minimum, -1, box, drawing, pad)).toBe(false);
      expect(panView(minimum, 50, 150, box, drawing, pad)).toEqual(minimum);
    }
  });

  it('pans only within the figure and reports the hidden edges', () => {
    const view = { scale: 1, x: 8, y: 8 };
    expect(panView(view, 500, 0, desktop, wide, pad).x).toBe(8);
    const far = panView(view, -5000, -5000, desktop, wide, pad);
    expect(far.x).toBe(616 - 8 - 1280);
    expect(far.y).toBe(340 - 8 - 410);
    expect(hiddenEdges(far, desktop, wide)).toMatchObject({ left: true, right: false, top: true, bottom: false });
    expect(clampView({ scale: 1, x: 0, y: 0 }, desktop, { width: 300, height: 100 }, pad)).toEqual({ scale: 1, x: 158, y: 120 });
  });

  it('opens a wide figure on a phone at a readable scale centred on the current node', () => {
    const node = { x: 536, y: 146, width: 208, height: 52 };
    expect(fitScale(phone, wide, pad)).toBeLessThan(FIGURE_READABLE_SCALE);
    const view = initialView(phone, wide, pad, node);
    expect(view.scale).toBe(FIGURE_READABLE_SCALE);
    expect(view.x + (node.x + node.width / 2) * view.scale).toBeCloseTo(phone.width / 2);
    // On a desktop sheet the same figure opens whole.
    expect(isFitted(initialView(desktop, wide, pad, node), desktop, wide, pad)).toBe(true);
  });

  it('reveals a focused node with the smallest pan, leaving room for a bottom dock', () => {
    const view = { scale: 1, x: 0, y: 0 };
    const box = { width: 400, height: 300 };
    const margin = { top: 12, right: 12, bottom: 112, left: 12 };
    const next = revealView(view, { x: 600, y: 250, width: 100, height: 40 }, box, wide, none, margin);
    expect(next.x).toBe(-(700 - 388));
    expect(next.y).toBe(-(290 - 188));
    expect(revealView(view, { x: 20, y: 20, width: 50, height: 20 }, box, wide, none, margin)).toEqual(view);
  });

  it('reads the intrinsic size from viewBox, then width and height', () => {
    const attrs = (values: Record<string, string>) => ({ getAttribute: (name: string) => values[name] ?? null });
    expect(svgContentSize(attrs({ viewBox: '0 0 1280 410', width: '100%' }))).toEqual(wide);
    expect(svgContentSize(attrs({ viewBox: '0,0,400,120' }))).toEqual({ width: 400, height: 120 });
    expect(svgContentSize(attrs({ width: '320', height: '200px' }))).toEqual({ width: 320, height: 200 });
    expect(svgContentSize(attrs({ viewBox: '0 0 0 0' }))).toBeNull();
  });
});
