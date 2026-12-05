import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

export type WorkRailKind = 'task' | 'assistant';

const storageKeys: Record<WorkRailKind, string> = {
  // Keep the existing Planning task-detail preference key so saved widths stay compatible.
  task: 'dovun.plan.taskRailWidth',
  assistant: 'dovun.assistant.railWidth',
};
const widthProperty = '--dovun-task-rail-width';
const minimumWidth = 312;
const minimumPlanningWidth = 340;

function readWidth(storageKey: string) {
  try {
    const width = Number(localStorage.getItem(storageKey));
    if (Number.isFinite(width) && width >= minimumWidth) return width;
  } catch { /* The rail still works without browser storage. */ }
  return null;
}

export function WorkRailResizeHandle({ railId, kind = 'task' }: { railId: string; kind?: WorkRailKind }) {
  const { t } = useTranslation('app');
  const storageKey = storageKeys[kind];
  const handle = useRef<HTMLDivElement>(null);
  const preferred = useRef<number | null>(null);
  const layout = useRef({ frame: null as HTMLElement | null, width: 0, maximum: minimumWidth, defaultWidth: minimumWidth });
  const [range, setRange] = useState({ width: minimumWidth, maximum: minimumWidth });
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  function applyWidth(requested: number) {
    const metrics = layout.current;
    const { maximum } = metrics;
    const width = Math.round(Math.max(minimumWidth, Math.min(requested, maximum)));
    metrics.frame?.style.setProperty(widthProperty, `${width}px`);
    metrics.width = width;
    setRange(current => current.width === width && current.maximum === maximum ? current : { width, maximum });
  }

  function remember(width: number | null) {
    preferred.current = width;
    try {
      if (width === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, String(width));
    } catch { /* The in-memory preference still applies while the rail is open. */ }
  }

  useLayoutEffect(() => {
    const frame = handle.current?.closest<HTMLElement>('.dovun-workspace');
    if (!frame) return;
    const metrics = layout.current;
    metrics.frame = frame;
    preferred.current = readWidth(storageKey);
    const measure = () => {
      const styles = getComputedStyle(frame);
      const navWidth = Number.parseFloat(styles.getPropertyValue('--dovun-nav-width'));
      metrics.defaultWidth = Number.parseFloat(styles.getPropertyValue('--dovun-work-width'));
      metrics.maximum = Math.max(minimumWidth, frame.clientWidth - navWidth - minimumPlanningWidth);
      applyWidth(drag.current ? metrics.width : preferred.current ?? metrics.defaultWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => {
      observer.disconnect();
      drag.current = null;
      frame.removeAttribute('data-task-rail-resizing');
      frame.style.removeProperty(widthProperty);
      metrics.frame = null;
    };
  }, []);

  // The same shell rail can switch between Planning task details and the standalone
  // assistant. Re-read that kind's own preference before paint so the track, ARIA
  // values and local preference never keep the previous kind's width.
  useLayoutEffect(() => {
    const metrics = layout.current;
    if (!metrics.frame) return;
    preferred.current = readWidth(storageKey);
    applyWidth(drag.current ? metrics.width : preferred.current ?? metrics.defaultWidth);
  }, [storageKey]);

  function resetWidth() {
    remember(null);
    applyWidth(layout.current.defaultWidth);
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointerId) return;
    drag.current = null;
    layout.current.frame?.removeAttribute('data-task-rail-resizing');
    if (commit) {
      applyWidth(active.startWidth + active.startX - event.clientX);
      if (layout.current.width !== active.startWidth) remember(layout.current.width);
    } else {
      applyWidth(preferred.current ?? layout.current.defaultWidth);
    }
    if (event.currentTarget.hasPointerCapture(active.pointerId)) event.currentTarget.releasePointerCapture(active.pointerId);
  }

  return <div ref={handle} className="dovun-work-rail-resize" role="separator" tabIndex={0}
    aria-label={t(kind === 'assistant' ? 'workRail.resizeAssistant' : 'workRail.resize')} aria-description={t('workRail.resizeHint')} title={t('workRail.resizeHint')}
    aria-controls={railId} aria-orientation="vertical" aria-valuemin={minimumWidth} aria-valuemax={range.maximum}
    aria-valuenow={range.width} aria-valuetext={t('workRail.widthPixels', { width: range.width })}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || drag.current) return;
      // Keep the active editor and its selection while the pointer resizes the rail.
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: layout.current.width };
      layout.current.frame?.setAttribute('data-task-rail-resizing', '');
    }}
    onPointerMove={event => {
      const active = drag.current;
      if (active && active.pointerId === event.pointerId) applyWidth(active.startWidth + active.startX - event.clientX);
    }}
    onPointerUp={event => finishDrag(event, true)} onPointerCancel={event => finishDrag(event, false)}
    onLostPointerCapture={event => finishDrag(event, false)} onDoubleClick={resetWidth}
    onKeyDown={event => {
      if (drag.current) return;
      const { width, maximum } = layout.current;
      const step = event.shiftKey ? 64 : 16;
      let next: number;
      switch (event.key) {
        case 'ArrowLeft': next = width + step; break;
        case 'ArrowRight': next = width - step; break;
        case 'Home': next = minimumWidth; break;
        case 'End': next = maximum; break;
        case 'Enter': event.preventDefault(); resetWidth(); return;
        default: return;
      }
      event.preventDefault();
      applyWidth(next);
      if (layout.current.width !== width) remember(layout.current.width);
    }}
  />;
}
