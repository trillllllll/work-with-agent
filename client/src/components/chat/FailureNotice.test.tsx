import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FailureNotice } from './FailureNotice.js';
import { applyMessageEvent, type ChatMessage } from '@/chat.js';

describe('failed reply notice', () => {
  it('shows the short error and a copyable diagnostic ID', () => {
    const html = renderToStaticMarkup(<FailureNotice failure={{ kind: 'error', code: 'MODEL_HTTP_ERROR', message: '模型服务错误：400', diagnosticId: 'mc_0123456789abcdef' }} />);
    expect(html).toContain('data-testid="assistant-failure"');
    expect(html).toContain('模型服务错误：400');
    expect(html).toContain('<code class="font-mono select-all" data-testid="assistant-failure-id">mc_0123456789abcdef</code>');
    expect(html).toContain('<button');
  });

  it('degrades readably for old records without an ID', () => {
    const withRunError = renderToStaticMarkup(<FailureNotice failure={{ kind: 'error', message: '模型服务错误：400' }} />);
    expect(withRunError).toContain('模型服务错误：400');
    expect(withRunError).not.toContain('assistant-failure-id');
    const unknown = renderToStaticMarkup(<FailureNotice />);
    expect(unknown).toContain('data-testid="assistant-failure"');
    expect(unknown).not.toContain('assistant-failure-id');
  });

  it('renders nothing for a user stop', () => {
    expect(renderToStaticMarkup(<FailureNotice failure={{ kind: 'stopped' }} />)).toBe('');
  });
});

describe('live error event', () => {
  const base: ChatMessage[] = [
    { id: 'done', role: 'assistant', content: '上一轮', status: 'completed' },
    { id: 'm2', role: 'assistant', content: '', status: 'streaming', citationSources: [{ kind: 'task', id: 't1', title: '来源' } as never] },
  ];
  it('attaches the diagnostic ID to the failing reply and keeps sources and earlier replies', () => {
    const next = applyMessageEvent(base, { type: 'error', code: 'MODEL_HTTP_ERROR', message: '模型服务错误：400', messageId: 'm2', diagnosticId: 'mc_0123456789abcdef' });
    expect(next[0]).toEqual(base[0]);
    expect(next[1]).toMatchObject({ status: 'failed', citationSources: base[1].citationSources, failure: { kind: 'error', code: 'MODEL_HTTP_ERROR', message: '模型服务错误：400', diagnosticId: 'mc_0123456789abcdef' } });
  });
  it('drops a malformed diagnostic ID', () => {
    const next = applyMessageEvent(base, { type: 'error', message: 'x', messageId: 'm2', diagnosticId: '<img src=x>' });
    expect(next[1].failure).toEqual({ kind: 'error', message: 'x' });
  });
  it('without a message ID, marks only the streaming reply', () => {
    const next = applyMessageEvent(base, { type: 'error', message: '连接失败' });
    expect(next[0].failure).toBeUndefined();
    expect(next[1]).toMatchObject({ status: 'failed', failure: { kind: 'error', message: '连接失败' } });
  });
});
