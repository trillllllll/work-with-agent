export type HarnessSessionTarget = {
  id: string;
  harness?: string;
  project?: string;
};

export function harnessSessionsHash(target?: HarnessSessionTarget) {
  const params = new URLSearchParams({ tab: 'sessions' });
  if (target?.id) {
    params.set('sessionId', target.id);
    if (target.harness) params.set('harness', target.harness);
    if (target.project) params.set('project', target.project);
  }
  return `/runs?${params.toString()}`;
}

const lastSessionKey = 'dovun-harness-last-session';

/** 记住最近打开的 Harness 会话，侧栏入口和 ⌘⇧H 直接回到它。 */
export function rememberHarnessSession(target: HarnessSessionTarget) {
  try { localStorage.setItem(lastSessionKey, JSON.stringify(target)); } catch { /* 读不到时退回最近更新的会话。 */ }
}

export function lastHarnessSession(): HarnessSessionTarget | null {
  try {
    const saved = JSON.parse(localStorage.getItem(lastSessionKey) ?? 'null') as HarnessSessionTarget | null;
    return saved && typeof saved.id === 'string' && saved.id ? saved : null;
  } catch { return null; }
}
