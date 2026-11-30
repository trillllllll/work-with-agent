import { GroupedFilterMenu } from '@/components/ui/filter-menu.js';
import { useTranslation } from 'react-i18next';
import type { ProposalKind } from '@/lib/proposal-fields.js';

export type FilterChoice = { id: string; label: string; count: number };
export type FilterValue = { type: 'all' | ProposalKind; source: string };

function options(choices: FilterChoice[]) {
  return choices.map(({ id, label, count }) => ({ value: id, label: `${label} ${count}` }));
}

export function ProposalFilters({ types, sources, value, onChange }: { types: FilterChoice[]; sources: FilterChoice[]; value: FilterValue; onChange: (value: FilterValue) => void }) {
  const { t } = useTranslation('proposals');
  const groups = [];
  if (types.length) groups.push({
    title: t('filter.type'), value: value.type, clearValue: 'all', options: options(types),
    onChange: (type: string) => onChange({ ...value, type: type as FilterValue['type'] }),
  });
  groups.push({
    title: t('filter.source'), value: value.source, clearValue: 'all', options: options(sources),
    onChange: (source: string) => onChange({ ...value, source }),
  });
  return <GroupedFilterMenu groups={groups} onClear={() => onChange({ type: 'all', source: 'all' })} />;
}
