import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefCallback } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { History, Settings, Sparkles, Trash2 } from 'lucide-react';
import { SheetGrip } from '@/components/layout/SheetGrip.js';
import { BackButton, CloseIconButton } from '@/components/ui/nav-buttons.js';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog.js';
import { Button } from '@/components/ui/button.js';
import { TaskSheetMotion, type TaskSheetSnap } from '@/lib/task-sheet-motion.js';
import { cn } from '@/lib/utils.js';

export type WorkspaceModalView = 'settings' | 'trash' | 'changes';

/** Portaled popovers and the assistant sit outside the dialog node. A click there is still part of this window. */
function keepWorkspaceInteraction(event: { target: EventTarget | null; preventDefault(): void }) {
  const candidate = event.target;
  const element = candidate instanceof Element ? candidate : candidate instanceof Node ? candidate.parentElement : null;
  if (element?.closest('[data-assistant-floating], [data-slot="popover-content"], [data-radix-popper-content-wrapper]')) event.preventDefault();
}

type WorkspaceModalProps = {
  suspended?: boolean;
  assistantOpen?: boolean;
  assistantSlot?: RefCallback<HTMLDivElement>;
  onOpenAssistant?: () => void;
  /** Phones: dragging the assistant sheet down closes it again. */
  onCloseAssistant?: () => void;
  /** Phones: true while the assistant sheet should play its entrance rise. */
  assistantEntrance?: boolean;
  view: WorkspaceModalView;
  /** Below 1024px the modal is full screen: a settings list, detail pages, and a floating assistant button. */
  mobile?: boolean;
  /** Title of the open settings category on phones; null shows the category list. */
  detailTitle?: string | null;
  /** Phones: the "‹" button on a detail page goes back to the settings list. */
  onBack?: () => void;
  onViewChange: (view: WorkspaceModalView) => void;
  onClose: () => void;
  settings: ReactNode;
  trash: ReactNode;
  changes: ReactNode;
};

