import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageList } from '../chat/MessageList.js';
import { MarkdownView } from './MarkdownView.js';

const table = '| 工作类型 | 例子 | 接管度 | 你来决定 |\n| --- | --- | --- | --- |\n| **调查** | [工单](https://example.com/ticket) | `高` | 验收 |';
describe('responsive chat tables', () => {
  it.each(['streaming', 'completed'] as const)('keeps a single semantic table in %s assistant messages and text blocks', (status) => {
    const markdown = table + '\n| 汇总 | [1](#source-1) | 中 | 复核 |';
    for (const structured of [false, true]) {
      const html = renderToStaticMarkup(<MessageList
        messages={[{
          role: 'assistant', status, content: structured ? '' : markdown,
          sources: [{ kind: 'task', id: 'table-source', title: '表格来源' }],
          blocks: structured ? [{ id: 'block', index: 0, type: 'text', status: status === 'streaming' ? 'pending' : 'ready', markdown }] : undefined,
        }]}
        approvals={[]} approvalPending={false} executingApprovalId="" unknownApprovalIds={[]} unresolvedApprovalIds={[]}
        phase="" onApprove={() => {}} onReject={() => {}} onChanged={() => {}}
      />);
      expect(html.includes('streaming-caret')).toBe(status === 'streaming');
      expect(html).not.toContain('markdown-table-rows');
      expect(html).toContain('markdown-table-scroll');
      expect(html.match(/<table\b/g)).toHaveLength(1);
      const grid = html.match(/<table\b[^>]*>([\s\S]+?)<\/table>/)![1];
      expect(grid.match(/<th\b/g)).toHaveLength(4);
      expect(grid.match(/<td\b/g)).toHaveLength(8);
      expect(grid).toMatch(/<tbody>\s*<tr>\s*<td[^>]*><strong[^>]*>调查<\/strong>/);
      expect(grid).toContain('href="https://example.com/ticket"');
      expect(grid).toContain('>高</code>');
      expect(grid).toMatch(/<td[^>]*><button[^>]*assistant-inline-citation[^>]*>1<\/button><\/td>/);
    }
  });
  it('keeps rich headings, links and code in the stacked representation outside the built-in assistant', () => {
    const html = renderToStaticMarkup(<MarkdownView content={table} responsiveTables />);
    expect(html).toContain('data-stackable="true"');
    const stacked = html.slice(html.indexOf('class="markdown-table-rows"'));
    expect(stacked).toMatch(/<h4><strong[^>]*>调查<\/strong><\/h4>/);
    expect(stacked).toContain('href="https://example.com/ticket"');
    expect(stacked).toContain('<dt>例子</dt>');
    expect(stacked).toContain('>高</code>');
    expect(stacked).toContain('<dt>你来决定</dt><dd>验收</dd>');
  });
  it('leaves other Markdown surfaces and incomplete or two-column headers as tables', () => {
    expect(renderToStaticMarkup(<MarkdownView content={table} />)).not.toContain('markdown-table-rows');
    for (const content of ['| 名称 | 值 |\n| --- | --- |\n| 日期 | 今天 |', '| | 例子 | 接管度 |\n| --- | --- | --- |\n| 调查 | 工单 | 高 |']) {
      const html = renderToStaticMarkup(<MarkdownView content={content} responsiveTables />);
      expect(html).toContain('<table');
      expect(html).not.toContain('markdown-table-rows');
    }
  });
});
