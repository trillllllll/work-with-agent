import { describe, expect, it } from 'vitest';
import { canApplyContextStats, compactTokens, estimateSubmittedContext, sendContextWindow, shownContextUsage, usageLevel, windowPercent, type ContextUsage } from './context-usage.js';

const stats = (estimatedInputTokens: number, contextWindow: number | null, kind: 'run' | 'preview' = 'run') => ({ estimatedInputTokens, contextWindow, kind }) as ContextUsage;

describe('context ring calculations', () => {
  it('never invents a percentage without a positive model window', () => {
    expect(windowPercent(stats(1200, null))).toBeNull();
    expect(windowPercent(stats(1200, 0))).toBeNull();
    expect(compactTokens(1200)).toBe('1.2k');
  });

  it('keeps real zero, middle, full, and overflow values truthful', () => {
    expect(windowPercent(stats(0, 100))).toBe(0);
    expect(windowPercent(stats(50, 100))).toBe(50);
    expect(windowPercent(stats(100, 100))).toBe(100);
    expect(windowPercent(stats(120, 100))).toBe(120);
    expect(usageLevel(0)).toBe('normal');
    expect(usageLevel(80)).toBe('high');
    expect(usageLevel(120)).toBe('full');
  });

  it('shows the live attempt while busy, the next preview while idle, and retains the latest stats', () => {
    const run = stats(20, 100);
    const preview = stats(30, 100, 'preview');
    expect(shownContextUsage(run, preview, true)).toBe(run);
    expect(shownContextUsage(run, preview, false)).toBe(preview);
    expect(shownContextUsage(run, null, true)).toBe(run);
    expect(shownContextUsage(null, preview, true)).toBe(preview);
  });

  it('immediately estimates only the submitted input and loaded conversation messages', () => {
    const rough = estimateSubmittedContext('efgh', [
      { role: 'user', content: 'abcd' },
      { role: 'assistant', content: '你好' },
      { role: 'system', content: 'not-counted'.repeat(100) },
      { role: 'tool', content: 'not-counted'.repeat(100) },
    ], null, '2026-12-03T00:00:00.000Z');

    expect(rough.kind).toBe('rough');
    expect(rough.estimatedInputTokens).toBe(16);
    expect(rough.categories.find(category => category.id === 'messages')?.tokens).toBe(16);
    expect(rough.categories.filter(category => category.id !== 'messages').every(category => category.tokens === 0)).toBe(true);
    expect(rough.contextWindow).toBeNull();
    expect(windowPercent(rough)).toBeNull();
    expect(rough.recordedAt).toBe('2026-12-03T00:00:00.000Z');
  });

  it('uses only the supplied current-model window for an immediate estimate', () => {
    const rough = estimateSubmittedContext('abcd', [], 100, '2026-12-03T00:00:00.000Z');
    expect(rough.estimatedInputTokens).toBe(5);
    expect(rough.contextWindow).toBe(100);
    expect(windowPercent(rough)).toBe(5);
  });

  it('rejects late stats from another run while a submission is pending', () => {
    const owner = { requestKey: 'current-request', runId: '' };
    expect(canApplyContextStats({ runId: 'current-run' }, owner, 'current-request')).toBe(true);
    expect(canApplyContextStats({ runId: 'old-run' }, owner)).toBe(false);
    owner.runId = 'current-run';
    expect(canApplyContextStats({ runId: 'current-run' }, owner)).toBe(true);
    expect(canApplyContextStats({ runId: 'old-run' }, owner)).toBe(false);
    expect(canApplyContextStats({ runId: 'old-run' }, null)).toBe(true);
  });
});

describe('send-time window resolution', () => {
  // The public global config plus one Kimi Code subscription profile with its own window.
  const globalSettings = { contextWindow: 128000, activeProfileId: 'p-global', profiles: [
    { id: 'p-global', contextWindow: 128000 },
    { id: 'p-kimi', contextWindow: 64000 },
  ] };

  it('uses the selected subscription profile window for an explicit current model', () => {
    expect(sendContextWindow({ subscriptionProfileId: 'p-kimi', identityId: 'work', settings: globalSettings })).toBe(64000);
    expect(sendContextWindow({ subscriptionProfileId: 'p-kimi', identityId: 'study', settings: globalSettings })).toBe(64000);
  });

  it('does not let a subscription send fall back to another model\'s window', () => {
    const settings = { ...globalSettings, profiles: [...globalSettings.profiles, { id: 'p-kimi-unknown', contextWindow: null }] };
    expect(sendContextWindow({ subscriptionProfileId: 'p-kimi-unknown', identityId: 'work', settings })).toBeNull();
  });

  it('uses the public global window for the work identity', () => {
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: 'work', settings: globalSettings })).toBe(128000);
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: undefined, settings: globalSettings })).toBe(128000);
  });

  it('never lets a non-work identity inherit the global model window', () => {
    // The server can override a non-work identity's model; another model never inherits the global window.
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: 'study', settings: globalSettings })).toBeNull();
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: 'study', settings: null })).toBeNull();
  });

  it('trusts only a server-recorded window for the same identity and subscription scope', () => {
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: 'study', settings: globalSettings, cachedWindow: 200000 })).toBe(200000);
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: 'study', settings: globalSettings, cachedWindow: null })).toBeNull();
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: 'study', settings: globalSettings, cachedWindow: 0 })).toBeNull();
  });

  it('keeps the active profile window as the work fallback when the global value is absent', () => {
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: 'work', settings: { activeProfileId: 'p-global', profiles: [{ id: 'p-global', contextWindow: 96000 }] } })).toBe(96000);
    expect(sendContextWindow({ subscriptionProfileId: '', identityId: 'work', settings: null })).toBeNull();
  });
});