export function WorkspaceModal({ suspended = false, assistantOpen, assistantSlot, onOpenAssistant, onCloseAssistant, assistantEntrance, view, mobile = false, detailTitle = null, onBack, onViewChange, onClose, settings, trash, changes }: WorkspaceModalProps) {
  const { t } = useTranslation('workspace');
  const tabs: { view: WorkspaceModalView; label: string; icon: typeof Settings }[] = [
    { view: 'settings', label: t('modal.settings'), icon: Settings },
    { view: 'trash', label: t('modal.trash'), icon: Trash2 },
    { view: 'changes', label: t('modal.changes'), icon: History },
  ];
  const content = view === 'settings' ? settings : view === 'trash' ? trash : changes;
  const currentLabel = tabs.find((tab) => tab.view === view)!.label;
  // Phones: trash and changes are detail pages of the settings list as well.
  const mobileDetail = mobile ? (view === 'settings' ? detailTitle : currentLabel) : null;

  const [businessHost] = useState(() => { const node = document.createElement('div'); node.className = 'flex min-h-0 flex-1 flex-col'; return node; });
  const [businessSlot, setBusinessSlot] = useState<HTMLDivElement | null>(null);
  const [parkingSlot, setParkingSlot] = useState<HTMLDivElement | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const slot = suspended ? parkingSlot : businessSlot;
    if (slot) slot.appendChild(businessHost);
  }, [suspended, parkingSlot, businessSlot, businessHost]);
  // Every page starts at the top, and entering a detail page moves focus to its back button.
  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = 0; }, [view, mobileDetail]);
  const enteredDetail = useRef(false);
  useLayoutEffect(() => {
    if (!mobileDetail) { enteredDetail.current = true; return; }
    if (enteredDetail.current) backButton.current?.focus();
    enteredDetail.current = false;
  }, [mobileDetail]);

  // Close leads the header unless a back button already holds the top-left (then close trails).
  const closeButton = !assistantOpen && (
    <DialogClose asChild>
      <CloseIconButton label={t('modal.close')} />
    </DialogClose>
  );

  // 手机上助手以底部抽屉盖在弹层内容上：3/4 起、可拉全屏、下拉收回，弹层内容留在底下可见。
  const assistantSheet = mobile && assistantOpen;
  const [sheetNode, setSheetNode] = useState<HTMLDivElement | null>(null);
  const [sheetMotion] = useState(() => new TaskSheetMotion());
  const [snap, setSnap] = useState<TaskSheetSnap>('half');
  const closeAssistantRef = useRef(onCloseAssistant);
  closeAssistantRef.current = onCloseAssistant;
  const setSlotNode = useCallback((node: HTMLDivElement | null) => {
    setSheetNode(node);
    return assistantSlot?.(node);
  }, [assistantSlot]);
  useLayoutEffect(() => {
    if (!assistantSheet || !sheetNode) { sheetMotion.attach(null); return; }
    sheetMotion.onSnap = setSnap;
    sheetMotion.onRequestClose = () => closeAssistantRef.current?.();
    sheetMotion.attach(sheetNode);
    setSnap('half');
    return () => sheetMotion.attach(null);
  }, [assistantSheet, sheetNode, sheetMotion]);

  const header = mobile ? (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-black/[0.06] px-3 dark:border-white/[0.08]">
      {mobileDetail ? (
        <>
          <BackButton ref={backButton} className="-ml-1" aria-label={t('settings:layout.nav.back')} onClick={onBack}>
            <span className="workspace-modal-detail-title truncate">{mobileDetail}</span>
          </BackButton>
          <DialogTitle className="sr-only">{mobileDetail}</DialogTitle>
          <span className="flex-1" />
          {closeButton}
        </>
      ) : (
        <>
          {closeButton}
          <DialogTitle className="workspace-modal-title min-w-0 flex-1 truncate px-1 text-lg font-semibold">{t('modal.settings')}</DialogTitle>
        </>
      )}
    </header>
  ) : (
    <header className="flex shrink-0 items-center gap-3 border-b border-black/[0.06] px-5 py-3 dark:border-white/[0.08] sm:px-6">
      {closeButton}
      <DialogTitle className="sr-only">{currentLabel}</DialogTitle>
      <nav className="min-w-0 overflow-x-auto [scrollbar-width:none]" aria-label={t('modal.nav')}>
        <div className="flex min-w-max gap-1 rounded-full border border-[var(--glass-border)] bg-muted p-1 shadow-[var(--surface-input-shadow)]">
          {tabs.map(({ view: tabView, label, icon: Icon }) => {
            const active = tabView === view;
            return (
              <Button variant="row" size="bare"
                key={tabView}
                type="button"
                aria-label={label}
                aria-current={active ? 'page' : undefined}
                onClick={() => onViewChange(tabView)}
                className={cn(
                  'group flex min-h-9 items-center gap-2 rounded-full px-4 py-1.5 text-left transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 motion-reduce:transition-none',
                )}
              >
                <Icon className={cn('size-4 shrink-0 transition-colors', active ? 'text-brand-link' : 'text-muted-foreground group-hover:text-foreground')} />
                <span className="whitespace-nowrap text-[13px] font-medium">{label}</span>
              </Button>
            );
          })}
        </div>
      </nav>
      <span className="flex-1" />
      <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={onOpenAssistant}><Sparkles className="size-4" />{t('modal.assistant')}</Button>
    </header>
  );

  return (<>
    <div hidden ref={setParkingSlot} />
    <Dialog open={!suspended} onOpenChange={(open) => { if (!open) onClose(); }}>
    {createPortal(<>
        {header}
        <section className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--surface-panel)]">
          <div ref={scroller} data-testid="workspace-modal-scroller" data-page-scroll className="glass-scrollbar h-full min-h-0 overflow-y-auto overscroll-contain">{content}</div>
          {mobile && !assistantOpen && (
            <Button
              type="button"
              data-testid="workspace-assistant-fab"
              className="absolute right-4 z-10 h-11 rounded-full px-4 shadow-[var(--surface-float-shadow)]"
              style={{ bottom: 'calc(16px + env(safe-area-inset-bottom))' }}
              onClick={onOpenAssistant}
            >
              <Sparkles className="size-4" />{t('modal.assistant')}
            </Button>
          )}
        </section>
</>, businessHost)}
      <DialogContent
        data-mobile-nav-page={mobile || undefined}
        onInteractOutside={keepWorkspaceInteraction}
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn(
          'glass-overlay flex flex-col gap-0 p-0 text-foreground duration-300',
          'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-[0.98] motion-reduce:!animate-none',
          mobile
            ? 'h-dvh w-full max-w-none rounded-none pt-[env(safe-area-inset-top)]'
            : 'h-[80dvh] w-[min(78vw,1120px)] max-w-[min(1120px,calc(100%-2rem))] rounded-xl',
          assistantOpen && 'assistant-workspace-open lg:!w-[calc(100vw-2rem)] lg:!max-w-[1440px]',
        )}
      >
        <div className="flex min-h-0 flex-1"><div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div ref={setBusinessSlot} className="flex min-h-0 flex-1 flex-col" />
        </div>{assistantSheet ? (
          <div className="dovun-mobile-sheet flex flex-col" data-sheet-snap={snap} data-entrance={assistantEntrance || undefined}>
            <SheetGrip snap={snap} onToggle={() => sheetMotion.moveTo(snap === 'full' ? 'half' : 'full')} />
            <div ref={setSlotNode} className="dovun-chat-slot min-h-0 min-w-0 flex-1 overflow-hidden" />
          </div>
        ) : (
          <div ref={setSlotNode} className={cn("dovun-chat-slot min-h-0 min-w-0 overflow-hidden", mobile ? 'hidden' : 'w-[400px] shrink-0', !assistantOpen && 'hidden')} />
        )}</div>
      </DialogContent>
    </Dialog>
  </>);
}
