import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Ellipsis, Expand, Minus, Plus, Shrink } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog.js';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.js';
import { LearningFigure } from './LearningFigure.js';
import type { LearningNode } from './learning-model.js';
import {
  FIGURE_MAX_SCALE, FIGURE_READABLE_SCALE, canZoom, clampView, fittedView, hiddenEdges, initialView, isFitted, panView, revealView,
  svgContentSize, zoomAt, zoomStep, type FigureInsets, type FigureSize, type FigureView,
} from './figure-view.js';

type Mode = 'inline' | 'fullscreen';
type FigureProps = { svg: string; nodes: LearningNode[]; currentId?: string; selectedId?: string; onPick?: (id: string) => void; label: string;
  mastery?: boolean; emphasis?: { nodeIds: string[]; edgeKeys: string[] } | null;
  /** Largest inline height in px; the study sheet keeps the default so its detail card stays reachable. */
  inlineMaxHeight?: number;
  /** Also move the inline view to a newly selected point (selection can come from outside the figure, e.g. a directory). */
  revealSelection?: boolean };
const INSETS: Record<Mode, FigureInsets> = { inline: { top: 8, right: 8, bottom: 8, left: 8 }, fullscreen: { top: 16, right: 16, bottom: 72, left: 16 } };
const PAN_STEP = 60;
const DRAG_SLOP = 6;

/**
 * 学习主图 with view controls: zoom out / zoom in / more (fit to window, full view).
 * The inline canvas stays mounted while the full view is open, so leaving it restores the
 * previous zoom, position and selection. `fullscreenDetail` is shown docked inside the full view.
 */
