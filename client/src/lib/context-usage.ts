// Public context_stats payload. Estimates describe text composition; provider
// usage is separate because it cannot be attributed to individual blocks.
export type ContextUsageFieldTotal = {
  actualTokens: number | null;
  estimatedGapTokens: number;
  preferredTokens: number | null;
  measuredAttempts: number;
  estimatedAttempts: number;
};
export type ContextUsage = {
  schemaVersion: 1 | 2; runId: string; round: number; recordedAt: string; estimator: string;
  attemptId?: string;
  phase?: 'estimate' | 'final';
  estimatedInputTokens: number; contextWindow: number | null; historyOverBudget: boolean;
  /** 'preview' = pre-send estimate; 'rough' = immediate known-message estimate; absent on older run stats. */
  kind?: 'run' | 'preview' | 'rough';
  categories: Array<{ id: 'messages' | 'toolResults' | 'tools' | 'system' | 'skills' | 'manual' | 'work' | 'summary'; tokens: number }>;
  tools: Array<{ name: string; tokens: number }>; loadedGroups: string[];
  toolResults?: Array<{ sourceId: string | null; toolCallId: string | null; tokens: number; inclusion: 'first' | 'repeat' | 'unknown' }>;
  baseline: { estimatedInputTokens: number; toolTokens: number; note: string };
  actual: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningOutputTokens?: number } | null;
  summaryCalls: Array<{ estimatedInputTokens: number; estimatedOutputTokens: number; actual: unknown; durationMs: number; fallback: boolean }>;
  totals: {
    requests: number; usageReceipts?: number; estimatedInputTokens: number; estimatedOutputTokens: number;
    actualInputTokens: number | null; actualOutputTokens: number | null; cachedInputTokens: number | null;
    reasoningOutputTokens?: number | null; cachedInputReports?: number; reasoningOutputReports?: number;
    usageComplete: boolean; durationMs: number;
    input?: ContextUsageFieldTotal; output?: ContextUsageFieldTotal;
    toolActions?: number; toolResultTokens?: number; firstToolResultTokens?: number; repeatToolResultTokens?: number; unknownToolResultTokens?: number;
  };
};
function textTokens(text: string) {
  let ascii = 0; let other = 0;
  for (const character of text) { if (character.charCodeAt(0) <= 127) ascii++; else other += character.length; }
  return Math.ceil(ascii / 4 + other);
}
export function estimateSubmittedContext(message: string, messages: Array<{ role: string; content: string }>, contextWindow: number | null | undefined, recordedAt = new Date().toISOString()): ContextUsage {
  const estimatedInputTokens = [...messages.filter(item => item.role === 'user' || item.role === 'assistant'), { role: 'user', content: message }]
    .reduce((sum, item) => sum + textTokens(item.content) + 4, 0);
  return {
    schemaVersion: 2, runId: '', round: 0, recordedAt, estimator: 'client-loaded-messages-v1', kind: 'rough',
    estimatedInputTokens, contextWindow: typeof contextWindow === 'number' && contextWindow > 0 ? contextWindow : null, historyOverBudget: false,
    categories: ['messages', 'toolResults', 'tools', 'system', 'skills', 'manual', 'work', 'summary'].map(id => ({ id: id as ContextUsage['categories'][number]['id'], tokens: id === 'messages' ? estimatedInputTokens : 0 })),
    tools: [], loadedGroups: [], baseline: { estimatedInputTokens, toolTokens: 0, note: 'Loaded conversation messages and submitted input only.' }, actual: null, summaryCalls: [],
    totals: { requests: 0, estimatedInputTokens: 0, estimatedOutputTokens: 0, actualInputTokens: null, actualOutputTokens: null, cachedInputTokens: null, usageComplete: false, durationMs: 0 },
  };
}
export function canApplyContextStats(stats: Pick<ContextUsage, 'runId'>, owner: { requestKey: string; runId: string } | null, requestKey?: string) {
  return !owner || owner.requestKey === requestKey || stats.runId === owner.runId;
}
/**
 * Window of the model this send will actually use, or null when it cannot be known client-side.
 * The server resolves every send through settings.credentials(identityId): the work identity uses the
 * public global config, but a non-work identity can be overridden to another model, which never
 * inherits the global window. Only an explicit subscription profile (the user's current-model choice)
 * or a server-recorded window for the exact identity+subscription scope (draft preview stats) may
 * back an estimate; anything else must show tokens only instead of inventing a denominator.
 */
export function sendContextWindow(input: {
  /** Kimi Code subscription profile chosen for this send; empty/null when the identity uses its configured model. */
  subscriptionProfileId?: string | null;
  /** Identity of this send; only the work identity is guaranteed to use the public global model config. */
  identityId?: string | null;
  /** Public settings (global model config and saved profiles). */
  settings?: { contextWindow?: number | null; activeProfileId?: string; profiles?: Array<{ id: string; contextWindow: number | null }> } | null;
  /** Server-recorded window for the exact identity+subscription scope of this send, when one is cached. */
  cachedWindow?: number | null;
}): number | null {
  if (input.subscriptionProfileId) {
    const profile = input.settings?.profiles?.find(item => item.id === input.subscriptionProfileId);
    return profile?.contextWindow ?? null;
  }
  if (!input.identityId || input.identityId === 'work') {
    const active = input.settings?.profiles?.find(item => item.id === input.settings?.activeProfileId);
    return input.settings?.contextWindow ?? active?.contextWindow ?? null;
  }
  return typeof input.cachedWindow === 'number' && input.cachedWindow > 0 ? input.cachedWindow : null;
}
export function compactTokens(value: number) { return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value); }
export function tokenPercent(value: number, total: number) { return total > 0 ? (value / total * 100).toFixed(1) : '0.0'; }
/** Share of the model window, or null when the window is unknown. */
export function windowPercent(stats: Pick<ContextUsage, 'estimatedInputTokens' | 'contextWindow'>) {
  return typeof stats.contextWindow === 'number' && stats.contextWindow > 0 ? stats.estimatedInputTokens / stats.contextWindow * 100 : null;
}
export function usageLevel(percent: number | null): 'normal' | 'high' | 'full' {
  if (percent === null) return 'normal';
  return percent >= 100 ? 'full' : percent >= 80 ? 'high' : 'normal';
}
export function shownContextUsage(stats: ContextUsage | null, preview?: ContextUsage | null, busy = false) {
  return busy ? stats ?? preview ?? null : preview ?? stats;
}
