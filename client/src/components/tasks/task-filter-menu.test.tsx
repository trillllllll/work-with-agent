import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { describeMenuFilters, TaskFilterMenu, type TaskFilters } from './TaskFilterBar.js';
import { ProposalFilters } from '../workspace/proposals/ProposalFilters.js';
import type { View } from '@/lib/api.js';

const keywordOnly: TaskFilters = { q: 'alpha', topic: 'all', status: 'all', dueFrom: '', dueTo: '', tag: '' };
const combined: TaskFilters = { ...keywordOnly, topic: 'inbox', status: 'open', tag: 'sample', dueFrom: '2030-05-01' };
const tags = [{ id: 'sample', name: '示例' }];

describe('task filter menu scope', () => {
  it.each<[View, boolean, number]>([
    ['quadrant', false, 4], ['search', false, 4], ['board', true, 3],
    ['inbox', true, 3], ['today', false, 2], ['tags', false, 3],
  ])('%s counts only filters available on the page', (page, scoped, count) => {
    const { parts, summary } = describeMenuFilters(page, scoped, combined, [], tags);
    expect(parts).toHaveLength(count);
    expect(summary).not.toContain('alpha');
    expect(parts.some(part => part.includes('示例'))).toBe(page !== 'tags');
    expect(parts.some(part => part.includes('2030-05-01'))).toBe(page !== 'today');
    expect(parts.some(part => part.includes('收集箱'))).toBe(!scoped);
  });

  it('leaves the trigger unmarked for a keyword, custom sort and display preferences', () => {
    const markup = renderToStaticMarkup(<TaskFilterMenu page="search" scoped={false} filters={keywordOnly}
      topics={[]} tags={tags} onClear={() => {}} onChange={() => {}}
      sort={{ value: 'date', onChange: () => {} }} showCompleted={{ checked: true, onChange: () => {} }} />);
    expect(markup).toContain('aria-label="更多"');
    expect(markup).not.toContain('data-filtered');
    expect(markup).not.toContain('alpha');
  });

  it('renders the applied proposal choice and its supplied count without inspecting proposal rows', () => {
    const html = renderToStaticMarkup(<ProposalFilters types={[]} sources={[
      { id: 'all', label: '全部', count: 87 }, { id: 'source-id', label: '示例来源', count: 42 },
    ]} value={{ type: 'all', source: 'source-id' }} onChange={() => {}} />);
    expect(html).toContain('data-filtered="true"');
    expect(html).toContain('aria-label="更多（已筛选：示例来源 42）"');
    expect(html).toContain('>示例来源 42</span>');
  });
});
