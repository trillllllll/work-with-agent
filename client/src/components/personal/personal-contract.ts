import type { AssistantSource } from '../../../../server/src/domain/assistant-source.js';
import type { RecurrenceRule } from '../../../../server/src/domain/recurrence.js';
import type { DeviceChoice } from './PersonalDevicePicker.js';

export type ActivityState =
  | 'queued' | 'running' | 'choosing' | 'awaiting_approval'
  | 'waiting_device' | 'waiting_receipt' | 'reconciling'
  | 'completed' | 'failed' | 'cancelled';

export type ReadGrant = {
  nodeName: string;
  projectName: string;
  operation: { kind: 'branch' } | { kind: 'text'; path: string; offset: number; length: number };
  approvalId?: string;
  grantRevision?: number;
  projectRoot?: string;
  expiresAt?: string;
  status?: string;
};

export type Turn = {
  suggestRemember?: boolean;
  offlineReadable?: boolean;
  grant?: ReadGrant;
  choices: number[];
  deviceChoices?: DeviceChoice[];
  sources?: AssistantSource[];
  taskId?: string;
  activity?: { state: ActivityState; revision: number; reasonCode?: string; waitId?: string; expiresAt?: string };
  seq: number;
  question: string;
  answer: string;
  readResult?: string;
  error: string;
  createdAt: string;
  kind: string;
  status: string;
  requestKey: string;
};

export type TimelinePage = {
  timelineId: string;
  contractVersion?: number;
  rows: Turn[];
  hasOlder: boolean;
  hasNewer: boolean;
  activeSeqs?: number[];
  activeBefore?: number | null;
};

export type ScheduleIntent = { kind: 'remind'; text: string } | { kind: 'check'; question: string };
export type ScheduleInput = { firstAt: string; timeZone: string; repeat: RecurrenceRule | null; intent: ScheduleIntent };
export type Schedule = ScheduleInput & {
  id: string;
  revision: number;
  status: 'active' | 'completed' | 'cancelled';
  nextDueAt: string | null;
  lastDueAt: string | null;
};

export const contractPost = (body: unknown, v2 = false): RequestInit => ({
  method: 'POST',
  body: JSON.stringify(body),
  ...(v2 && { headers: { 'X-Dovun-Personal-Contract': '2' } }),
});

export function personalPath(route: string, line: string, params?: URLSearchParams) {
  const query = new URLSearchParams(params);
  query.set('line', line);
  return '/api/personal' + route + '?' + query;
}

export const activeStates = new Set<string>([
  'queued', 'running', 'choosing', 'awaiting_approval', 'pending', 'waiting_device', 'waiting_receipt', 'reconciling',
]);
export const turnState = (row: Turn) => row.activity?.state ?? row.status;

export async function collectActiveSeqs(
  first: TimelinePage, loadMore: (before: number) => Promise<TimelinePage>,
) {
  const active = new Set(first.activeSeqs ?? []);
  const visited = new Set<number>();
  let before = first.activeBefore;
  while (before != null && !visited.has(before)) {
    visited.add(before);
    const page = await loadMore(before);
    for (const seq of page.activeSeqs ?? []) active.add(seq);
    before = page.activeBefore;
  }
  return active;
}

export function activityReadPlan(rows: Turn[], index: ReadonlySet<number>, previouslyTracked: Iterable<number>) {
  const onPage = new Set(rows.filter((row) => activeStates.has(turnState(row))).map((row) => row.seq));
  const tracked = new Set([...index, ...previouslyTracked, ...onPage]);
  // The index tracks identities, the page can only replace a point read for an indexed row still active there.
  return { tracked, pointReads: [...tracked].filter((seq) => !index.has(seq) || !onPage.has(seq)) };
}

export function newerTurn(previous: Turn | undefined, incoming: Turn): Turn {
  return previous?.activity && (!incoming.activity || previous.activity.revision > incoming.activity.revision)
    ? previous
    : incoming;
}

export function readDeadline(row: Turn): string | undefined {
  if (turnState(row) === 'choosing') return row.activity?.expiresAt;
  return row.grant?.expiresAt ?? (turnState(row) === 'awaiting_approval' ? row.activity?.expiresAt : undefined);
}

export function deadlinePassed(deadline?: string, now = Date.now()) {
  return !!deadline && Date.parse(deadline) <= now;
}

export type ReadAction =
  | { step: 'choose'; choice: { nodeId: string; locationId: string } | { cancel: true } }
  | { step: 'decision'; approve: boolean }
  | { step: 'revoke' }
  | { step: 'finish' };

