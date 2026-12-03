import type { z } from 'zod';
import type { factInput } from '../facts.js';
import type { ReadCandidate as DeviceCandidate } from '../authorization/grants.js';
import type { ModelMessage } from '../../agent.js';
import type { RecurrenceRule } from '../../domain/recurrence.js';
import type { PersonalSourceRef } from '../sources.js';
import type { Selection } from '../../node-agent/personal-read.js';

export type { ModelMessage, PersonalSourceRef, RecurrenceRule, Selection };

export type Scope = { ownerId: string; workspaceId: string; timelineId: string };
export type TaskRef = { taskId: string; originSeq: number };
export type ReadCandidate = { nodeId: string; locationId: string };
export type ReadChoice = ReadCandidate | { cancel: true };
export type EventPayloads = {
  'chat.accepted': { originSeq: number; requestKey: string; quoteSeq?: number };
  'schedule.due': { scheduleId: string; scheduleRevision: number; dueAt: string };
  'device.choice': TaskRef & { waitId: string; choice: ReadChoice };
  'approval.changed': TaskRef & {
    approvalId: string; grantRevision: number;
    decision: 'approve' | 'deny' | 'revoke' | 'expire';
  };
  'device.reconnected': { taskId: string; nodeId: string; connectionEpoch: number };
  'device.receipt': TaskRef & { jobId: string; dispatchKey: string; receiptId: string };
  'wait.timeout': { taskId: string; waitId: string; checkpointRevision: number };
};
export type EventKind = keyof EventPayloads;
export type EventProducer = 'owner' | 'scheduler' | 'node' | 'runtime';
export type InboxEvent<K extends EventKind = EventKind> = {
  [T in K]: {
    version: 1; id: string; kind: T; scope: Scope; key: string; inputHash: string;
    producer: EventProducer; producerId: string; acceptedAt: string; availableAt: string;
    payload: EventPayloads[T];
  }
}[K];

export type Stage = 'respond' | 'discover' | 'choose' | 'approve' | 'dispatch' | 'settle';
export type TaskState = 'ready' | 'running' | 'waiting' | 'reconciling' | 'completed' | 'failed' | 'cancelled';
export type GoalRef =
  | { kind: 'turn'; seq: number }
  | { kind: 'schedule'; scheduleId: string; scheduleRevision: number; dueAt: string };
export type ActionRef = { approvalId: string; grantRevision: number; dispatchKey: string; jobId?: string };
type WaitMatch =
  | { kind: 'device_choice'; match: { candidates: ReadCandidate[] } }
  | { kind: 'approval'; match: { approvalId: string; grantRevision: number } }
  | { kind: 'device_online'; match: { nodeId: string; connectionEpoch: number } }
  | { kind: 'receipt' | 'reconciliation'; match: { dispatchKey: string } };
export type WaitIntent = WaitMatch & { waitId: string; deadlineAt: string };
export type Wait = WaitIntent & { checkpointRevision: number };
export type CheckpointV1 = {
  version: 1; revision: number; taskId: string; scope: Scope; rootEventId: string;
  originSeq: number | null; stage: Stage; goalRef: GoalRef; wait: Wait | null;
  action: ActionRef | null; sourceRefs: PersonalSourceRef[];
};
export type RunLease = {
  runId: string; taskId: string; eventId: string; attempt: number; leaseEpoch: number;
  leaseUntil: string; startedAt: string;
};
export type ClaimedWork = { event: InboxEvent; checkpoint: CheckpointV1; run: RunLease };

export type ReadGrantV2 = ScopeGrant & {
  nodeId: string; pairingRevision: number;
  locationKind: 'personal_directory' | 'project_location' | 'harness_directory';
  locationId: string; canonicalRoot: string; selection: Selection; expiresAt: string;
};
type ScopeGrant = TaskRef & { scope: Scope; approvalId: string; grantRevision: number };
export type PersonalReadJobPayload = { version: 2; dispatchKey: string; approvalId: string; grantRevision: number };
export type ReconciliationState = 'not_started' | 'in_progress' | 'succeeded' | 'failed' | 'unknown';

export type ContextInput =
  | { mode: 'foreground'; scope: Scope; originSeq: number; cutoffAt: string; quoteSeq?: number }
  | { mode: 'background'; scope: Scope; event: InboxEvent; checkpoint: CheckpointV1 };
export type ContextOutput = {
  messages: ModelMessage[]; sourceRefs: PersonalSourceRef[]; recentSeqs: number[];
  evidence: { estimatedTokens: number; budgetTokens: number; clipped: boolean };
};
export type Output =
  | { kind: 'reply' | 'notify'; text: string; sourceRefs: PersonalSourceRef[] }
  | { kind: 'ask_approval'; grant: ReadGrantV2 }
  | { kind: 'silent'; reasonCode: string };
export type AdvanceOutcome = {
  nextStage: Stage;
  state: Exclude<TaskState, 'ready' | 'running'>;
  wait?: WaitIntent;
  action?: ActionRef;
  output?: Output;
  reasonCode?: string;
  sourceRefs?: PersonalSourceRef[];
  deviceOptions?: { candidates: DeviceCandidate[]; selection: Selection };
};
export type PersonalActivity = {
  state: 'queued' | 'running' | 'choosing' | 'awaiting_approval' | 'waiting_device'
    | 'waiting_receipt' | 'reconciling' | 'completed' | 'failed' | 'cancelled';
  revision: number;
  reasonCode?: string;
  waitId?: string;
  expiresAt?: string;
};

export type PersonalInput = { requestKey: string; question: string } & (
  | { kind: 'chat'; quoteSeq?: number }
  | { kind: 'device_intent'; project: string; device?: string | null; selection: Selection }
  | { kind: 'fact'; fact: z.infer<typeof factInput> }
  | { kind: 'read'; nodeId: string; locationId: string; projectPath: string; selection: Selection }
);
export type ScheduleIntent = { kind: 'remind'; text: string } | { kind: 'check'; question: string };
export type ScheduleInput = {
  requestKey: string; firstAt: string; timeZone: string; repeat: RecurrenceRule | null; intent: ScheduleIntent;
};
export type ScheduleView = Omit<ScheduleInput, 'requestKey'> & {
  id: string; revision: number; status: 'active' | 'completed' | 'cancelled';
  nextDueAt: string | null; lastDueAt: string | null;
};
