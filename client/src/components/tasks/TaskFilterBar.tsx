import { useRef, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Search } from 'lucide-react';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog.js';
import { DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from '@/components/ui/dropdown-menu.js';
import { FilterMenu, FilterMenuRadio, FilterMenuToggle, useFilterPanel } from '@/components/ui/filter-menu.js';
import type { Tag, Topic, View } from '@/lib/api.js';
import { t as translate } from '../../i18n/index.js';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';

export type TaskFilters = { q: string; status: string; topic: string; dueFrom: string; dueTo: string; tag: string };

type Props = {
  page: View;
  scoped: boolean;
  filters: TaskFilters;
  topics: Topic[];
  tags: Tag[];
  onChange: (patch: Partial<TaskFilters>) => void;
  onClear: () => void;
};

export function describeTaskFilters(page: View, scoped: boolean, filters: TaskFilters, topics: Topic[], tags: Tag[]) {
  const showStatus = page !== 'today';
  const showDates = page !== 'today';
  const showTag = page !== 'tags';
  const topicFiltered = !scoped && filters.topic !== 'all';
  const topicName = filters.topic === 'inbox' ? translate('tasks:shared.inbox') : topics.find((topic) => topic.id === filters.topic)?.name ?? translate('tasks:taskFilter.selectedList');
  const tagName = tags.find((tag) => tag.id === filters.tag)?.name ?? translate('tasks:taskFilter.selectedTag');
  const parts: string[] = [];
  if (page === 'search' && filters.q) parts.push(translate('tasks:taskFilter.searchSummary', { query: filters.q }));
  if (showStatus && filters.status === 'open') parts.push(translate('tasks:taskFilter.incomplete'));
  if (showStatus && filters.status === 'done') parts.push(translate('tasks:taskFilter.completed'));
  if (topicFiltered) parts.push(translate('tasks:taskFilter.listSummary', { name: topicName }));
  if (showTag && filters.tag) parts.push(translate('tasks:taskFilter.tagSummary', { name: tagName }));
  if (showDates && (filters.dueFrom || filters.dueTo)) parts.push(translate('tasks:taskFilter.dateSummary', { from: filters.dueFrom || translate('tasks:taskFilter.anyDate'), to: filters.dueTo || translate('tasks:taskFilter.anyDate') }));
  return { parts, summary: parts.join(' · ') };
}

/** Filters the "···" menu owns. The search keyword lives in its own field outside the menu, so it never lights the dot. */
export function describeMenuFilters(page: View, scoped: boolean, filters: TaskFilters, topics: Topic[], tags: Tag[]) {
  return describeTaskFilters(page, scoped, { ...filters, q: '' }, topics, tags);
}

function SearchField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useTranslation('tasks');
  return <div className="relative min-w-0 flex-1 basis-40">
    <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
    <Input className="h-10 rounded-xl pl-9" aria-label={t('taskFilter.searchAria')} placeholder={t('taskFilter.searchPlaceholder')} value={value} onChange={(event) => onChange(event.target.value)} />
  </div>;
}

type MenuProps = Pick<Props, 'page' | 'scoped' | 'filters' | 'topics' | 'tags' | 'onChange' | 'onClear'> & {
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** Optional view toggle shown first (Quadrant layouts). It is a display choice, so it neither marks the menu filtered nor resets on clear. */
  showCompleted?: { checked: boolean; onChange: (checked: boolean) => void };
  /** Optional sort group (Inbox, list pages). Sorting is not a filter: no dot, and Clear keeps it. */
  sort?: { value: string; onChange: (value: string) => void };
  view?: { layout: 'list' | 'board' | 'quadrant'; onChange: (layout: 'list' | 'board' | 'quadrant') => void };
  /** Optional page actions after "Clear filters" (List board: "Edit list"). */
  footer?: ReactNode;
};

