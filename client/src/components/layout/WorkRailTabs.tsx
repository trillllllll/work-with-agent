import { FileText, Sparkles, X } from 'lucide-react';
import type { TaskSheetSnap } from '@/lib/task-sheet-motion.js';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';

type RailTab = 'task' | 'assistant';
/** On phones the rail is a bottom sheet: a grip above the header toggles 3/4 and full, and both can be dragged. */
type SheetControl = { snap: TaskSheetSnap; onToggle: () => void };
export function WorkRailTabs({ active, hasDraft, onSelect, onClose, sheet }: { active: RailTab; hasDraft: boolean; onSelect: (tab: RailTab) => void; onClose: () => void; sheet?: SheetControl }) {
  const { t } = useTranslation('app');
  const tabs = [{ key: 'task', icon: FileText }, { key: 'assistant', icon: Sparkles }] as const;
  return <>
  {sheet && <Button variant="plain" size="bare" type="button" data-task-sheet-drag className="dovun-sheet-grip" aria-expanded={sheet.snap === 'full'} aria-label={t(sheet.snap === 'full' ? 'workRail.collapseSheet' : 'workRail.expandSheet')} title={t(sheet.snap === 'full' ? 'workRail.collapseSheet' : 'workRail.expandSheet')} onClick={sheet.onToggle}><span aria-hidden="true" /></Button>}
  <header className="dovun-rail-header" data-task-sheet-drag={sheet ? '' : undefined}>
    <Button variant="ghost" size="icon" className="dovun-rail-close rounded-full text-foreground/70 hover:text-foreground" aria-label={t('workRail.close')} onClick={onClose}><X /></Button>
    <div className="dovun-rail-tabs" role="tablist" aria-label={t('workRail.title')}>
      {tabs.map(({ key, icon: Icon }, index) => <Button key={key} id={`work-rail-tab-${key}`} variant="tab" size="bare" role="tab" aria-label={t(`workRail.${key}`)} aria-selected={active === key} aria-controls={`work-rail-panel-${key}`} tabIndex={active === key ? 0 : -1} onClick={() => onSelect(key)} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'task' : event.key === 'End' ? 'assistant' : tabs[1 - index].key;
        onSelect(next); document.getElementById(`work-rail-tab-${next}`)?.focus();
      }}><Icon className="size-4" />{t(`workRail.${key}`)}{key === 'assistant' && hasDraft && active !== key && <span className="size-1.5 rounded-full bg-primary" aria-label={t('workRail.hasDraft')} />}</Button>)}
    </div>
  </header>
  </>;
}