export function LearningFigureViewer({ fullscreenDetail, onFullscreenChange, ...figure }: FigureProps & {
  fullscreenDetail?: ReactNode; onFullscreenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation('learning');
  const [fullscreen, setFullscreen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const change = useCallback((open: boolean) => { setFullscreen(open); onFullscreenChange?.(open); }, [onFullscreenChange]);
  return <>
    <FigureCanvas mode="inline" {...figure} moreRef={more} onToggleFullscreen={() => change(true)} />
    <Dialog open={fullscreen} onOpenChange={change}>
      <DialogContent data-assistant-floating showCloseButton={false} motion="none" aria-describedby={undefined} data-testid="learning-figure-fullscreen"
        className="learning-figure-fullscreen" overlayClassName="learning-figure-fullscreen-overlay"
        onOpenAutoFocus={event => { event.preventDefault(); document.querySelector<HTMLElement>('[data-testid="learning-figure-fullscreen"] [data-testid="learning-figure-viewport"]')?.focus(); }}
        onCloseAutoFocus={event => { event.preventDefault(); more.current?.focus(); }}>
        <div className="learning-figure-fullscreen-head">
          <DialogTitle className="min-w-0 flex-1 truncate text-sm font-semibold">{figure.label}</DialogTitle>
          <span className="shrink-0 text-xs text-muted-foreground">{t('figure.fullscreen')}</span>
          <Button variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={() => change(false)}><Shrink />{t('figure.exitFullscreen')}</Button>
        </div>
        {fullscreen && <FigureCanvas mode="fullscreen" {...figure} dock={fullscreenDetail} onToggleFullscreen={() => change(false)} />}
      </DialogContent>
    </Dialog>
  </>;
}

type Gesture =
  | { kind: 'press' | 'pan'; id: number; startX: number; startY: number; view: FigureView }
  | { kind: 'pinch'; distance: number; scale: number; anchorX: number; anchorY: number };

function FigureCanvas({ mode, svg, nodes, currentId, selectedId, onPick, label, mastery, emphasis, inlineMaxHeight = 360, revealSelection, dock, moreRef, onToggleFullscreen }: FigureProps & {
  mode: Mode; dock?: ReactNode; moreRef?: Ref<HTMLButtonElement>; onToggleFullscreen: () => void;
}) {
  const { t } = useTranslation('learning');
  const helpId = useId();
  const frame = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const content = useRef<FigureSize | null>(null);
  const view = useRef<FigureView>({ scale: 1, x: 0, y: 0 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<Gesture | null>(null);
  const dragged = useRef(false);
  const fitted = useRef(false);
  const [status, setStatus] = useState({ percent: 100, fitted: true, canIn: true, canOut: false });
  const [announcement, setAnnouncement] = useState('');
  const inset = INSETS[mode];

  const box = useCallback((): FigureSize => ({ width: viewport.current?.clientWidth ?? 0, height: viewport.current?.clientHeight ?? 0 }), []);
  const paint = useCallback((next: FigureView) => {
    const size = content.current, element = layer.current?.querySelector('svg'), host = frame.current;
    if (!size || !element || !host || !viewport.current) return;
    const area = box();
    const clamped = clampView(next, area, size, inset);
    view.current = clamped;
    // Resize the vector itself instead of a CSS scale so labels stay crisp at every zoom.
    element.style.width = `${size.width * clamped.scale}px`;
    element.style.height = `${size.height * clamped.scale}px`;
    layer.current!.style.transform = `translate(${clamped.x}px, ${clamped.y}px)`;
    const edges = hiddenEdges(clamped, area, size);
    host.toggleAttribute('data-hidden-left', edges.left); host.toggleAttribute('data-hidden-right', edges.right);
    host.toggleAttribute('data-hidden-top', edges.top); host.toggleAttribute('data-hidden-bottom', edges.bottom);
    viewport.current.toggleAttribute('data-pannable', edges.left || edges.right || edges.top || edges.bottom);
    const shown = { percent: Math.round(clamped.scale * 100), fitted: isFitted(clamped, area, size, inset), canIn: canZoom(clamped, 1, area, size, inset), canOut: canZoom(clamped, -1, area, size, inset) };
    fitted.current = shown.fitted;
    setStatus(previous => previous.percent === shown.percent && previous.fitted === shown.fitted && previous.canIn === shown.canIn && previous.canOut === shown.canOut ? previous : shown);
  }, [box, inset]);

  // Inline height follows the figure's aspect at a readable scale, capped so the detail card stays reachable in the sheet.
  const sizeInline = useCallback(() => {
    const size = content.current, element = viewport.current;
    if (mode !== 'inline' || !size || !element || !frame.current) return;
    const width = frame.current.clientWidth;
    const scale = Math.min(1, Math.max((width - inset.left - inset.right) / size.width, FIGURE_READABLE_SCALE));
    const cap = inlineMaxHeight > 360 ? Math.min(window.innerHeight * 0.72, inlineMaxHeight) : Math.min(window.innerHeight * 0.46, inlineMaxHeight);
    element.style.height = `${Math.round(Math.max(120, Math.min(cap, size.height * scale + inset.top + inset.bottom)))}px`;
  }, [mode, inset, inlineMaxHeight]);

  const nodeRect = useCallback((id?: string) => {
    if (!id || !layer.current) return null;
    const element = layer.current.querySelector(`[data-node-id="${CSS.escape(id)}"]`), svgElement = layer.current.querySelector('svg');
    if (!element || !svgElement) return null;
    // Screen rectangles include ancestor transforms and a non-zero viewBox origin; convert back to figure units.
    const node = element.getBoundingClientRect(), figure = svgElement.getBoundingClientRect(), scale = view.current.scale;
    if (!node.width || !scale) return null;
    return { x: (node.left - figure.left) / scale, y: (node.top - figure.top) / scale, width: node.width / scale, height: node.height / scale };
  }, []);

  // New figure: measure it and choose the opening view (re-runs only when the SVG markup changes).
  useLayoutEffect(() => {
    const element = layer.current?.querySelector('svg');
    let size = element ? svgContentSize(element) : null;
    if (element && !size) { try { const rect = element.getBBox(); if (rect.width > 0 && rect.height > 0) size = { width: rect.width, height: rect.height }; } catch { /* not rendered */ } }
    content.current = size;
    if (!size) return;
    sizeInline();
    const area = box();
    // Size the SVG first so node rectangles can be measured, then pick the opening view.
    paint(fittedView(area, size, inset));
    // Selection and current node only steer the first view of a figure, so they are not dependencies.
    if (mode === 'inline') paint(initialView(area, size, inset, nodeRect(selectedId) ?? nodeRect(currentId)));
  }, [svg, mode]);

  // A fitted view stays fitted through resizes and rotation; any other view is only re-clamped.
  useEffect(() => {
    const element = viewport.current, host = frame.current;
    if (!element || !host) return;
    const observer = new ResizeObserver(() => {
      const size = content.current;
      if (!size || !element.clientWidth) return;
      const keepFitted = fitted.current;
      sizeInline();
      paint(keepFitted ? fittedView(box(), size, inset) : view.current);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [box, paint, sizeInline, inset]);

  // In the full view a newly selected node is moved clear of the docked detail card.
  useEffect(() => {
    if ((mode !== 'fullscreen' && !revealSelection) || !selectedId || !content.current) return;
    const rect = nodeRect(selectedId);
    if (!rect) return;
    const frameId = requestAnimationFrame(() => { if (content.current) paint(revealView(view.current, rect, box(), content.current, inset, revealMargin())); });
    return () => cancelAnimationFrame(frameId);
  }, [selectedId, mode]);

  const revealMargin = (): FigureInsets => ({ top: 12, right: 12, left: 12, bottom: mode === 'fullscreen' ? (dockRef.current?.offsetHeight ?? 0) + 24 : 12 });
  const local = (event: { clientX: number; clientY: number }) => { const rect = viewport.current!.getBoundingClientRect(); return { x: event.clientX - rect.left, y: event.clientY - rect.top }; };

  // Wheel and Safari trackpad gestures need non-passive native listeners.
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      const size = content.current; if (!size) return;
      if (event.ctrlKey || event.metaKey) { event.preventDefault(); const point = local(event); paint(zoomAt(view.current, view.current.scale * Math.exp(-event.deltaY * 0.01), point, box(), size, inset)); return; }
      if (mode === 'fullscreen') { event.preventDefault(); paint(panView(view.current, -event.deltaX, -event.deltaY, box(), size, inset)); return; }
      // Inline: vertical wheel always scrolls the sheet; a mostly horizontal swipe pans only when there is room.
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        const next = panView(view.current, -event.deltaX, 0, box(), size, inset);
        if (next.x !== view.current.x) { event.preventDefault(); paint(next); }
      }
    };
    let gestureScale = 1;
    const gestureStart = (event: Event) => { event.preventDefault(); gestureScale = view.current.scale; };
    const gestureChange = (event: Event) => {
      const size = content.current; if (!size) return;
      event.preventDefault();
      const gestureEvent = event as Event & { scale: number; clientX: number; clientY: number };
      paint(zoomAt(view.current, gestureScale * gestureEvent.scale, local(gestureEvent), box(), size, inset));
    };
    const desktopSafari = navigator.maxTouchPoints === 0 && 'GestureEvent' in window;
    element.addEventListener('wheel', wheel, { passive: false });
    if (desktopSafari) { element.addEventListener('gesturestart', gestureStart); element.addEventListener('gesturechange', gestureChange); }
    return () => {
      element.removeEventListener('wheel', wheel);
      if (desktopSafari) { element.removeEventListener('gesturestart', gestureStart); element.removeEventListener('gesturechange', gestureChange); }
    };
  }, [box, paint, inset, mode]);

  const announceZoom = () => {
    const size = content.current; if (!size) return;
    const percent = Math.round(view.current.scale * 100);
    setAnnouncement(isFitted(view.current, box(), size, inset) ? t('figure.fitted', { percent }) : t('figure.zoomed', { percent }));
  };
  const zoom = (direction: 1 | -1) => {
    const size = content.current; if (!size || !canZoom(view.current, direction, box(), size, inset)) return;
    paint(zoomStep(view.current, direction, box(), size, inset)); announceZoom();
  };
  const fit = () => { const size = content.current; if (!size) return; paint(fittedView(box(), size, inset)); announceZoom(); };

  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const point = local(event);
    pointers.current.set(event.pointerId, point);
    if (pointers.current.size === 1) { dragged.current = false; gesture.current = { kind: 'press', id: event.pointerId, startX: point.x, startY: point.y, view: view.current }; }
    else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, current = view.current;
      gesture.current = { kind: 'pinch', distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale: current.scale, anchorX: (middle.x - current.x) / current.scale, anchorY: (middle.y - current.y) / current.scale };
      dragged.current = true;
      for (const id of pointers.current.keys()) { try { event.currentTarget.setPointerCapture(id); } catch { /* the pointer already ended */ } }
    }
  };
  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current, size = content.current;
    if (!current || !size || !pointers.current.has(event.pointerId)) return;
    const point = local(event);
    pointers.current.set(event.pointerId, point);
    if (current.kind === 'press' && event.pointerId === current.id && Math.hypot(point.x - current.startX, point.y - current.startY) > DRAG_SLOP) {
      gesture.current = { ...current, kind: 'pan' }; dragged.current = true;
      event.currentTarget.setPointerCapture(event.pointerId); event.currentTarget.classList.add('is-dragging');
    }
    const active = gesture.current!;
    if (active.kind === 'pan' && event.pointerId === active.id) paint({ scale: active.view.scale, x: active.view.x + point.x - active.startX, y: active.view.y + point.y - active.startY });
    if (active.kind === 'pinch' && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const scale = Math.min(FIGURE_MAX_SCALE, active.scale * Math.hypot(a.x - b.x, a.y - b.y) / active.distance);
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      paint({ scale, x: middle.x - active.anchorX * scale, y: middle.y - active.anchorY * scale });
    }
  };
  // pointercancel means the browser took the touch for scrolling the sheet: stop without moving the figure.
  const pointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return;
    event.currentTarget.classList.remove('is-dragging');
    if (pointers.current.size === 1 && gesture.current?.kind === 'pinch') {
      const [[id, point]] = [...pointers.current];
      gesture.current = { kind: 'pan', id, startX: point.x, startY: point.y, view: view.current };
    } else if (!pointers.current.size) gesture.current = null;
  };
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const size = content.current; if (!size) return;
    if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(1); }
    else if (event.key === '-' || event.key === '_') { event.preventDefault(); zoom(-1); }
    else if (event.key === '0') { event.preventDefault(); fit(); }
    else if (event.key.startsWith('Arrow')) {
      const [dx, dy] = ({ ArrowLeft: [PAN_STEP, 0], ArrowRight: [-PAN_STEP, 0], ArrowUp: [0, PAN_STEP], ArrowDown: [0, -PAN_STEP] } as Record<string, [number, number]>)[event.key] ?? [0, 0];
      const next = panView(view.current, dx, dy, box(), size, inset);
      // Nothing left to pan in that direction: let the key scroll the sheet as before.
      if (next.x !== view.current.x || next.y !== view.current.y) { event.preventDefault(); paint(next); }
    }
  };

  const state = status.fitted ? t('figure.whole') : t('figure.partial');
  const controls = <div className="learning-figure-controls" role="group" aria-label={t('figure.viewControls')}>
    <span className="learning-figure-zoom" data-fitted={status.fitted ? '' : undefined} title={state}>{status.percent}%</span>
    <Button variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={t('figure.zoomOut')} title={t('figure.zoomOut')} aria-disabled={!status.canOut} onClick={() => zoom(-1)}><Minus /></Button>
    <Button variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={t('figure.zoomIn')} title={t('figure.zoomIn')} aria-disabled={!status.canIn} onClick={() => zoom(1)}><Plus /></Button>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button ref={moreRef} variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={t('figure.moreView')} title={t('figure.moreView')}><Ellipsis /></Button></DropdownMenuTrigger>
      <DropdownMenuContent data-assistant-floating side="top" align="end">
        <DropdownMenuCheckboxItem checked={status.fitted} onSelect={fit}>{t('figure.fit')}</DropdownMenuCheckboxItem>
        <DropdownMenuItem onSelect={onToggleFullscreen}>{mode === 'fullscreen' ? <><Shrink />{t('figure.exitFullscreen')}</> : <><Expand />{t('figure.fullscreen')}</>}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;

  return <div ref={frame} className="learning-figure-frame" data-mode={mode} data-testid={`learning-figure-frame-${mode}`}>
    <div ref={viewport} className="learning-figure-viewport" tabIndex={0} role="group" aria-label={t('figure.canvas', { title: label, state, percent: status.percent })} aria-describedby={helpId}
      data-testid="learning-figure-viewport" data-zoom={status.percent} data-fitted={status.fitted ? '' : undefined}
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd} onKeyDown={keyDown}
      onClickCapture={event => { if (dragged.current) { event.stopPropagation(); event.preventDefault(); dragged.current = false; } }}
      onFocus={event => {
        const node = event.target instanceof Element ? event.target.closest('[data-node-id]') : null;
        const size = content.current, rect = node ? nodeRect(node.getAttribute('data-node-id') ?? undefined) : null;
        if (node?.matches(':focus-visible') && rect && size) paint(revealView(view.current, rect, box(), size, inset, revealMargin()));
      }}>
      <div ref={layer} className="learning-figure-layer">
        <LearningFigure svg={svg} nodes={nodes} currentId={currentId} selectedId={selectedId} onPick={onPick} label={label} mastery={mastery} emphasis={emphasis} className="learning-figure-zoomable" />
      </div>
    </div>
    <span id={helpId} hidden>{t('figure.canvasHelp')}</span>
    <span className="sr-only" aria-live="polite">{announcement}</span>
    {mode === 'fullscreen' ? <div ref={dockRef} className="learning-figure-dock">{dock}{controls}</div> : controls}
  </div>;
}
