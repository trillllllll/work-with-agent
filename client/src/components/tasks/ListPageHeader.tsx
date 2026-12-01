import { Surface } from '@/components/ui/surface.js';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Grid2X2, Kanban, LayoutList, Library, Pencil, Plus } from 'lucide-react';
import type { Topic, View } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';
import { intlLocale } from '@/i18n/index.js';
import { cn } from '@/lib/utils.js';
import { TaskFilterSummary } from './TaskFilterBar.js';
import type { InboxFocus } from '@/lib/inbox-focus.js';

const plusDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

type Layout = 'list' | 'board' | 'quadrant';

type Props = {
  page: View;
  title: string;
  scoped: boolean;
  archived: boolean;
  today: string;
  detail?: Topic;
  briefNotes: string;
  filterSummary: string;
  layout: Layout;
  onLayout: (layout: Layout) => void;
  onOpenKnowledge: () => void;
  onEditTopic: () => void;
  onNewTask: () => void;
  /** The page "···" filter menu. Always the last control of the title row, as on Today. */
  filterBar?: ReactNode;
  /** Clears the menu filters from the visible summary line. */
  onClearFilters?: () => void;
  /** List page in Board layout on a phone: the layout switch lives inside "···" (passed in via filterBar). */
  compactBoard?: boolean;
  /** Inbox v2 focus counts from real tasks (lib/inbox-focus). Omitted while filters are active. */
  inbox?: InboxFocus;
};

