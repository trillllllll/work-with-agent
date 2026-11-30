/**
 * User-facing failure state of an assistant reply, shared by server and client.
 * It carries only the short error, the code and the model call diagnostic ID,
 * never the server-side request summary.
 *
 * - `error`: the reply failed; `diagnosticId` is present for model calls made
 *   after diagnostics shipped. Older records fall back to the run's stored error.
 * - `stopped`: the user stopped the reply. Not a model failure.
 * - `interrupted`: processing was interrupted (e.g. lease expiry).
 * - `unknown`: an old failed record with nothing more to say.
 */
export type AssistantFailure =
  | { kind: 'error'; code?: string; message?: string; diagnosticId?: string }
  | { kind: 'stopped' }
  | { kind: 'interrupted' }
  | { kind: 'unknown' };

/** Format of a model call diagnostic ID, e.g. `mc_0123456789abcdef`. */
export const MODEL_CALL_ID_PATTERN = /^mc_[0-9a-f]{16}$/;
