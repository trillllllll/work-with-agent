import { Surface } from '@/components/ui/surface.js';
import { MarkdownTableLayout } from '@/components/shared/ResponsiveMarkdownTable.js';
import type { ReactNode } from 'react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import type { HistoryView } from '@/lib/conversation-history.js';
import { presentChatMessages, unplacedApprovals, type Approval, type ChatMessage } from '@/chat.js';
import { assistantTurns } from './assistant-process.js';
import { MessageItem } from './MessageItem.js';
import { ApprovalCard } from './ApprovalCard.js';
import { isAppChangeApproval, ReviewCard } from './ReviewCard.js';
import { isTaskBatchApproval, TaskBatchCard } from './TaskBatchCard.js';
import { ConversationScroller, type ConversationScrollerHandle } from './ConversationScroller.js';

type MessageListProps = {
  messages: ChatMessage[];
  activeRunId?: string;
  emptyState?: ReactNode;
  notice?: ReactNode;
  approvals: Approval[];
  approvalPending: boolean;
  executingApprovalId: string;
  unknownApprovalIds: string[];
  unresolvedApprovalIds: string[];
  phase: '' | 'approve' | 'reject';
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
  onChanged: () => void;
  onRepreviewed?: (body: { approvalId?: string; previewHash?: string; supersedesApprovalId?: string; approval?: { id: string; status: string; toolName: string; conversationId?: string | null; envelope?: unknown } }) => void;
  /** Bumped by each send so the list re-pins and jumps to the just-appended message. */
  sendSeq?: number;
  /** Reports whether content has scrolled under the floating header. */
  onScrolledChange?: (scrolled: boolean) => void;
  /** Older pages of this conversation: whether more exist, are loading, or failed. */
  history?: HistoryView;
  /** Loads the next older page; resolves false when nothing was added. */
  onLoadOlder?: () => Promise<boolean>;
  /** Changes with the open conversation, so a pending anchor never applies to another thread. */
  historyKey?: string;
};

/** Distance from the top (px) at which an upward scroll starts loading the older page. */
const NEAR_TOP = 160;

function firstVisibleTurn(scroll: HTMLElement) {
  const top = scroll.getBoundingClientRect().top;
  return Array.from(scroll.querySelectorAll<HTMLElement>('[data-assistant-turn]')).find((item) => item.dataset.assistantTurn && item.getBoundingClientRect().bottom > top);
}

