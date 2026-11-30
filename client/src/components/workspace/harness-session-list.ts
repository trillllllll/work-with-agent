/** 主区宽度不小于这个值时，会话列表和对话并排；更窄时单列（与独立页、手机一致）。 */
export const HARNESS_SPLIT_MIN_WIDTH = 880;

/**
 * 列表行上的活动时间：当天显示时分，昨天显示「昨天」，今年显示月日，更早显示年月日。
 * 无法解析的时间返回 null，由调用方不渲染。
 */
export function formatActivityTime(iso: string, now: Date, locale: string) {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return null;
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const today = day(now);
  const target = day(at);
  if (target === today) return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  if (target === yesterday) {
    const text = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-1, 'day');
    return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
  }
  if (at.getFullYear() === now.getFullYear()) return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(at);
  return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(at);
}

/**
 * 指针悬停或焦点在列表上时冻结行序：仍在列表里的行保持原位置，
 * 新出现的行按新顺序接在后面，已消失的行去掉。
 */
export function holdOrder(previous: readonly string[], next: readonly string[]) {
  const present = new Set(next);
  const kept = previous.filter((id) => present.has(id));
  const known = new Set(kept);
  return [...kept, ...next.filter((id) => !known.has(id))];
}

/** 「待确认」入口：在线且正在等待确认的会话。 */
export function needsApproval(session: { online: boolean; activity?: 'approval' | 'running' | null; archived?: boolean }) {
  return session.online && session.activity === 'approval' && !session.archived;
}