export function ListPageHeader({ page, title, scoped, archived, today, detail, briefNotes, filterSummary, layout, onLayout, onOpenKnowledge, onEditTopic, onNewTask, filterBar, onClearFilters, compactBoard = false, inbox }: Props) {
  const { t } = useTranslation('tasks');
  // List page in Board layout (the approved board redesign). List and Quadrant layouts keep the header below unchanged.
  const listBoard = page === 'board' && layout === 'board' && Boolean(detail);
  const layoutButtons = <>
    <Button variant={layout === 'list' ? 'secondary' : 'ghost'} size="icon-sm" aria-label={t('listPageHeader.listLayout')} title={t('listPageHeader.listLayout')} aria-pressed={layout === 'list'} onClick={() => onLayout('list')}><LayoutList /></Button>
    <Button variant={layout === 'board' ? 'secondary' : 'ghost'} size="icon-sm" aria-label={t('listPageHeader.boardLayout')} title={t('listPageHeader.boardLayout')} aria-pressed={layout === 'board'} onClick={() => onLayout('board')}><Kanban /></Button>
    <Button variant={layout === 'quadrant' ? 'secondary' : 'ghost'} size="icon-sm" aria-label={t('listPageHeader.quadrantLayout')} title={t('listPageHeader.quadrantLayout')} aria-pressed={layout === 'quadrant'} onClick={() => onLayout('quadrant')}><Grid2X2 /></Button>
  </>;
  const summary = filterSummary && onClearFilters ? <TaskFilterSummary summary={filterSummary} onClear={onClearFilters} /> : filterSummary ? <p className="text-xs text-muted-foreground">{filterSummary}</p> : null;
  // v2 (page-visual-hierarchy-v2, variant "new"): the focus line names the task overdue the longest;
  // the top right keeps only New task and the "···" menu, which also carries the List/Board switch (see App).
  // Without an overdue task (or with filters on) the original title and hint stay.
  if (page === 'inbox') return (
    <header className="dovun-page-header dovun-inbox-header inbox-focus" data-testid="inbox-focus">
      <div className="inbox-title-row">
        <div className="min-w-0">
          {inbox?.overdue ? <>
            <p className="inbox-focus-kicker">{t('listPageHeader.inboxKicker', { title, count: inbox.total })}</p>
            <h1>{t('listPageHeader.inboxFocusTitle', { title: inbox.overdue.title })}</h1>
            <p className="inbox-description">{t('listPageHeader.inboxFocusSub', { days: inbox.overdue.days, count: inbox.overdue.days, today: inbox.today, later: inbox.later })}</p>
          </> : <>
            <h1>{title}</h1>
            <p className="inbox-description">{t('listPageHeader.inboxHint')}</p>
          </>}
          {summary}
        </div>
        <div className="inbox-focus-actions">
          {!archived && <Button onClick={onNewTask}><Plus />{t('listPageHeader.newTask')}</Button>}
          {filterBar}
        </div>
      </div>
    </header>
  );
  return (
    <header className={`dovun-page-header mb-5${page === 'today' ? ' dovun-today-header' : ''}${listBoard ? ' list-board-header' : ''}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          {page === 'today' && <p className="dovun-page-date">{new Intl.DateTimeFormat(intlLocale(), { month: 'long', day: 'numeric', weekday: 'long' }).format(new Date(`${today}T12:00:00`))}</p>}<h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          {page === 'board' && detail && Boolean(detail.goal || detail.goalDueDate) && <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"><span className="line-clamp-2 whitespace-pre-wrap">{detail.goal}</span>{detail.goalDueDate && <span className={cn('task-meta-pill shrink-0', detail.goalDueDate < today ? 'text-destructive' : detail.goalDueDate <= plusDays(today, 7) && 'text-warning')}>{t('listPageHeader.goalDue', { date: new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric' }).format(new Date(`${detail.goalDueDate}T12:00:00`)) })}{detail.goalDueDate < today ? ` · ${t('listPageHeader.goalOverdue')}` : ''}</span>}</p>}
          {page === 'board' && detail && <Button variant="plain" size="bare" type="button" className="topic-jump" onClick={onOpenKnowledge}><Library aria-hidden />{t('listPageHeader.workContext')}<ChevronRight aria-hidden /></Button>}
          {page === 'board' && briefNotes && <p className="line-clamp-2 text-sm whitespace-pre-wrap text-muted-foreground">{briefNotes}</p>}
          {summary}

          {archived && <p className="text-sm text-muted-foreground">{t('listPageHeader.archivedReadonly')}</p>}
        </div>
        {listBoard ? <div className="list-board-head-actions ml-auto flex items-center justify-end gap-1.5">
          {!archived && <Button aria-label={t('listPageHeader.newTask')} onClick={onNewTask}><Plus /><span>{t('listPageHeader.newShort')}<span className="list-board-label-long">{t('listPageHeader.newTaskSuffix')}</span></span></Button>}
          {!compactBoard && <Surface as="div" tone="input" className="flex gap-0.5 rounded-xl" role="group" aria-label={t('listPageHeader.viewLayout')}>{layoutButtons}</Surface>}
          {filterBar}
        </div> : <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {page === 'board' && detail && !archived && <Button variant="ghost" size="icon" aria-label={t('listPageHeader.editList', { name: detail.name })} onClick={onEditTopic}><Pencil /></Button>}
          {scoped && <Surface as="div" tone="input" className={cn('flex rounded-xl', page === 'board' ? 'gap-0.5' : 'glass-control p-1')}>{page === 'board' ? <><Button variant={layout === 'list' ? 'secondary' : 'ghost'} size="icon-sm" aria-label={t('listPageHeader.listLayout')} onClick={() => onLayout('list')}><LayoutList /></Button><Button variant={layout === 'board' ? 'secondary' : 'ghost'} size="icon-sm" aria-label={t('listPageHeader.boardLayout')} onClick={() => onLayout('board')}><Kanban /></Button><Button variant={layout === 'quadrant' ? 'secondary' : 'ghost'} size="icon-sm" aria-label={t('listPageHeader.quadrantLayout')} onClick={() => onLayout('quadrant')}><Grid2X2 /></Button></> : page !== 'quadrant' && <><Button variant={layout === 'list' ? 'secondary' : 'ghost'} size="sm" onClick={() => onLayout('list')}>{t('listPageHeader.listLayout')}</Button><Button variant={layout === 'board' ? 'secondary' : 'ghost'} size="sm" onClick={() => onLayout('board')}>{t('listPageHeader.boardLayout')}</Button></>}</Surface>}
          {(scoped || page === 'today') && !archived && page !== 'board' && page !== 'quadrant' && <Button onClick={onNewTask}><Plus />{t('listPageHeader.newTask')}</Button>}
          {(page !== 'board' || detail) && filterBar}
        </div>}
      </div>
    </header>
  );
}
