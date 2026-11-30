import type { HTMLAttributes, ReactNode, Ref, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Ellipsis, X } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { Modal } from '@/components/ui/modal.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import type { ContextUsage } from '@/lib/context-usage.js';
import { cn } from '@/lib/utils.js';
import { ContextUsageRing } from './ContextUsageRing.js';

/**
 * One message row in either conversation. User text sits in the shared bubble;
 * `after` holds what follows the bubble (receipts, context, answer footer, cards).
 */
export function ConversationMessage({ role, bubble = role === 'user', bubbleClassName, className, children, after, ...props }: Omit<HTMLAttributes<HTMLDivElement>, 'role'> & {
  role: 'user' | 'assistant' | 'system' | (string & {});
  /** Wrap children in an inner element; user messages always get the bubble style. */
  bubble?: boolean;
  bubbleClassName?: string;
  after?: ReactNode;
}) {
  return <div className={cn('assistant-message min-w-0', role === 'user' && 'assistant-user-message ml-auto', className)} data-role={role} {...props}>
    {bubble ? <div className={cn(role === 'user' && 'assistant-user-bubble', bubbleClassName)}>{children}</div> : children}
    {after}
  </div>;
}

export type ComposerAttachment = { key: string; label: string; removeLabel: string; onRemove: () => void; disabled?: boolean };

/** Attachments waiting to go with the next message, shown right above the input in both conversations. */
export function ComposerAttachments({ items }: { items: ComposerAttachment[] }) {
  if (!items.length) return null;
  return <div className="assistant-attachments" data-composer-attachments="">
    {items.map(item => <div className="assistant-attachment" key={item.key}>
      <span className="min-w-0 flex-1 truncate" title={item.label}>{item.label}</span>
      <Button type="button" variant="ghost" size="icon-xs" disabled={item.disabled} onClick={item.onRemove} aria-label={item.removeLabel}><X /></Button>
    </div>)}
  </div>;
}

/** The composer's "…": opens this conversation's input tools sheet. A dot marks attached references. */
export function ComposerToolsButton({ ref, open, indicator, onClick, title, testId }: {
  ref?: Ref<HTMLButtonElement>; open: boolean; indicator?: boolean; onClick: () => void; title?: string; testId: string;
}) {
  const { t } = useTranslation('chat');
  return <Button ref={ref} type="button" variant="ghost" size="icon" className="assistant-tools-trigger size-11 shrink-0" data-testid={testId}
    aria-haspopup="dialog" aria-expanded={open} aria-label={t('chatPanel.inputTools')} title={title ?? t('chatPanel.inputTools')} onClick={onClick}>
    <Ellipsis />{indicator && <span className="assistant-tools-indicator" aria-hidden="true" />}
  </Button>;
}

/** Context usage ring in the composer; opens the conversation's usage details. */
export function ContextUsageButton({ ref, stats, pending, label, onClick, testId }: {
  ref?: Ref<HTMLButtonElement>;
  stats: Pick<ContextUsage, 'estimatedInputTokens' | 'contextWindow'> | null;
  pending?: boolean; label: string; onClick: () => void; testId: string;
}) {
  return <Button ref={ref} type="button" variant="plain" size="bare" className="assistant-context-trigger assistant-context-ring-trigger shrink-0" data-testid={testId}
    aria-haspopup="dialog" aria-label={label} title={label} onClick={onClick}>
    <ContextUsageRing stats={stats} pending={pending} />
  </Button>;
}

/**
 * A details sheet of a conversation (input tools, history, usage, briefing): close at the top-left,
 * bottom sheet on phones, focus back to the control that opened it.
 */
export function ConversationSheet({ title, onClose, returnFocus, showTitle = true, className = 'assistant-tools-sheet', children }: {
  title: string; onClose: () => void; returnFocus?: RefObject<HTMLElement | null>; showTitle?: boolean; className?: string; children: ReactNode;
}) {
  const { t } = useTranslation('chat');
  return <Modal title={title} onClose={onClose} data-assistant-floating className={className} onCloseAutoFocus={event => {
    const trigger = returnFocus?.current;
    if (trigger?.isConnected && trigger.getClientRects().length) { event.preventDefault(); trigger.focus(); }
  }}>
    <PanelHeader as="div" className="gap-2" nav={{ close: { onClick: onClose, label: t('chatPanel.closeDetails') } }}>
      {showTitle && <h3 className="text-sm font-semibold">{title}</h3>}
    </PanelHeader>
    {children}
  </Modal>;
}

/** A titled group inside a ConversationSheet. */
export function ConversationSheetSection({ label, first, children }: { label: string; first?: boolean; children: ReactNode }) {
  return <section className={cn('min-w-0 space-y-2', !first && 'border-t pt-3')} aria-label={label}>
    <h4 className="text-xs font-semibold text-muted-foreground">{label}</h4>
    {children}
  </section>;
}
