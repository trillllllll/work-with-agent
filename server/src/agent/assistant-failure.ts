import { isModelCallId } from './model-diagnostics.js';
import type { AssistantFailure } from '../domain/assistant-failure.js';

export type { AssistantFailure };

type RunState = { state: string; pauseReason: string | null; errorCode: string | null; errorMessage: string | null };

const clip = (value: unknown, limit: number) => typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined;

/** Derived on read so the failure survives reloads; old records degrade to the run's error. */
export function assistantFailure(partsJson: string | null | undefined, run: RunState | undefined): AssistantFailure {
  let parts: Array<Record<string, unknown>> = [];
  try { const parsed = JSON.parse(partsJson || '[]'); if (Array.isArray(parsed)) parts = parsed; } catch { /* unreadable parts: fall back */ }
  const stored = parts.find(part => part && part.type === 'assistant_error');
  if (stored) {
    const code = clip(stored.code, 64);
    const message = clip(stored.message, 200);
    return { kind: 'error', ...(code ? { code } : {}), ...(message ? { message } : {}), ...(isModelCallId(stored.diagnosticId) ? { diagnosticId: stored.diagnosticId } : {}) };
  }
  if (run?.state === 'paused' && run.pauseReason === 'user_stopped') return { kind: 'stopped' };
  if (run?.state === 'paused') return { kind: 'interrupted' };
  if (run?.state === 'failed') {
    const code = clip(run.errorCode, 64);
    const message = clip(run.errorMessage, 200);
    return { kind: 'error', ...(code ? { code } : {}), ...(message ? { message } : {}) };
  }
  return { kind: 'unknown' };
}
