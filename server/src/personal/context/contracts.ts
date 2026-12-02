import type { ModelMessage } from '../../agent.js';
import type { PersonalSourceRef } from '../sources.js';

// These are the fields of the runtime contract consumed by the context reader.
export type ContextScope = { ownerId: string; workspaceId: string; timelineId: string };
type TaskRef = { taskId: string; originSeq: number };
type ContextEventPayloads = {
  'chat.accepted': { originSeq: number; requestKey: string; quoteSeq?: number };
  'schedule.due': { scheduleId: string; scheduleRevision: number; dueAt: string };
  'device.choice': TaskRef & { waitId: string };
  'approval.changed': TaskRef & { approvalId: string; grantRevision: number; decision: 'approve' | 'deny' | 'revoke' | 'expire' };
  'device.reconnected': { taskId: string; nodeId: string; connectionEpoch: number };
  'device.receipt': TaskRef & { jobId: string; dispatchKey: string; receiptId: string };
  'wait.timeout': { taskId: string; waitId: string; checkpointRevision: number };
};
type ContextEvent = {
  [K in keyof ContextEventPayloads]: {
    version: 1; id: string; kind: K; scope: ContextScope; acceptedAt: string; payload: ContextEventPayloads[K];
  }
}[keyof ContextEventPayloads];

export type ContextGoalRef =
  | { kind: 'turn'; originSeq: number }
  | { kind: 'schedule'; scheduleId: string; scheduleRevision: number };

type ContextAction = { approvalId: string; grantRevision: number; dispatchKey: string; jobId?: string };
type ContextCheckpoint = {
  version: 1;
  taskId: string;
  scope: ContextScope;
  rootEventId: string;
  originSeq: number | null;
  goalRef: ContextGoalRef;
  action: ContextAction | null;
  sourceRefs: readonly PersonalSourceRef[];
};

export type ForegroundContextInput = {
  mode: 'foreground'; scope: ContextScope; originSeq: number; cutoffAt: string; quoteSeq?: number;
};
export type BackgroundContextInput = {
  mode: 'background'; scope: ContextScope; event: ContextEvent; checkpoint: ContextCheckpoint;
};
export type ContextInput = ForegroundContextInput | BackgroundContextInput;

export type ContextOutput = {
  messages: ModelMessage[];
  sourceRefs: PersonalSourceRef[];
  recentSeqs: number[];
  evidence: { estimatedTokens: number; budgetTokens: number; clipped: boolean };
};

type VisibleRecord = { scope: ContextScope; visibleAt: string };
type VisibleSequence = VisibleRecord & { seq: number };
type CompletionVisibility = {
  visibleAt: string;
  /** At an equal timestamp, the reader must have evidence of accept/complete order. */
  visibleAtCutoff?: true;
};
type VisibleText = CompletionVisibility & { content: string; dependencies: readonly PersonalSourceRef[] };

export type ContextTurn = VisibleSequence & {
  kind: 'chat' | 'device' | 'memory' | 'schedule';
  status: string;
  question: string;
  answer?: VisibleText;
};
export type ContextSummary = VisibleSequence & CompletionVisibility & {
  kind: 'summary';
  firstSeq: number;
  content: string;
  dependencies: readonly PersonalSourceRef[];
};
export type ContextFact = VisibleSequence & {
  ref: Extract<PersonalSourceRef, { kind: 'memory' }>;
  content: string;
};
export type ContextTaskGoal = VisibleRecord & {
  taskId: string;
  ref: ContextGoalRef;
  content: string;
};
export type ContextTaskSource = VisibleSequence & {
  taskId: string;
  ref: PersonalSourceRef;
  content: string;
  dependencies: readonly PersonalSourceRef[];
  // Required for device receipts, including the job that produced the data.
  action?: ContextAction;
};

export type ContextLookup = { scope: ContextScope; cutoffAt: string; seq: number };
export type ContextRange = {
  scope: ContextScope; cutoffAt: string; afterSeq: number; beforeSeq: number; limit: number;
};

export interface PersonalContextReads {
  /** Supplied from trusted application code, such as appKnowledgePrompt. */
  trustedInstructions?: string;
  modelWindowTokens?: number | null;
  outputReserveTokens?: number;

  readTimeline(query: Pick<ContextLookup, 'scope' | 'cutoffAt'>): Promise<{
    scope: ContextScope; contextAfterSeq: number;
  } | null>;
  readOrigin(query: ContextLookup): Promise<ContextTurn | null>;
  readRecent(query: ContextRange): Promise<readonly ContextTurn[]>;
  readQuote(query: ContextLookup): Promise<ContextTurn | null>;
  /** Ranked matches from the topic index and original-text postings. */
  readOlder(query: ContextRange & { question: string }): Promise<readonly (ContextSummary | ContextTurn)[]>;
  /** Use readFacts with the personal audience and current active versions. */
  readFacts(query: ContextRange & { question: string; audience: 'personal' }): Promise<readonly ContextFact[]>;

  readTaskGoal(input: BackgroundContextInput): Promise<ContextTaskGoal | null>;
  readTaskSources(query: {
    input: BackgroundContextInput; refs: readonly PersonalSourceRef[]; cutoffAt: string; limit: number;
  }): Promise<readonly ContextTaskSource[]>;
  /** Check live authorization, including mutable dependencies and the current timeline protection floor. */
  sourcesStillCurrent(input: ContextInput, refs: readonly PersonalSourceRef[]): Promise<boolean>;
}
