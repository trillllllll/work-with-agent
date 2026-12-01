import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import type { Task } from '@/lib/api.js';
import { inboxSection, inboxSectionOrder, overdueDays, type InboxSection } from '@/lib/inbox-focus.js';
import { Badge } from '@/components/ui/badge.js';
import type { TaskSections } from './TaskList.js';

/**
 * The v2 inbox groups (page-visual-hierarchy-v2 InboxNew): "needs attention first" on a card,
 * "today" on a sheet, "sort later" in an open disclosure. Display only; see TaskSections.
 */
export function useInboxSections(today: string): TaskSections {
  const { t } = useTranslation('tasks');
  const title = (id: InboxSection) => t(`inboxSections.${id}`);
  const render = (id: string, count: number, rows: ReactNode) => {
    const section = id as InboxSection;
    const label = <>{title(section)}<span className="inbox-group-count">{count}</span></>;
    if (section === 'later') return <Disclosure open className="inbox-group-later">
      <DisclosureTrigger className="inbox-later-trigger"><ChevronRight className="size-3.5" aria-hidden />{label}</DisclosureTrigger>
      <Surface tone="sheet" className="inbox-group-rows workspace-rows">{rows}</Surface>
    </Disclosure>;
    return <section aria-label={title(section)}>
      <h2 className="inbox-group-title">{label}</h2>
      {section === 'need'
        ? <Surface tone="card" className="inbox-group-need">{rows}</Surface>
        : <Surface tone="sheet" className="inbox-group-rows workspace-rows">{rows}</Surface>}
    </section>;
  };
  // The reference's overdue marker (Badge outline text-destructive "逾期 1 天"), from the real overdue days.
  const badge = (task: Task) => {
    const days = overdueDays(task, today);
    return days ? <Badge variant="outline" className="inbox-overdue-badge shrink-0 text-destructive">{t('inboxSections.overdueDays', { count: days })}</Badge> : null;
  };
  return { order: inboxSectionOrder, of: (task: Task) => inboxSection(task, today), render, badge };
}
