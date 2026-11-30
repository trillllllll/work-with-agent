import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';
import { PanelHeader, type PanelNavProps } from '@/components/ui/panel-header.js';
import { cn } from '@/lib/utils.js';
import './conversation.css';

export type ConversationHeader = {
  /** Layout and navigation (back, close, expand, shrink, main nav), always at the top-left. */
  nav?: PanelNavProps;
  sheetDrag?: boolean;
  /** Title area. */
  title: ReactNode;
  /** At most three trailing items, the "…" menu included. */
  actions?: ReactNode;
};

type ConversationShellProps = Omit<HTMLAttributes<HTMLElement>, 'children' | 'title'> & {
  as?: 'div' | 'section';
  presentation: 'side' | 'expanded' | 'direct';
  /** Content has scrolled under the floating header (reported by ConversationScroller). */
  scrolled: boolean;
  header: ConversationHeader;
  /** The message viewport, a ConversationScroller. */
  children: ReactNode;
  /** Bars that sit above the composer area inside the dock (e.g. the study topic bar). */
  dockLead?: ReactNode;
  /** Rows inside the composer area above the input: attachments, queue, receipts, notices. */
  composerLead?: ReactNode;
  composer: ReactNode;
  composerAreaProps?: HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | undefined>;
  /** Dialogs and sheets that belong to this conversation. */
  overlays?: ReactNode;
};

/**
 * The frame shared by the built-in assistant and Harness conversations:
 * one PanelHeader, the message viewport, and a dock with the composer.
 * The header and dock float over the messages; the dock's live height is published
 * as --assistant-dock-height so the scroller can reserve it.
 */
export function ConversationShell({ as: Tag = 'div', presentation, scrolled, header, children, dockLead, composerLead, composer, composerAreaProps, overlays, className, ...props }: ConversationShellProps) {
  const rootRef = useRef<HTMLElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const dock = dockRef.current;
    if (!root || !dock) return;
    const sync = () => root.style.setProperty('--assistant-dock-height', `${dock.offsetHeight}px`);
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);
  const { className: areaClassName, ...areaProps } = composerAreaProps ?? {};
  return <Tag ref={rootRef as never} className={cn('dovun-assistant assistant-glass flex h-full min-h-0 min-w-0 flex-col', className)}
    data-presentation={presentation} data-scrolled={scrolled || undefined} {...props}>
    <PanelHeader className="assistant-header shrink-0" data-chat-tools-region="header" data-task-sheet-drag={header.sheetDrag ? '' : undefined} mainClassName="assistant-identity" nav={header.nav} actions={header.actions}>
      {header.title}
    </PanelHeader>
    {children}
    <div ref={dockRef} className="assistant-dock">
      {dockLead}
      <div className={cn('assistant-composer-area assistant-compact-footer shrink-0', areaClassName)} data-chat-tools-region="composer" {...areaProps}>
        {composerLead}
        {composer}
      </div>
    </div>
    {overlays}
  </Tag>;
}
