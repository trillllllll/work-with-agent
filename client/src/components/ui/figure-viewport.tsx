import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Ellipsis, Expand, Minus, Plus, Scan, Shrink } from 'lucide-react';
import { cn } from '@/lib/utils.js';
import { Button } from './button.js';
import { Dialog, DialogContent, DialogTitle } from './dialog.js';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './dropdown-menu.js';
import { PanelHeader } from './panel-header.js';
import {
  FIGURE_MAX_SCALE, FIGURE_READABLE_SCALE, canZoom, clampView, fittedView, hiddenEdges, initialView, isFitted, panView, revealView,
  figureAnchor, restoreFigureView, zoomAt, zoomStep, type FigureBookmark, type FigureInsets, type FigureSize, type FigureView,
} from './figure-view.js';
import './figure-viewport.css';

type Mode = 'inline' | 'fullscreen';
export type FigureViewMemory = { read(): FigureBookmark | null; write(view: FigureBookmark): void };
type FigureViewportProps = {
  mode: Mode;
  label: string;
  labels: { controls: string; zoomIn: string; zoomOut: string };
  /** The renderer fills its layer and reports its unscaled size. */
  children: ReactNode;
  measureContent: (layer: HTMLElement) => FigureSize | null;
  /** A readable opening view may centre on a child. Without this callback, start fitted. */
  openingTarget?: (layer: HTMLElement) => Element | null;
  revealTarget?: (layer: HTMLElement) => Element | null;
  inlineMaxHeight?: number;
  minimumFitRatio?: number;
  memory?: FigureViewMemory;
  dock?: ReactNode;
  /** Some surfaces have an existing full-view menu. Others have a header button and a direct fit control. */
  moreRef?: Ref<HTMLButtonElement>;
  onToggleFullscreen?: () => void;
  testId?: string;
  className?: string;
};

const INSETS: Record<Mode, FigureInsets> = { inline: { top: 8, right: 8, bottom: 8, left: 8 }, fullscreen: { top: 16, right: 16, bottom: 72, left: 16 } };
const PAN_STEP = 60;
const DRAG_SLOP = 6;

/** The inline viewport stays mounted. The dialog owns its viewport and returns focus to its opener. */
export function FigureDialog({ open, onOpenChange, returnFocus, label, actions, children, testId }: {
  open: boolean; onOpenChange: (open: boolean) => void; returnFocus: RefObject<HTMLButtonElement | null>;
  label: string; actions?: ReactNode; children: ReactNode; testId?: string;
}) {
  const { t } = useTranslation('common');
  const dialog = useRef<HTMLDivElement>(null);
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent ref={dialog} data-assistant-floating data-testid={testId} showCloseButton={false} motion="none" aria-describedby={undefined}
      className="figure-fullscreen" overlayClassName="figure-fullscreen-overlay"
      onOpenAutoFocus={event => {
        const target = dialog.current?.querySelector<HTMLElement>('[data-figure-viewport]');
        if (target) { event.preventDefault(); target.focus({ preventScroll: true }); }
      }}
      onCloseAutoFocus={event => { event.preventDefault(); returnFocus.current?.focus({ preventScroll: true }); }}>
      <PanelHeader className="figure-fullscreen-head" nav={{ shrink: { label: t('figure.exitFullscreen'), onClick: () => onOpenChange(false) } }} actions={actions}>
        <DialogTitle className="truncate text-sm font-semibold">{label}</DialogTitle>
      </PanelHeader>
      {open && children}
    </DialogContent>
  </Dialog>;
}

type Gesture =
  | { kind: 'press' | 'pan'; id: number; startX: number; startY: number; view: FigureView }
  | { kind: 'pinch'; distance: number; scale: number; anchorX: number; anchorY: number };

