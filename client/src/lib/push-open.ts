import { api } from './api.js';

/** Session hand-off used by the task detail when it mounts after a push tap. */
export const ORCHESTRATION_OPEN_PENDING = 'dovun-open-orchestration';
/** Session hand-off for a worker message that arrives before the app can navigate. */
export const PUSH_OPEN_PENDING = 'dovun-push-open-pending';
/** Service-worker message and in-app event with `{ url }`. */
export const PUSH_OPEN_MESSAGE = 'dovun-push-open';
/** Task detail event with `{ taskId, orchestrationId }` that focuses one round. */
export const ORCHESTRATION_OPEN_EVENT = 'dovun-open-orchestration';

export type PushOpenTarget = { orchestrationId: string; url: string };
export type PushOpenDeps = {
  resolveTaskId: (orchestrationId: string) => Promise<string>;
  storePending: (value: string) => void;
  clearLocation: () => void;
  dispatch: (name: string, detail: unknown) => void;
};

const orchestrationId = /^[A-Za-z0-9_-]{1,128}$/;

function originOf() {
  return typeof window === 'undefined' ? null : window.location.origin;
}

function hashParams(hash: string) {
  const value = hash.startsWith('#') ? hash.slice(1) : hash;
  const index = value.indexOf('?');
  return new URLSearchParams(index >= 0 ? value.slice(index + 1) : '');
}

function stripHashParam(hash: string, key: string) {
  const value = hash.startsWith('#') ? hash.slice(1) : hash;
  const index = value.indexOf('?');
  if (index < 0) return hash;
  const params = new URLSearchParams(value.slice(index + 1));
  params.delete(key);
  const query = params.toString();
  return `#${value.slice(0, index)}${query ? `?${query}` : ''}`;
}

/**
 * Accept only an application path on this origin. The orchestration id lives in the
 * normal query or in the hash query (`/#/runs?orchestration=...`), never in a title,
 * path or any other free-text field.
 */
export function parsePushOpenTarget(raw: unknown, origin = originOf()): PushOpenTarget | null {
  if (typeof raw !== 'string' || !raw || !origin) return null;
  let url: URL;
  try { url = new URL(raw, origin); } catch { return null; }
  if (url.origin !== origin) return null;
  if (!url.pathname.startsWith('/')) return null;
  const id = url.searchParams.get('orchestration') ?? hashParams(url.hash).get('orchestration');
  if (!id || !orchestrationId.test(id)) return null;
  return { orchestrationId: id, url: `${url.pathname}${url.search}${url.hash}` };
}

/** Remove `orchestration` from a URL's search and hash query, keeping the rest intact. */
export function stripPushOpenParam(raw: string, origin = originOf()): string | null {
  if (!origin) return null;
  let url: URL;
  try { url = new URL(raw, origin); } catch { return null; }
  if (url.origin !== origin) return null;
  const search = new URLSearchParams(url.search);
  search.delete('orchestration');
  const query = search.toString();
  return `${url.pathname}${query ? `?${query}` : ''}${stripHashParam(url.hash, 'orchestration')}`;
}

/** Cold start: the notification URL itself still carries the round. Existing window: sessionStorage. */
export function consumePendingPushOpen(origin = originOf()): string | null {
  let pending: string | null = null;
  try {
    pending = sessionStorage.getItem(PUSH_OPEN_PENDING);
    if (pending) sessionStorage.removeItem(PUSH_OPEN_PENDING);
  } catch { /* storage unavailable */ }
  if (pending && parsePushOpenTarget(pending, origin)) return pending;
  const current = typeof window === 'undefined' ? '' : `${window.location.pathname}${window.location.search}${window.location.hash}`;
  return parsePushOpenTarget(current, origin) ? current : null;
}

/** Keep the round out of the address bar so a reload does not reopen the same notification. */
export function clearPushOpenLocation(origin = originOf()) {
  if (!origin || typeof window === 'undefined' || !window.history?.replaceState) return;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const clean = stripPushOpenParam(current, origin);
  if (clean && clean !== current) window.history.replaceState(null, '', clean);
}

/**
 * Store the round for the task detail, then ask the app to open the task and focus
 * that round. The server URL only identifies a round; the app still authenticates
 * normally, so a tap can never cross workspaces or reach another origin.
 */
export async function openOrchestrationFromPush(raw: unknown, deps: Partial<PushOpenDeps> = {}, origin = originOf()): Promise<boolean> {
  const target = parsePushOpenTarget(raw, origin);
  if (!target) return false;
  const resolveTaskId = deps.resolveTaskId ?? (async (id: string) => (await api<{ taskId: string }>(`/api/orchestrations/${encodeURIComponent(id)}`)).taskId);
  let taskId = '';
  try { taskId = await resolveTaskId(target.orchestrationId); } catch { return false; }
  if (typeof taskId !== 'string' || !taskId) return false;
  const storePending = deps.storePending ?? ((value: string) => { try { sessionStorage.setItem(ORCHESTRATION_OPEN_PENDING, value); } catch { /* storage unavailable */ } });
  storePending(JSON.stringify({ taskId, orchestrationId: target.orchestrationId }));
  if (deps.clearLocation) deps.clearLocation(); else clearPushOpenLocation(origin);
  const dispatch = deps.dispatch ?? ((name: string, detail: unknown) => window.dispatchEvent(new CustomEvent(name, { detail })));
  dispatch(ORCHESTRATION_OPEN_EVENT, { taskId, orchestrationId: target.orchestrationId });
  dispatch('dovun-open-task', { taskId });
  return true;
}

/** Called from the service-worker message bridge: remember the target until the app can open it. */
export function rememberPushOpen(raw: unknown, origin = originOf()): boolean {
  if (!parsePushOpenTarget(raw, origin)) return false;
  try { sessionStorage.setItem(PUSH_OPEN_PENDING, String(raw)); } catch { /* storage unavailable */ }
  window.dispatchEvent(new CustomEvent(PUSH_OPEN_MESSAGE, { detail: { url: raw } }));
  return true;
}
