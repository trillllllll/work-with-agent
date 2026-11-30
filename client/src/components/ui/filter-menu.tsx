import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useId, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { Ellipsis } from 'lucide-react';
import { Button } from './button.js';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuGroup, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from './dropdown-menu.js';
import { cn } from '@/lib/utils.js';

type FilterMenuProps = {
  /** Accessible name when nothing is filtered, e.g. "More". */
  label: string;
  /** Accessible name while filtered, e.g. "More (filtered: …)". */
  activeLabel?: string;
  /** Number of applied filters, excluding sort and display preferences. */
  count: number;
  /** Resets filters only. Sort and display preferences are left alone by the caller. */
  onClear?: () => void;
  clearLabel?: string;
  /** Menu groups. Use FilterMenuRadio / FilterMenuChecks or plain DropdownMenu items. */
  children: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** Page-specific trigger sizing. */
  triggerClassName?: string;
  /** Lets a page send focus back here after a sheet or popover it opened from the menu closes. */
  triggerRef?: Ref<HTMLButtonElement>;
  /** Optional page actions after the clear item (e.g. "Edit list"). Absent on most pages. */
  footer?: ReactNode;
};

/**
 * The page "···" filter entry shared by every list page (Today is the reference).
 * The trigger sits at the trailing end of the page header; active filters show a dot and a
 * summarised accessible name; the last item clears filters. Radix returns focus to the trigger on close.
 */
export function FilterMenu({ label, activeLabel, count, onClear, clearLabel, children, open, onOpenChange, onCloseAutoFocus, triggerClassName, triggerRef, footer }: FilterMenuProps) {
  const { t } = useTranslation('tasks');
  const active = count > 0;
  const name = active && activeLabel ? activeLabel : label;
  return <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
    <DropdownMenuTrigger asChild>
      <Button ref={triggerRef} type="button" variant="ghost" size="icon" aria-label={name} title={name} data-filtered={active || undefined} className={cn('task-filter-more', triggerClassName)}>
        <Ellipsis />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" onCloseAutoFocus={onCloseAutoFocus} className="page-filter-options max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto">
      {active && <DropdownMenuLabel>{t('taskFilter.filterWithCount', { count })}</DropdownMenuLabel>}
      {children}
      {onClear && clearLabel && <DropdownMenuItem disabled={!active} onSelect={onClear}>{clearLabel}</DropdownMenuItem>}
      {footer}
    </DropdownMenuContent>
  </DropdownMenu>;
}

type Option = { value: string; label: string };

/** One single-choice group followed by a separator. */
export function FilterMenuRadio({ title, value, options, onChange }: { title: string; value: string; options: Option[]; onChange: (value: string) => void }) {
  const id = useId();
  return <>
    <DropdownMenuLabel id={id}>{title}</DropdownMenuLabel>
    <DropdownMenuRadioGroup aria-labelledby={id} value={value} onValueChange={onChange}>
      {options.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>)}
    </DropdownMenuRadioGroup>
    <DropdownMenuSeparator />
  </>;
}

/** One multi-choice group followed by a separator. The menu stays open while toggling. */
export function FilterMenuChecks({ title, selected, options, onToggle }: { title: string; selected: readonly string[]; options: Option[]; onToggle: (value: string) => void }) {
  return <>
    <DropdownMenuLabel>{title}</DropdownMenuLabel>
    <DropdownMenuGroup aria-label={title}>{options.map((option) => <DropdownMenuCheckboxItem key={option.value} checked={selected.includes(option.value)} onSelect={(event) => event.preventDefault()} onCheckedChange={() => onToggle(option.value)}>{option.label}</DropdownMenuCheckboxItem>)}</DropdownMenuGroup>
    <DropdownMenuSeparator />
  </>;
}

/** A display preference (e.g. "Show completed"). Not a filter: it never lights the dot and Clear leaves it. */
export function FilterMenuToggle({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return <>
    <DropdownMenuCheckboxItem checked={checked} onCheckedChange={(value) => onChange(value === true)}>{children}</DropdownMenuCheckboxItem>
    <DropdownMenuSeparator />
  </>;
}

type FilterGroup = {
  title: string;
  value: string;
  clearValue: string;
  options: Option[];
  onChange: (value: string) => void;
};

/** The same choices drive the menu, its accessible name and the visible selection summary. */
export function GroupedFilterMenu({ groups, onClear, children, label, target }: {
  target?: HTMLElement | null;
  groups: FilterGroup[];
  onClear: () => void;
  children?: ReactNode;
  label?: string;
}) {
  const { t } = useTranslation('tasks');
  const selected = groups.filter(group => group.value !== group.clearValue);
  const summary = selected.map(group => group.options.find(option => option.value === group.value)?.label ?? group.value)
    .join(' · ');
  const menu = <div className="ml-auto flex min-w-0 max-w-full items-center justify-end gap-2">
    {summary && <span className="min-w-0 max-w-[min(36vw,18rem)] truncate text-xs text-muted-foreground" title={summary}>{summary}</span>}
    <FilterMenu label={label ?? t('taskFilter.more')} activeLabel={t('taskFilter.moreFiltered', { summary })}
      count={selected.length} onClear={groups.length ? onClear : undefined} clearLabel={t('taskFilter.clear')}>
      {groups.map(group => <FilterMenuRadio key={group.title} {...group} />)}
      {children}
    </FilterMenu>
  </div>;
  return target ? createPortal(menu, target) : menu;
}

/** Transfer focus after Radix releases the menu, then restore it when the child panel closes. */
export function useFilterPanel(externalTrigger?: RefObject<HTMLButtonElement | null>) {
  const localTrigger = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTrigger ?? localTrigger;
  const requested = useRef(false);
  const [open, setOpen] = useState(false);
  return {
    open, setOpen, triggerRef,
    requestOpen: () => { requested.current = true; },
    onMenuCloseFocus: (event: Event) => {
      if (!requested.current) return;
      requested.current = false;
      event.preventDefault();
      setOpen(true);
    },
    onPanelCloseFocus: (event: Event) => {
      event.preventDefault();
      triggerRef.current?.focus();
    },
  };
}