export function readActionBody(row: Turn, action: ReadAction, v2: boolean, now = Date.now()) {
  const { grant, activity } = row;
  const state = turnState(row);
  if (action.step === 'finish') return v2 && state === 'reconciling' && activity ? { expectedRevision: activity.revision } : null;
  if (action.step !== 'revoke' && deadlinePassed(readDeadline(row), now)) return null;
  if (action.step === 'choose') {
    if (state !== 'choosing' || (v2 && !activity?.waitId)) return null;
    return v2 ? { ...action.choice, waitId: activity!.waitId } : action.choice;
  }
  if (action.step === 'decision' && (state !== 'awaiting_approval' || !grant?.approvalId)) return null;
  if (action.step === 'revoke' && (!canRevoke(row) || (state !== 'completed' && deadlinePassed(readDeadline(row), now)))) return null;
  if (!v2 || !activity) return action.step === 'revoke' ? {} : { approvalId: grant!.approvalId, approve: action.approve };
  if (!grant?.approvalId || !Number.isInteger(grant.grantRevision)) return null;
  const ref = { approvalId: grant.approvalId, grantRevision: grant.grantRevision };
  return action.step === 'revoke' ? ref : { ...ref, approve: action.approve };
}

export const approvalReasonKeys: Readonly<Record<string, string>> = {
  PERSONAL_APPROVAL_EXPIRED: 'approvalExpired', PERSONAL_CHOICE_EXPIRED: 'choiceExpired',
  APPROVAL_EXPIRED: 'approvalExpired', CHOICE_EXPIRED: 'choiceExpired',
  GRANT_EXPIRED: 'approvalExpired', GRANT_DENIED: 'denied', GRANT_REVOKED: 'revoked',
  CHOICE_CANCELLED: 'choiceCancelled', DEVICE_OFFLINE: 'waitingDevice', RESULT_UNKNOWN: 'reconciling',
  RECONCILIATION_CLOSED: 'reconciliationClosed',
  NO_PAIRING: 'noPairedComputer', NO_ELIGIBLE_LOCATION: 'noReadLocation',
  PAIRING_CHANGED: 'readScopeChanged', LOCATION_CHANGED: 'readScopeChanged', SHARED_ROOT_CHANGED: 'readScopeChanged',
  UNSAFE_RESULT: 'unsafeReadResult',
  PERSONAL_CONTEXT_TOO_LARGE: 'contextTooLarge', PERSONAL_CONTEXT_QUOTE_UNAVAILABLE: 'quoteUnavailable',
  PERSONAL_SOURCE_CHANGED: 'sourceChanged', PERSONAL_CONTEXT_CHANGED: 'sourceChanged',
  APPROVAL_DENIED: 'denied', APPROVAL_REVOKED: 'revoked',
  PERSONAL_APPROVAL_DENIED: 'denied', PERSONAL_APPROVAL_REVOKED: 'revoked',
};
const invalidGrantStates = ['denied', 'revoked', 'expired'];
function invalidGrant(row: Turn) {
  const reason = approvalReasonKeys[row.activity?.reasonCode ?? ''];
  if (turnState(row) === 'completed') {
    return ['revoked', 'denied'].includes(row.grant?.status ?? '') || ['revoked', 'denied'].includes(reason);
  }
  return invalidGrantStates.includes(row.grant?.status ?? '') || ['revoked', 'denied', 'approvalExpired'].includes(reason);
}

const revocableStates = ['pending', 'queued', 'running', 'waiting_device', 'waiting_receipt', 'reconciling', 'completed'];
export function canRevoke(row: Turn) {
  if (!row.grant || invalidGrant(row) || row.grant.status === 'offered') return false;
  // A completed read may still be revoked to remove its historical receipt.
  return row.activity
    ? revocableStates.includes(turnState(row))
    : ['pending', 'completed'].includes(row.status);
}

export function canQuote(row: Turn) {
  return row.kind === 'chat'
    ? !['revoked', 'cancelled'].includes(turnState(row))
    : row.kind === 'device' && turnState(row) === 'completed' && !!row.answer && !invalidGrant(row);
}

export function offlineTimeline(page: TimelinePage): TimelinePage {
  let budget = 64_000;
  const recent: Turn[] = [];
  for (const row of page.rows.slice().reverse()) {
    if (recent.length === 12) break;
    const size = row.question.length + row.answer.length;
    if (!row.offlineReadable || row.kind !== 'chat' || turnState(row) !== 'completed' ||
        row.grant || row.sources?.length || row.deviceChoices?.length || size > budget) continue;
    budget -= size;
    const { seq, question, answer, createdAt, kind, status, requestKey } = row;
    recent.push({ seq, question, answer, createdAt, kind, status, requestKey, choices: [], error: '', offlineReadable: true });
  }
  return { timelineId: page.timelineId, rows: recent.reverse(), hasOlder: false, hasNewer: false };
}

export function scheduleInput(
  localFirstAt: string, timeZone: string, unit: NonNullable<RecurrenceRule>['unit'] | '', step: number,
  kind: ScheduleIntent['kind'], content: string,
): ScheduleInput | null {
  const date = new Date(localFirstAt);
  const text = content.trim();
  if (!Number.isFinite(date.getTime()) || !text || text.length > 2000 ||
      (unit && (!Number.isSafeInteger(step) || step < 1 || step > 365))) return null;
  return {
    firstAt: date.toISOString(),
    timeZone,
    repeat: unit ? { unit, step } : null,
    intent: kind === 'remind' ? { kind, text } : { kind, question: text },
  };
}
