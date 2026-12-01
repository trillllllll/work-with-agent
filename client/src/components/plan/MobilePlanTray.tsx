import type { ReactNode, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, ChevronUp, GripVertical, X } from 'lucide-react';
import type { Task } from '@/lib/api.js';
import { oldestOverdue } from '@/lib/plan-focus.js';
import { scheduleLabel } from '@/lib/schedule.js';
import { Button } from '@/components/ui/button.js';
import { Surface } from '@/components/ui/surface.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import './mobile-plan-tray.css';

export function MobilePlanNotice({ count, overdue, hiddenCount, stagedCount, entry, onOpen, open }: { count: number; overdue: boolean; hiddenCount: number; stagedCount: number; entry: RefObject<HTMLButtonElement | null>; onOpen: () => void; open: boolean }) {
  const { t } = useTranslation('plan');
  if (!count && !overdue && !stagedCount) return null;
  return <div className="plan-notice plan-mobile-notice" data-testid="plan-notice">
    <Button ref={entry} variant="row" size="bare" className="plan-mobile-tray-entry" data-testid="compact-tray-entry" aria-haspopup="dialog" aria-expanded={open} onClick={onOpen}>
      <span>{t('plan.trayCount', { count })}</span>
      {hiddenCount > 0 && <span className="plan-mobile-hidden-count" data-testid="hidden-staging-indicator">{t('staging.hiddenCount', { count: hiddenCount })}</span>}
      {overdue && <span className="plan-mobile-has-overdue">{t('staging.hasOverdue')}</span>}
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
    </Button>
  </div>;
}

type SheetProps = {
  open: boolean; staged: Task[]; unplanned: Task[]; overdue: Task[]; today: string; dockHidden: boolean; busy: boolean;
  onClose: () => void; onRestore: () => void; onStage: (task: Task) => void; onRemove: (id: string) => void;
  opener: RefObject<HTMLButtonElement | null>;
};

export function MobilePlanTraySheet({ open, staged, unplanned, overdue, today, dockHidden, busy, onClose, onRestore, onStage, onRemove, opener }: SheetProps) {
  const { t } = useTranslation('plan');
  const selected = new Set(staged.map(task => task.id));
  const section = (items: Task[], late: boolean) => {
    const label = t(late ? 'staging.overdueSection' : 'staging.unplannedSection');
    return <section aria-label={label} className="plan-mobile-tray-section">
      <h3 className="plan-mobile-tray-section-title">{label} <span className="tabular-nums">{items.length}</span></h3>
      {!items.length ? <p className="px-1 py-3 text-sm text-muted-foreground">{t('staging.noUnplanned')}</p> : <Surface tone="sheet" className="workspace-rows plan-mobile-tray-list">
        {items.map(task => <div key={task.id} className="workspace-row plan-mobile-tray-task" data-task-id={task.id}>
          <div className="min-w-0 flex-1">
            <p className="plan-mobile-tray-title">{task.title}</p>
            <p className="plan-mobile-tray-meta">{late && <><span className="text-destructive">{t('plan.overdueDays', { count: oldestOverdue([task], today)?.days ?? 0 })}</span><span> · </span></>}{scheduleLabel(task)}</p>
          </div>
          <Button variant="outline" size="sm" className="plan-mobile-tray-action" aria-label={t(selected.has(task.id) ? 'staging.stagedTask' : 'staging.arrangeTask', { title: task.title })} disabled={busy || selected.has(task.id)} onClick={() => onStage(task)}>{t(selected.has(task.id) ? 'staging.staged' : 'staging.arrange')}</Button>
        </div>)}
      </Surface>}
    </section>;
  };
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent surface="glass" motion="none" showCloseButton={false} className="dovun-mobile-sheet plan-mobile-tray-sheet"
      data-sheet-snap="peek" data-stage-expanded={staged.length > 0 || undefined} data-entrance=""
      onCloseAutoFocus={event => { event.preventDefault(); opener.current?.focus({ preventScroll: true }); }}>
      <PanelHeader className="plan-mobile-tray-header" nav={{ close: { label: t('staging.closeSheet'), onClick: onClose } }}>
        <DialogTitle className="text-base">{t('staging.unplannedSection')}</DialogTitle>
        <DialogDescription className="mt-1 text-xs">{t('staging.sheetHint')}</DialogDescription>
      </PanelHeader>
      {staged.length > 0 && <div className="plan-mobile-tray-pinned"><section className="plan-mobile-staging" data-testid="expanded-staging" aria-label={t('staging.label')}>
        <div className="plan-mobile-stage-label"><strong>{t('staging.count', { count: staged.length })}</strong>
          {dockHidden ? <Button variant="outline" size="sm" className="plan-mobile-restore-dock" aria-label={t('staging.restoreDockLabel')} onClick={onRestore}>{t('staging.restoreDock')}</Button> : <span>{t('staging.collapseHint')}</span>}
        </div>
        {dockHidden && <p className="plan-mobile-stage-hidden-note">{t('staging.hiddenHint')}</p>}
        <div className="plan-mobile-stage-full-list">{staged.map(task => <div key={task.id} className="plan-mobile-stage-full-row" data-stage-id={task.id}>
          <GripVertical aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate" title={task.title}>{task.title}</span>
          <Button variant="ghost" size="icon-sm" className="plan-mobile-stage-remove" aria-label={t('staging.removeTask', { title: task.title })} disabled={busy} onClick={() => onRemove(task.id)}><X /></Button>
        </div>)}</div>
      </section></div>}
      <div className="plan-mobile-tray-body">{overdue.length > 0 && section(overdue, true)}{section(unplanned, false)}</div>
    </DialogContent>
  </Dialog>;
}

export function MobilePlanDock({ tasks, busy, agenda, onOpen, onHide, renderDrag }: { tasks: Task[]; busy: boolean; agenda: boolean; onOpen: () => void; onHide: () => void; renderDrag: (task: Task, children: ReactNode) => ReactNode }) {
  const { t } = useTranslation('plan');
  if (!tasks.length) return null;
  const remaining = tasks.length - 3;
  return <Surface as="section" tone="overlay" className="plan-mobile-dock" data-testid="staging-dock" aria-label={t('staging.dockLabel')}>
    <PanelHeader as="div" className="plan-mobile-dock-header" nav={{ close: { label: t('staging.hideDock'), onClick: onHide, disabled: busy } }}
      actions={<Button variant="ghost" size="sm" className="plan-mobile-dock-expand" onClick={onOpen} aria-label={remaining > 0 ? t('staging.expandMore', { count: remaining }) : t('staging.expand')}>
        {remaining > 0 ? t('staging.more', { count: remaining }) : t('staging.expandShort')}<ChevronUp className="size-4" />
      </Button>}>
      <div className="plan-mobile-dock-title"><strong>{t('staging.count', { count: tasks.length })}</strong><span>{t(agenda ? 'staging.agendaHint' : 'staging.dragHint')}</span></div>
    </PanelHeader>
    <div className="plan-mobile-dock-list">{tasks.slice(0, 3).map(task => renderDrag(task, <div className="plan-mobile-drag-content" data-stage-id={task.id} data-testid="staged-drag">
      <GripVertical aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate" title={task.title}>{task.title}</span>
    </div>))}</div>
  </Surface>;
}
