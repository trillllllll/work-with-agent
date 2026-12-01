/** Zoom and pan maths for figure viewports. Pure so it can be tested without a layout engine. */

export type FigureSize = { width: number; height: number };
/** A caller may allow zooming below fit. The learning view stops at fit. */
export type FigureViewportSize = FigureSize & { minimumFitRatio?: number };
export type FigureInsets = { top: number; right: number; bottom: number; left: number };
/** `scale` 1 draws one SVG user unit per CSS pixel; x/y place the figure's top-left corner inside the box. */
export type FigureView = { scale: number; x: number; y: number };
export type FigureRect = { x: number; y: number; width: number; height: number };
/** Centre of the usable viewport, in unscaled coordinates relative to the drawing's top-left. */
export type FigureAnchor = { scale: number; centerX: number; centerY: number };
export type FigureBookmark = FigureAnchor | 'fit';

export const FIGURE_MAX_SCALE = 3;
export const FIGURE_ZOOM_STEP = 1.25;
/** Below this the labels of an assistant-drawn figure stop being readable on a phone (≈ the old 560px min-width). */
export const FIGURE_READABLE_SCALE = 0.45;
const EPSILON = 0.002;

/** Scale that shows the whole figure inside the box. Never above 100%, so small or low-resolution figures are not blown up. */
export function fitScale(box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  if (!(content.width > 0 && content.height > 0)) return 1;
  const width = Math.max(1, box.width - inset.left - inset.right), height = Math.max(1, box.height - inset.top - inset.bottom);
  return Math.min(1, width / content.width, height / content.height);
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function minimumScale(box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  return fitScale(box, content, inset) * (box.minimumFitRatio ?? 1);
}

/** Keeps the scale within the viewport limits, centres an axis that fits and stops panning past the figure's edges. */
export function clampView(view: FigureView, box: FigureViewportSize, content: FigureSize, inset: FigureInsets): FigureView {
  const scale = clamp(view.scale, minimumScale(box, content, inset), FIGURE_MAX_SCALE);
  const axis = (offset: number, size: number, length: number, start: number, end: number) => {
    const room = length - start - end;
    return size <= room ? start + (room - size) / 2 : clamp(offset, length - end - size, start);
  };
  return {
    scale,
    x: axis(view.x, content.width * scale, box.width, inset.left, inset.right),
    y: axis(view.y, content.height * scale, box.height, inset.top, inset.bottom),
  };
}

export function fittedView(box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  return clampView({ scale: fitScale(box, content, inset), x: 0, y: 0 }, box, content, inset);
}

function viewportCenter(box: FigureSize, inset: FigureInsets) {
  return { x: (box.width + inset.left - inset.right) / 2, y: (box.height + inset.top - inset.bottom) / 2 };
}

export function figureAnchor(view: FigureView, box: FigureSize, inset: FigureInsets): FigureAnchor {
  const center = viewportCenter(box, inset);
  return { scale: view.scale, centerX: (center.x - view.x) / view.scale, centerY: (center.y - view.y) / view.scale };
}

export function restoreFigureView(bookmark: FigureBookmark, box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  if (bookmark === 'fit') return fittedView(box, content, inset);
  const scale = clamp(bookmark.scale, minimumScale(box, content, inset), FIGURE_MAX_SCALE);
  const center = viewportCenter(box, inset);
  return clampView({ scale, x: center.x - bookmark.centerX * scale, y: center.y - bookmark.centerY * scale }, box, content, inset);
}

export function isFitted(view: FigureView, box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  return Math.abs(view.scale - fitScale(box, content, inset)) < EPSILON;
}

export function canZoom(view: FigureView, direction: 1 | -1, box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  return direction > 0 ? view.scale < FIGURE_MAX_SCALE - EPSILON : view.scale > minimumScale(box, content, inset) + EPSILON;
}

/** Zooms so the content point under `point` (box coordinates) stays put. */
export function zoomAt(view: FigureView, scale: number, point: { x: number; y: number }, box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  const next = clamp(scale, minimumScale(box, content, inset), FIGURE_MAX_SCALE);
  const ratio = next / view.scale;
  return clampView({ scale: next, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio }, box, content, inset);
}

/** One button press around the box centre. Zooming out to within a few percent of the fit lands exactly on it. */
export function zoomStep(view: FigureView, direction: 1 | -1, box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  const fit = fitScale(box, content, inset);
  let scale = direction > 0 ? view.scale * FIGURE_ZOOM_STEP : view.scale / FIGURE_ZOOM_STEP;
  if (direction < 0 && view.scale > fit + EPSILON && scale < fit * 1.04) scale = fit;
  return zoomAt(view, scale, { x: box.width / 2, y: box.height / 2 }, box, content, inset);
}

export function panView(view: FigureView, dx: number, dy: number, box: FigureViewportSize, content: FigureSize, inset: FigureInsets) {
  return clampView({ scale: view.scale, x: view.x + dx, y: view.y + dy }, box, content, inset);
}

/**
 * Opening view: the whole figure when it stays readable; otherwise a readable scale centred on
 * the focus rectangle (the current knowledge point), so a phone never opens on an unreadable thumbnail.
 */
export function initialView(box: FigureViewportSize, content: FigureSize, inset: FigureInsets, focus?: FigureRect | null): FigureView {
  if (fitScale(box, content, inset) >= FIGURE_READABLE_SCALE) return fittedView(box, content, inset);
  const scale = Math.min(1, FIGURE_READABLE_SCALE);
  const target = focus ?? { x: 0, y: 0, width: content.width, height: content.height };
  return clampView({ scale, x: box.width / 2 - (target.x + target.width / 2) * scale, y: box.height / 2 - (target.y + target.height / 2) * scale }, box, content, inset);
}

/** Pans the least amount that brings a content rectangle (e.g. a focused node) inside the box minus `margin`. */
export function revealView(view: FigureView, rect: FigureRect, box: FigureViewportSize, content: FigureSize, inset: FigureInsets, margin: FigureInsets) {
  const left = view.x + rect.x * view.scale, top = view.y + rect.y * view.scale;
  const right = left + rect.width * view.scale, bottom = top + rect.height * view.scale;
  const shift = (start: number, end: number, min: number, max: number) => start < min ? min - start : end > max ? max - end : 0;
  return panView(view, shift(left, right, margin.left, box.width - margin.right), shift(top, bottom, margin.top, box.height - margin.bottom), box, content, inset);
}

/** Which edges hide part of the figure, for the edge shading hint. */
export function hiddenEdges(view: FigureView, box: FigureViewportSize, content: FigureSize) {
  return {
    left: view.x < -1, top: view.y < -1,
    right: view.x + content.width * view.scale > box.width + 1,
    bottom: view.y + content.height * view.scale > box.height + 1,
  };
}

/** Intrinsic size of a sanitized figure: viewBox first, then width/height attributes. */
export function svgContentSize(svg: { getAttribute(name: string): string | null }): FigureSize | null {
  const box = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (box?.length === 4 && box[2] > 0 && box[3] > 0) return { width: box[2], height: box[3] };
  const width = parseFloat(svg.getAttribute('width') ?? ''), height = parseFloat(svg.getAttribute('height') ?? '');
  return width > 0 && height > 0 ? { width, height } : null;
}