export function FigureViewport({ mode, label, children, measureContent, openingTarget, revealTarget, inlineMaxHeight = 360,
  minimumFitRatio, memory, dock, moreRef, onToggleFullscreen, labels, testId = 'figure', className }: FigureViewportProps) {
  const { t } = useTranslation('common');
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
  const bookmark = useRef<FigureBookmark | null>(null);
  const dirty = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [status, setStatus] = useState({ percent: 100, whole: true, fitted: true, canIn: false, canOut: false });
  const [announcement, setAnnouncement] = useState('');
  const inset = INSETS[mode];

  const box = useCallback(() => ({
    width: viewport.current?.clientWidth ?? 0, height: viewport.current?.clientHeight ?? 0, minimumFitRatio,
  }), [minimumFitRatio]);
  const paint = useCallback((next: FigureView) => {
    const size = content.current, element = layer.current, host = frame.current;
    if (!size || !element || !host || !viewport.current) return;
    const area = box();
    const clamped = clampView(next, area, size, inset);
    view.current = clamped;
    // Both renderers fill this pixel-sized layer. Translation only changes its position.
    element.style.width = `${size.width * clamped.scale}px`;
    element.style.height = `${size.height * clamped.scale}px`;
    element.style.transform = `translate(${clamped.x}px, ${clamped.y}px)`;
    const edges = hiddenEdges(clamped, area, size);
    host.toggleAttribute('data-hidden-left', edges.left); host.toggleAttribute('data-hidden-right', edges.right);
    host.toggleAttribute('data-hidden-top', edges.top); host.toggleAttribute('data-hidden-bottom', edges.bottom);
    viewport.current.toggleAttribute('data-pannable', edges.left || edges.right || edges.top || edges.bottom);
    const shown = { whole: !edges.left && !edges.right && !edges.top && !edges.bottom, percent: Math.round(clamped.scale * 100), fitted: isFitted(clamped, area, size, inset), canIn: canZoom(clamped, 1, area, size, inset), canOut: canZoom(clamped, -1, area, size, inset) };
    fitted.current = shown.fitted;
    setStatus(previous => previous.whole === shown.whole && previous.percent === shown.percent && previous.fitted === shown.fitted && previous.canIn === shown.canIn && previous.canOut === shown.canOut ? previous : shown);
  }, [box, inset]);

  const flush = useCallback(() => {
    clearTimeout(saveTimer.current);
    if (dirty.current && bookmark.current) memory?.write(bookmark.current);
    dirty.current = false;
  }, [memory]);
  useLayoutEffect(() => {
    if (!memory) return;
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [memory, flush]);

  // Drag and pinch write on release. Wheel and keyboard bursts write once they settle.
  const adjust = useCallback((next: FigureView, fit = false) => {
    const before = view.current;
    paint(next);
    const after = view.current;
    if (!memory || (!fit && before.scale === after.scale && before.x === after.x && before.y === after.y)) return;
    bookmark.current = fit || fitted.current ? 'fit' : figureAnchor(after, box(), inset);
    dirty.current = true;
    clearTimeout(saveTimer.current);
    if (!pointers.current.size) saveTimer.current = setTimeout(flush, 250);
  }, [memory, paint, box, inset, flush]);

  // Inline height follows the figure's aspect at a readable scale, capped so the detail card stays reachable in the sheet.
  const sizeInline = useCallback(() => {
    const size = content.current, element = viewport.current;
    if (mode !== 'inline' || !size || !element || !frame.current) return;
    const width = frame.current.clientWidth;
    const scale = Math.min(1, Math.max((width - inset.left - inset.right) / size.width, FIGURE_READABLE_SCALE));
    const cap = inlineMaxHeight > 360 ? Math.min(window.innerHeight * 0.72, inlineMaxHeight) : Math.min(window.innerHeight * 0.46, inlineMaxHeight);
    element.style.height = `${Math.round(Math.max(120, Math.min(cap, size.height * scale + inset.top + inset.bottom)))}px`;
  }, [mode, inset, inlineMaxHeight]);

  const contentRect = useCallback((element?: Element | null) => {
    if (!element || !layer.current) return null;
    const target = element.getBoundingClientRect(), origin = layer.current.getBoundingClientRect(), scale = view.current.scale;
    if (!target.width || !scale) return null;
    return { x: (target.left - origin.left) / scale, y: (target.top - origin.top) / scale, width: target.width / scale, height: target.height / scale };
  }, []);

  // Opening targets steer the first view only. Subsequent selections reveal just enough
  // of the drawing to keep the selected element above the optional detail dock.
  const opening = useRef(openingTarget);
  opening.current = openingTarget;
  const selection = useRef(revealTarget);
  selection.current = revealTarget;
  const restoredSelection = useRef<typeof revealTarget>(undefined);
  const measure = useCallback(() => {
    const element = layer.current;
    if (!element || !viewport.current?.clientWidth) return;
    const size = measureContent(element);
    if (!size || !(size.width > 0 && size.height > 0)) return;
    const previous = content.current;
    if (previous?.width === size.width && previous.height === size.height) return;
    content.current = size;
    sizeInline();
    const area = box();
    if (!previous && memory) {
      bookmark.current = memory.read();
      if (bookmark.current) {
        paint(restoreFigureView(bookmark.current, area, size, inset));
        restoredSelection.current = selection.current;
        return;
      }
    }
    if (previous && !fitted.current) { paint(view.current); return; }
    paint(fittedView(area, size, inset));
    if (!previous && mode === 'inline' && opening.current) {
      paint(initialView(area, size, inset, contentRect(opening.current(element))));
    }
  }, [measureContent, sizeInline, box, paint, inset, mode, contentRect, memory]);
  useLayoutEffect(measure, [measure]);

  // A fitted view stays fitted through resizes and rotation; any other view is only re-clamped.
  useEffect(() => {
    const element = viewport.current, host = frame.current;
    if (!element || !host) return;
    const resize = () => {
      if (!element.clientWidth) return;
      measure();
      const size = content.current;
      if (!size) return;
      const keepFitted = fitted.current;
      sizeInline();
      const area = box();
      if (bookmark.current) paint(restoreFigureView(bookmark.current, area, size, inset));
      else paint(keepFitted ? fittedView(area, size, inset) : view.current);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    // The inline height cap also depends on the window, even if the card width stays fixed.
    window.addEventListener('resize', resize);
    return () => { observer.disconnect(); window.removeEventListener('resize', resize); };
  }, [box, paint, sizeInline, inset, measure]);

  const revealMargin = useCallback((): FigureInsets => ({
    top: 12, right: 12, left: 12, bottom: mode === 'fullscreen' ? (dockRef.current?.offsetHeight ?? 0) + 24 : 12,
  }), [mode]);

  // In the full view a newly selected node is moved clear of the docked detail card.
  useEffect(() => {
    if (revealTarget && restoredSelection.current === revealTarget) return;
    restoredSelection.current = undefined;
    if (!revealTarget || !layer.current || !content.current) return;
    const rect = contentRect(revealTarget(layer.current));
    if (!rect) return;
    const frameId = requestAnimationFrame(() => {
      if (!content.current) return;
      const next = revealView(view.current, rect, box(), content.current, inset, revealMargin());
      if (bookmark.current) adjust(next);
      else paint(next);
    });
    return () => cancelAnimationFrame(frameId);
  }, [revealTarget, contentRect, adjust, paint, box, inset, revealMargin]);

  const local = (event: { clientX: number; clientY: number }) => { const rect = viewport.current!.getBoundingClientRect(); return { x: event.clientX - rect.left, y: event.clientY - rect.top }; };

  // Wheel and Safari trackpad gestures need non-passive native listeners.
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      const size = content.current; if (!size) return;
      if (event.ctrlKey || event.metaKey) { event.preventDefault(); const point = local(event); adjust(zoomAt(view.current, view.current.scale * Math.exp(-event.deltaY * 0.01), point, box(), size, inset)); return; }
      if (mode === 'fullscreen') { event.preventDefault(); adjust(panView(view.current, -event.deltaX, -event.deltaY, box(), size, inset)); return; }
      // Inline: vertical wheel always scrolls the sheet; a mostly horizontal swipe pans only when there is room.
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        const next = panView(view.current, -event.deltaX, 0, box(), size, inset);
        if (next.x !== view.current.x) { event.preventDefault(); adjust(next); }
      }
    };
    let gestureScale = 1;
    const gestureStart = (event: Event) => { event.preventDefault(); gestureScale = view.current.scale; };
    const gestureChange = (event: Event) => {
      const size = content.current; if (!size) return;
      event.preventDefault();
      const gestureEvent = event as Event & { scale: number; clientX: number; clientY: number };
      adjust(zoomAt(view.current, gestureScale * gestureEvent.scale, local(gestureEvent), box(), size, inset));
    };
    const desktopSafari = navigator.maxTouchPoints === 0 && 'GestureEvent' in window;
    element.addEventListener('wheel', wheel, { passive: false });
    if (desktopSafari) { element.addEventListener('gesturestart', gestureStart); element.addEventListener('gesturechange', gestureChange); }
    return () => {
      element.removeEventListener('wheel', wheel);
      if (desktopSafari) { element.removeEventListener('gesturestart', gestureStart); element.removeEventListener('gesturechange', gestureChange); }
    };
  }, [box, adjust, inset, mode]);

  const announceZoom = () => {
    const size = content.current; if (!size) return;
    const percent = Math.round(view.current.scale * 100);
    setAnnouncement(isFitted(view.current, box(), size, inset) ? t('figure.fitted', { percent }) : t('figure.zoomed', { percent }));
  };
  const zoom = (direction: 1 | -1) => {
    const size = content.current; if (!size || !canZoom(view.current, direction, box(), size, inset)) return;
    adjust(zoomStep(view.current, direction, box(), size, inset)); announceZoom();
  };
  const fit = () => { const size = content.current; if (!size) return; adjust(fittedView(box(), size, inset), true); announceZoom(); };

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
    if (active.kind === 'pan' && event.pointerId === active.id) adjust({ scale: active.view.scale, x: active.view.x + point.x - active.startX, y: active.view.y + point.y - active.startY });
    if (active.kind === 'pinch' && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const scale = Math.min(FIGURE_MAX_SCALE, active.scale * Math.hypot(a.x - b.x, a.y - b.y) / active.distance);
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      adjust({ scale, x: middle.x - active.anchorX * scale, y: middle.y - active.anchorY * scale });
    }
  };
  // pointercancel means the browser took the touch for scrolling the sheet: stop without moving the figure.
  const pointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return;
    event.currentTarget.classList.remove('is-dragging');
    if (pointers.current.size === 1 && gesture.current?.kind === 'pinch') {
      const [[id, point]] = [...pointers.current];
      gesture.current = { kind: 'pan', id, startX: point.x, startY: point.y, view: view.current };
    } else if (!pointers.current.size) {
      gesture.current = null;
      if (dirty.current) flush();
    }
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
      if (next.x !== view.current.x || next.y !== view.current.y) { event.preventDefault(); adjust(next); }
    }
  };

  const state = status.whole ? t('figure.whole') : t('figure.partial');
  const controls = <div className="figure-controls" role="group" aria-label={labels.controls}>
    <span className="figure-zoom" data-fitted={status.fitted ? '' : undefined} title={state}>{status.percent}%</span>
    <Button variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={labels.zoomOut} title={labels.zoomOut} aria-disabled={!status.canOut} onClick={() => zoom(-1)}><Minus /></Button>
    <Button variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={labels.zoomIn} title={labels.zoomIn} aria-disabled={!status.canIn} onClick={() => zoom(1)}><Plus /></Button>
    {onToggleFullscreen ? <DropdownMenu>
      <DropdownMenuTrigger asChild><Button ref={moreRef} variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={t('figure.moreView')} title={t('figure.moreView')}><Ellipsis /></Button></DropdownMenuTrigger>
      <DropdownMenuContent data-assistant-floating side="top" align="end">
        <DropdownMenuCheckboxItem checked={status.fitted} onSelect={fit}>{t('figure.fit')}</DropdownMenuCheckboxItem>
        <DropdownMenuItem onSelect={onToggleFullscreen}>{mode === 'fullscreen' ? <><Shrink />{t('figure.exitFullscreen')}</> : <><Expand />{t('figure.fullscreen')}</>}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu> : <Button variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={t('figure.fit')} title={t('figure.fit')} onClick={fit}><Scan /></Button>}
  </div>;

  return <div ref={frame} className={cn('figure-frame', className)} data-mobile-nav-ignore data-mode={mode} data-testid={`${testId}-frame-${mode}`}>
    <div ref={viewport} className="figure-viewport" tabIndex={0} role="group" aria-label={t('figure.canvas', { title: label, state, percent: status.percent })} aria-describedby={helpId}
      data-figure-viewport data-testid={`${testId}-viewport`} data-zoom={status.percent} data-fitted={status.fitted ? '' : undefined}
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd} onKeyDown={keyDown}
      onClickCapture={event => { if (dragged.current) { event.stopPropagation(); event.preventDefault(); dragged.current = false; } }}
      onFocus={event => {
        const target = event.target;
        const size = content.current;
        if (!size || !(target instanceof Element) || !layer.current?.contains(target) || !target.matches(':focus-visible')) return;
        const rect = contentRect(target);
        if (rect) adjust(revealView(view.current, rect, box(), size, inset, revealMargin()));
      }}>
      <div ref={layer} className="figure-layer" onLoadCapture={measure}>{children}</div>
    </div>
    <span id={helpId} hidden>{t('figure.canvasHelp')}</span>
    <span className="sr-only" aria-live="polite">{announcement}</span>
    {mode === 'fullscreen' ? <div ref={dockRef} className="figure-dock">{dock}{controls}</div> : controls}
  </div>;
}