/** Page "···" menu that holds the page's low-frequency filters (Today: list and tag; other task pages add status, dates, sort). */
export function TaskFilterMenu({ page, scoped, filters, topics, tags, onChange, onClear, showCompleted, sort, triggerRef, view, footer }: MenuProps) {
  const { t } = useTranslation('tasks');
  const { parts, summary } = describeMenuFilters(page, scoped, filters, topics, tags);
  // Same page rules as describeTaskFilters, so every filter the menu can set is also counted and cleared.
  const showStatus = page !== 'today';
  const showDates = page !== 'today';
  const dates = useFilterPanel(triggerRef);
  const startDateRef = useRef<HTMLInputElement>(null);
  const viewTriggerRef = useRef<HTMLDivElement>(null);
  return <>
    <FilterMenu triggerRef={dates.triggerRef} onCloseAutoFocus={dates.onMenuCloseFocus} label={t('taskFilter.more')} activeLabel={t('taskFilter.moreFiltered', { summary })} count={parts.length} onClear={onClear} clearLabel={t('taskFilter.clear')} footer={footer}>
      {view && <>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger ref={viewTriggerRef}>{t('listPageHeader.viewLayout')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="page-filter-options" onFocusOutside={event => {
            // When the flyout flips left, Radix can briefly focus the parent menu
            // as the pointer leaves the trigger. Keep the options mounted across that handoff.
            if (event.target === viewTriggerRef.current?.closest('[role="menu"]')) event.preventDefault();
          }}>
            <DropdownMenuRadioGroup value={view.layout} onValueChange={(value) => view.onChange(value as typeof view.layout)} aria-label={t('listPageHeader.viewLayout')}>
              <DropdownMenuRadioItem value="list" indicator="check">{t('listPageHeader.listLayout')}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="board" indicator="check">{t('listPageHeader.boardLayout')}</DropdownMenuRadioItem>
              {page === 'board' && <DropdownMenuRadioItem value="quadrant" indicator="check">{t('listPageHeader.quadrantLayout')}</DropdownMenuRadioItem>}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
      </>}
      {showCompleted && <FilterMenuToggle checked={showCompleted.checked} onChange={showCompleted.onChange}>{translate('plan:shared.showCompleted')}</FilterMenuToggle>}
      {sort && <FilterMenuRadio title={t('taskFilter.sort')} value={sort.value} onChange={sort.onChange} options={[{ value: 'manual', label: t('taskFilter.manual') }, { value: 'date', label: t('taskFilter.byDate') }, { value: 'priority', label: t('taskFilter.byPriority') }]} />}
      {showStatus && <FilterMenuRadio title={t('taskFilter.status')} value={filters.status} onChange={(status) => onChange({ status })} options={[{ value: 'all', label: t('taskFilter.anyStatus') }, { value: 'open', label: t('taskFilter.incomplete') }, { value: 'done', label: t('taskFilter.completed') }]} />}
      {!scoped && <FilterMenuRadio title={t('taskFilter.list')} value={filters.topic} onChange={(topic) => onChange({ topic })} options={[{ value: 'all', label: t('taskFilter.allLists') }, { value: 'inbox', label: t('shared.inbox') }, ...topics.map((topic) => ({ value: topic.id, label: topic.name }))]} />}
      {page !== 'tags' && <FilterMenuRadio title={t('taskFilter.tag')} value={filters.tag} onChange={(tag) => onChange({ tag })} options={[{ value: '', label: t('taskFilter.allTags') }, ...tags.map((tag) => ({ value: tag.id, label: tag.name }))]} />}
      {showDates && <>
        <DropdownMenuItem onSelect={dates.requestOpen}>{t('taskFilter.date')}</DropdownMenuItem>
        <DropdownMenuSeparator />
      </>}
    </FilterMenu>
    <Dialog open={dates.open} onOpenChange={dates.setOpen}>
      <DialogContent showCloseButton={false} onOpenAutoFocus={event => { event.preventDefault(); startDateRef.current?.focus(); }} onCloseAutoFocus={dates.onPanelCloseFocus} aria-describedby={undefined} className="max-w-sm">
        <PanelHeader nav={{ close: { label: t('library:shared.close'), onClick: () => dates.setOpen(false) } }}>
          <DialogTitle>{t('taskFilter.date')}</DialogTitle>
        </PanelHeader>
        <div className="grid gap-2">
          <label className="grid gap-1 text-sm">{t('taskFilter.dateFrom')}<Input ref={startDateRef} className="min-h-11 w-full min-w-0 text-sm" type="date" aria-label={t('taskFilter.dateFrom')} value={filters.dueFrom} onChange={(event) => onChange({ dueFrom: event.target.value })} /></label>
          <label className="grid gap-1 text-sm">{t('taskFilter.dateTo')}<Input className="min-h-11 w-full min-w-0 text-sm" type="date" aria-label={t('taskFilter.dateTo')} value={filters.dueTo} onChange={(event) => onChange({ dueTo: event.target.value })} /></label>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}

/** Search keyword stays outside the menu: it is the page's main input. */
export function TaskSearchField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <div className="my-3 flex"><SearchField value={value} onChange={onChange} /></div>;
}

/** Visible line under the title: what is filtered, with a one-tap clear. Shown on every task page except Today. */
export function TaskFilterSummary({ summary, onClear }: { summary: string; onClear: () => void }) {
  const { t } = useTranslation('tasks');
  if (!summary) return null;
  return <p className="task-filter-summary flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
    <span className="min-w-0 truncate" data-testid="task-filter-summary">{summary}</span>
    <Button type="button" variant="link" size="bare" className="shrink-0 text-xs underline underline-offset-2" onClick={onClear}>{t('taskFilter.clear')}</Button>
  </p>;
}