/** The built-in assistant's thread inside the shared ConversationScroller. */
export function MessageList({ messages, activeRunId, emptyState, notice, approvals, approvalPending, executingApprovalId, unknownApprovalIds, unresolvedApprovalIds, phase, onApprove, onReject, onChanged, onRepreviewed, sendSeq = 0, onScrolledChange, history, onLoadOlder, historyKey = '' }: MessageListProps) {
  const { t } = useTranslation('chat');
  const scroller = useRef<ConversationScrollerHandle>(null);
  // Same idea as the Harness history anchor: remember the first visible turn and
  // its offset, then restore that offset once the older page is in the DOM.
  const anchor = useRef<{ key: string; row?: HTMLElement; top: number; height: number; count: number } | null>(null);
  const canLoad = Boolean(onLoadOlder && history?.hasOlder && !history.loading);

  const loadOlder = () => {
    if (!onLoadOlder || !canLoad || anchor.current) return;
    const scroll = scroller.current?.element();
    if (scroll) {
      const row = firstVisibleTurn(scroll);
      anchor.current = { key: historyKey, row, top: row?.getBoundingClientRect().top ?? 0, height: scroll.scrollHeight, count: messages.length };
      scroller.current?.settle();
    }
    void onLoadOlder().then((added) => { if (!added) anchor.current = null; }, () => { anchor.current = null; });
  };

  useLayoutEffect(() => {
    const scroll = scroller.current?.element(), saved = anchor.current;
    if (!scroll || !saved) return;
    if (saved.key !== historyKey) { anchor.current = null; return; }
    if (messages.length <= saved.count) return;
    anchor.current = null;
    if (saved.row?.isConnected) scroll.scrollTop += saved.row.getBoundingClientRect().top - saved.top;
    else scroll.scrollTop += scroll.scrollHeight - saved.height;
    scroller.current?.settle();
  }, [messages, historyKey]);

  // A first window shorter than the viewport cannot be scrolled up, so fill it.
  useEffect(() => {
    const scroll = scroller.current?.element();
    if (scroll && canLoad && !history?.error && scroll.scrollHeight <= scroll.clientHeight + NEAR_TOP) loadOlder();
  }, [messages, canLoad, history?.error]);

  useEffect(() => {
    const locate = (event: Event) => {
      const approvalId = (event as CustomEvent<{ approvalId?: string }>).detail?.approvalId;
      const root = scroller.current?.element();
      if (!approvalId || !root) return;
      const card = root.querySelector(`[data-approval-id="${CSS.escape(approvalId)}"]`);
      if (!(card instanceof HTMLElement)) return;
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      card.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
      card.classList.remove('approval-locate');
      void card.offsetWidth;
      card.classList.add('approval-locate');
      const title = card.querySelector('h2');
      if (title instanceof HTMLElement) { title.tabIndex = -1; title.focus(); }
    };
    window.addEventListener('dovun-locate-approval', locate);
    return () => window.removeEventListener('dovun-locate-approval', locate);
  }, []);

  return (
    <ConversationScroller ref={scroller} followKey={[messages, approvals]} sendSeq={sendSeq} onScrolledChange={onScrolledChange}
      onScrollSettled={(scroll, pinned) => { if (!pinned && scroll.scrollTop <= NEAR_TOP && !history?.error) loadOlder(); }}
      before={!messages.length && !approvals.length && (emptyState ?? (
        <div className="flex flex-col items-center px-6 py-16 text-center">
          <Surface as="div" tone="subtle" className="grid size-12 place-items-center rounded-2xl border-primary/15 text-brand-link">
            <Sparkles className="size-5" />
          </Surface>
          <p className="mt-4 max-w-xs text-[13px] leading-relaxed text-muted-foreground">
            {t('messageList.empty')}
          </p>
        </div>
      ))}>
      {history?.hasOlder && onLoadOlder && <div className="assistant-history-more flex flex-col items-center gap-1" data-testid="assistant-history-more">
        <Button type="button" variant="ghost" size="sm" className="mx-auto min-h-11" disabled={history.loading} onClick={loadOlder}>
          {t(history.loading ? 'messageList.loadingOlder' : history.error ? 'messageList.retryOlder' : 'messageList.loadOlder')}
        </Button>
        {history.error && <p role="alert" className="text-center text-xs text-destructive [overflow-wrap:anywhere]">{history.error}</p>}
      </div>}
      <MarkdownTableLayout.Provider value="scroll">
        {assistantTurns(presentChatMessages(messages)).map((turn, turnIndex) => <div key={turn[0].id ?? turnIndex} className="assistant-turn" data-assistant-turn={turn[0].id ?? ''}>{turn.map((message, index) => <MessageItem key={message.id ?? index} message={message} processActive={Boolean(activeRunId && turn.some(item => item.runId === activeRunId))} processMessages={turn} hideProcess={index > 0} approvals={approvals} approvalPending={approvalPending} executingApprovalId={executingApprovalId} unknownApprovalIds={unknownApprovalIds} unresolvedApprovalIds={unresolvedApprovalIds} phase={phase} onApprove={onApprove} onReject={onReject} onChanged={onChanged} onRepreviewed={onRepreviewed} />)}</div>)}
      </MarkdownTableLayout.Provider>
      {unplacedApprovals(messages, approvals).filter((approval) => isTaskBatchApproval(approval) || isAppChangeApproval(approval) || !approval.status || approval.status === 'pending').map((approval) => isAppChangeApproval(approval) ? <ReviewCard key={approval.approvalId} approval={approval} phase={approval.approvalId === executingApprovalId ? phase : ''} unknown={unknownApprovalIds.includes(approval.approvalId)} unresolved={unresolvedApprovalIds.includes(approval.approvalId)} onApprove={onApprove} onReject={onReject} onChanged={onChanged} onRepreviewed={onRepreviewed} /> : isTaskBatchApproval(approval) ? <TaskBatchCard key={approval.approvalId} approval={approval} executing={approval.approvalId === executingApprovalId} unknown={unknownApprovalIds.includes(approval.approvalId)} onApprove={onApprove} onReject={onReject} /> : <ApprovalCard key={approval.approvalId} approval={approval} pending={approvalPending} onApprove={onApprove} onReject={onReject} />)}
      {notice}
    </ConversationScroller>
  );
}
