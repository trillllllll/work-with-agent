import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '@/i18n/index.js';
import type { ContextUsage } from '@/lib/context-usage.js';
import { ContextUsageDetails } from './ContextUsageDetails.js';

const usage = (kind: 'run' | 'rough', estimatedInputTokens: number, contextWindow: number | null): ContextUsage => ({
  schemaVersion: 2, runId: 'run-fixture', round: 0, recordedAt: '2026-12-03T00:00:00.000Z', estimator: 'fixture', kind,
  estimatedInputTokens, contextWindow, historyOverBudget: false,
  categories: [{ id: 'messages', tokens: estimatedInputTokens }], tools: [], loadedGroups: [],
  baseline: { estimatedInputTokens, toolTokens: 0, note: 'fixture' }, actual: null, summaryCalls: [],
  totals: { requests: 1, estimatedInputTokens, estimatedOutputTokens: 0, actualInputTokens: null, actualOutputTokens: null, cachedInputTokens: null, usageComplete: false, durationMs: 0 },
});

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });

describe('context usage popover warnings', () => {
  it('keeps free space and limit warnings for recorded run stats', () => {
    const html = renderToStaticMarkup(<ContextUsageDetails stats={usage('run', 850, 1000)} preview={null} busy={false} />);
    expect(html).toContain('最近请求');
    expect(html).toContain('data-testid="context-usage-free"');
    expect(html).toContain('剩余空间');
    expect(html).toContain('已超过上限的 80%');
    const full = renderToStaticMarkup(<ContextUsageDetails stats={usage('run', 1100, 1000)} preview={null} busy={false} />);
    expect(full).toContain('请求可能被供应商拒绝');
  });

  it('shows only the labelled rough estimate without free space or limit warnings', () => {
    // A rough estimate omits system instructions, tools and attachments, so its share of
    // the window understates the real request; free space and limit warnings would overstate headroom.
    const html = renderToStaticMarkup(<ContextUsageDetails stats={null} preview={usage('rough', 850, 1000)} busy />);
    expect(html).toContain('本次发送粗估');
    expect(html).toContain('占上限 85.0%');
    expect(html).not.toContain('data-testid="context-usage-free"');
    expect(html).not.toContain('剩余空间');
    expect(html).not.toContain('已超过上限的 80%');
    const overflowing = renderToStaticMarkup(<ContextUsageDetails stats={null} preview={usage('rough', 1100, 1000)} busy />);
    expect(overflowing).not.toContain('请求可能被供应商拒绝');
  });
});
