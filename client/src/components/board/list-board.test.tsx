import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@/lib/api.js';
import { ListBoard } from './ListBoard.js';

// Image compression is unrelated to this server-rendered unit test.
vi.mock('@/lib/task-image.js', () => ({ isRasterImage: () => false }));

const task = (id: string, status: Task['status'], title: string, extra: Partial<Task> = {}) => ({ id, status, title, priority: 'none', dueDate: null, parentId: null, topicId: 'topic', resultSummary: '', allowedTransitions: [], revision: 1, ...extra }) as unknown as Task;
const noop = async () => undefined;

function render(tasks: Task[], props: Partial<Parameters<typeof ListBoard>[0]> = {}) {
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
    <ListBoard tasks={tasks} today="2026-12-01" loading={false} filtered={false} statusFilter="all" selectedTaskId="" flashId="" onFlashed={() => {}} onClearFilters={() => {}} run={() => {}}
      topics={[]} tags={[{ id: 'tag', name: '设计' }]} readonly={false} busy={false} textDirty={false}
      onOpen={() => {}} onToggle={noop} onMove={noop} onDelete={() => {}} onSave={noop} onCreate={noop} {...props} />
  </QueryClientProvider>);
}

const sample = [
  task('a', 'todo', '整理首屏文案', { priority: 'high', dueDate: '2026-11-28', tagIds: ['tag'] }),
  task('a1', 'todo', '首屏文案：英文版', { parentId: 'a' }),
  task('b', 'doing', '定价页高保真稿'),
  task('d1', 'done', '已完成一'), task('d2', 'done', '已完成二'), task('d3', 'done', '已完成三'),
  task('d4', 'done', '已完成四'), task('d5', 'done', '已完成五'),
];

describe('list board', () => {
  it('draws the four status columns in workflow order with their counts', () => {
    const html = render(sample);
    const order = ['待办', '进行中', '已阻塞', '已完成'].map((label) => html.indexOf(`>${label}</h2>`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('aria-label="5 项"');
    expect(html).toContain('>暂无<');
  });

  it('gives each card a completion checkbox, a title that opens details and a menu button, without the status dropdown', () => {
    const html = render(sample);
    expect(html).toContain('aria-label="完成任务：整理首屏文案"');
    expect(html).toContain('aria-label="重开任务：已完成一"');
    expect(html).toContain('aria-label="任务操作：整理首屏文案"');
    expect(html).toMatch(/<button[^>]*>整理首屏文案<\/button>/);
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain('修改状态');
  });

  it('shows the parent task under a subtask, and priority, overdue date and tags in the meta line', () => {
    const html = render(sample);
    expect(html).toContain('title="父任务：整理首屏文案"');
    expect(html).toContain('11月28日 · 逾期');
    expect(html).toContain('>设计</span>');
    expect(html).toContain('title="优先级：高"');
  });

  it('folds Done after three cards', () => {
    const html = render(sample);
    expect(html).toContain('已完成三');
    expect(html).not.toContain('已完成四');
    expect(html).toContain('显示其余 2 项');
    expect(html).toContain('aria-expanded="false"');
  });

  it('keeps archived lists read-only', () => {
    const html = render(sample, { readonly: true });
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*aria-label="完成任务：整理首屏文案"|<input[^>]*aria-label="完成任务：整理首屏文案"[^>]*disabled=""/);
  });

  it('disables completion while a task write is pending', () => {
    expect(render(sample, { busy: true })).toMatch(/<input(?=[^>]*disabled="")(?=[^>]*aria-label="完成任务：整理首屏文案")[^>]*>/);
  });

  it('guides a new list to "New task" from the To do column', () => {
    const html = render([]);
    expect(html).toContain('还没有任务。用右上角的「新建任务」添加第一项');
  });

  it('offers to clear filters when nothing matches, and marks columns hidden by the status filter', () => {
    expect(render([], { filtered: true })).toContain('没有符合筛选条件的任务。');
    expect(render([], { filtered: true })).toContain('>清除筛选</button>');
    expect(render([sample[0]], { filtered: true, statusFilter: 'open' })).toContain('已被状态筛选隐藏');
  });

  it('shows four skeleton columns while loading', () => {
    const html = render(sample, { loading: true });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('role="status"');
    expect(html).not.toContain('整理首屏文案');
  });
});
