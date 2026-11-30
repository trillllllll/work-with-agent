import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { COMPACT_NAV_SLOT, compactNavEdges, compactNavStepTarget, type CompactNavEdges } from './compact-nav-scroll.js';
import './compact-nav-scroll.css';

/**
 * 窄图标栏的滚动区：不画竖滑块，上下各留一条箭头区，只在该方向还能滚时显示箭头。
 * 箭头区在滚动区外面，不盖住导航图标；内容放得下时两条都不预留。滚轮、触控板、触屏仍是原生滚动。
 */
export function CompactNavScroll({ children }: { children: ReactNode }) {
  const { t } = useTranslation('settings');
  const id = useId();
  const railRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const upRef = useRef<HTMLButtonElement>(null);
  const downRef = useRef<HTMLButtonElement>(null);
  const [edges, setEdges] = useState<CompactNavEdges>({ overflow: false, up: false, down: false });

  const update = useCallback(() => {
    const rail = railRef.current;
    const scroller = scrollerRef.current;
    if (!rail || !scroller) return;
    const next = compactNavEdges(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight, rail.clientHeight);
    // 刚用的箭头要消失：焦点交给另一侧箭头，不溢出了就交给第一个导航项，不落回页面。
    const active = document.activeElement;
    const losing = (active === upRef.current && !next.up) || (active === downRef.current && !next.down);
    if (losing) {
      const other = active === upRef.current ? (next.down ? downRef.current : null) : (next.up ? upRef.current : null);
      (other ?? scroller.querySelector<HTMLElement>('button, [href], [tabindex]:not([tabindex="-1"])'))?.focus({ preventScroll: true });
    }
    setEdges(current => current.overflow === next.overflow && current.up === next.up && current.down === next.down ? current : next);
  }, []);

  useLayoutEffect(() => {
    const rail = railRef.current;
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!rail || !scroller || !content) return;
    update();
    // 箭头区出现或消失会改变滚动区高度，滚动区本身也要观察。
    const observer = new ResizeObserver(update);
    observer.observe(rail);
    observer.observe(scroller);
    observer.observe(content);
    return () => observer.disconnect();
  }, [update]);

  function step(direction: 1 | -1) {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const tops = Array.from(scroller.querySelectorAll<HTMLElement>('.dovun-compact-group'), group => group.offsetTop);
    const top = compactNavStepTarget(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight, tops, direction);
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    scroller.scrollTo({ top, behavior: reduce ? 'auto' : 'smooth' });
  }

  const arrow = (direction: 1 | -1) => {
    const label = t(direction > 0 ? 'sidebar.scrollDown' : 'sidebar.scrollUp');
    const Icon = direction > 0 ? ChevronDown : ChevronUp;
    return <Button ref={direction > 0 ? downRef : upRef} variant="ghost" size="bare" type="button" className="compact-nav-arrow"
      title={label} aria-label={label} aria-controls={id} onClick={() => step(direction)}>
      <Icon aria-hidden className="size-3.5" strokeWidth={2} />
    </Button>;
  };

  return <div ref={railRef} className="compact-nav-rail" data-overflow={edges.overflow || undefined}>
    {edges.overflow && <div className="compact-nav-slot" data-edge="top" style={{ height: COMPACT_NAV_SLOT }}>{edges.up && arrow(-1)}</div>}
    <div ref={scrollerRef} id={id} className="sidebar-scroll compact-nav-scroll" onScroll={update}>
      <div ref={contentRef}>{children}</div>
    </div>
    {edges.overflow && <div className="compact-nav-slot" data-edge="bottom" style={{ height: COMPACT_NAV_SLOT }}>{edges.down && arrow(1)}</div>}
  </div>;
}
