import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { createBottomPin } from './bottom-pin.js';

export type ConversationScrollerHandle = {
  /** The scrolling element ([data-chat-scroll]). */
  element: () => HTMLDivElement | null;
  /** Re-pin to the bottom and follow new content. */
  jumpToLatest: () => void;
  /** Re-read the position after code moved the scroller away from the end (restored reading spot, history anchor). */
  settle: () => void;
};

type ConversationScrollerProps = {
  ref?: Ref<ConversationScrollerHandle>;
  /** Thread content. */
  children: ReactNode;
  /** Rendered above the thread, e.g. the empty state. */
  before?: ReactNode;
  /** Values whose change can grow the thread; the scroller follows the bottom after each change while pinned. */
  followKey: readonly unknown[];
  /** Bumped by each send so the list re-pins and jumps to the just-appended message. */
  sendSeq?: number;
  /** While true, the scroller neither follows the bottom nor updates the pin (e.g. restoring a reading position). */
  holdFollow?: () => boolean;
  /** Reports whether content has scrolled under the floating header. */
  onScrolledChange?: (scrolled: boolean) => void;
  /** Called after the pin has taken a user or layout scroll into account. */
  onScrollSettled?: (element: HTMLDivElement, pinned: boolean) => void;
};

const metrics = (el: HTMLElement) => ({ scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight });

/**
 * The message viewport shared by the built-in assistant and Harness conversations:
 * follows the bottom while the reader is there, never steals an upward scroll
 * (wheel, touch, keyboard, scrollbar), and offers "jump to latest" once they leave it.
 */
export function ConversationScroller({ ref, children, before, followKey, sendSeq = 0, holdFollow, onScrolledChange, onScrollSettled }: ConversationScrollerProps) {
  const { t } = useTranslation('chat');
  const scrollRef = useRef<HTMLDivElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const pinRef = useRef(createBottomPin());
  const scrollIntent = useRef({ top: 0, until: 0 });
  const intentTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const touchY = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const hold = useRef(holdFollow);
  hold.current = holdFollow;

  const updateJump = (el: HTMLElement) => setShowJump(!pinRef.current.isPinned() && el.scrollHeight > el.clientHeight * 1.5);

  const resizeToBottom = () => {
    const el = scrollRef.current;
    // A wheel default action can arrive after ResizeObserver. Give the active gesture the
    // first move, then resume following if it never actually scrolled this container upward.
    if (!el || hold.current?.() || performance.now() < scrollIntent.current.until) return;
    const next = pinRef.current.onResize(metrics(el));
    if (next !== null && next !== el.scrollTop) el.scrollTop = next;
  };

  const clearScrollIntent = () => {
    const deferred = intentTimer.current !== undefined;
    scrollIntent.current.until = 0;
    clearTimeout(intentTimer.current); intentTimer.current = undefined;
    if (deferred) resizeToBottom();
  };

  const noteScrollIntent = () => {
    const el = scrollRef.current;
    if (!el) return;
    scrollIntent.current = { top: el.scrollTop, until: performance.now() + 700 };
    clearTimeout(intentTimer.current);
    intentTimer.current = setTimeout(() => { intentTimer.current = undefined; scrollIntent.current.until = 0; resizeToBottom(); }, 700);
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    onScrolledChange?.(el.scrollTop > 2);
    if (hold.current?.()) return;
    const pin = pinRef.current;
    const intent = scrollIntent.current;
    // Intent alone never unpins: the scroller must actually move upward. This also covers a
    // wheel/touch/key/scrollbar movement arriving in the same frame as streamed content growth.
    pin.onScroll(metrics(el), performance.now() <= intent.until && el.scrollTop < intent.top - 1);
    intent.top = el.scrollTop;
    updateJump(el);
    onScrollSettled?.(el, pin.isPinned());
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    clearScrollIntent();
    pinRef.current.pin();
    if (el && !hold.current?.()) {
      const next = pinRef.current.onResize(metrics(el));
      if (next !== null) el.scrollTop = next;
    }
    setShowJump(false);
  };

  useImperativeHandle(ref, () => ({
    element: () => scrollRef.current,
    jumpToLatest,
    settle: () => {
      const el = scrollRef.current;
      if (!el) return;
      pinRef.current.onScroll(metrics(el), true);
      updateJump(el);
    },
  }));

  // followKey has a fixed length per caller.
  useLayoutEffect(resizeToBottom, followKey);

  useEffect(() => () => clearTimeout(intentTimer.current), []);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const scroller = scrollRef.current;
    const thread = threadRef.current;
    if (!scroller || !thread) return;
    const observer = new ResizeObserver(resizeToBottom);
    observer.observe(scroller);
    observer.observe(thread);
    return () => observer.disconnect();
  }, []);

  const prevSendSeq = useRef(sendSeq);
  useEffect(() => {
    // Sending implies watching the new exchange, so re-pin even if the user had scrolled up.
    // The effect runs after the commit that appended the sent message, so the scroller measures the real bottom.
    if (sendSeq === prevSendSeq.current) return;
    prevSendSeq.current = sendSeq;
    jumpToLatest();
  }, [sendSeq]);

  return (
    <div className="assistant-messages relative min-h-0 min-w-0 flex-1">
      {/* HtmlBlock's lazy observer uses [data-chat-scroll] as its root. */}
      <div data-chat-scroll ref={scrollRef} onScroll={handleScroll}
        onWheelCapture={(event) => { if (event.deltaY < 0) noteScrollIntent(); else if (event.deltaY > 0) clearScrollIntent(); }}
        onTouchStartCapture={(event) => { touchY.current = event.touches[0]?.clientY ?? 0; }}
        onTouchMoveCapture={(event) => { const next = event.touches[0]?.clientY ?? touchY.current; if (next > touchY.current) noteScrollIntent(); else if (next < touchY.current) clearScrollIntent(); touchY.current = next; }}
        onKeyDownCapture={(event) => {
          if ((event.target as Element).closest('input, textarea, select, button, [contenteditable], [role="textbox"]')) return;
          if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey) noteScrollIntent();
          else if (['ArrowDown', 'PageDown', 'End', ' '].includes(event.key)) clearScrollIntent();
        }}
        onPointerDownCapture={(event) => { if (event.target === event.currentTarget) noteScrollIntent(); }}
        onPointerMoveCapture={(event) => { if (event.buttons === 1 && event.target === event.currentTarget) noteScrollIntent(); }}
        className="glass-scrollbar h-full min-w-0 overflow-y-auto overscroll-contain px-3 py-3">
        {before}
        <div ref={threadRef} className="assistant-thread flex min-w-0 max-w-full flex-col gap-5">
          {children}
        </div>
      </div>
      {showJump && (
        <Button type="button" size="sm" variant="secondary" className="assistant-jump absolute right-3 bottom-3 min-h-11 rounded-full shadow-[var(--surface-float-shadow)]" onClick={jumpToLatest}>
          <ArrowDown aria-hidden="true" />{t('messageList.jumpToBottom')}
        </Button>
      )}
    </div>
  );
}
