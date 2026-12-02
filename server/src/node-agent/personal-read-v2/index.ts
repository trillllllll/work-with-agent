import {
  parseReadJobPayload, parseReadReport, parseReadStatus,
  type ReadBeginRequest, type ReadJobPayload, type ReadResultReport, type ReadStatus, type ReadStatusRequest,
} from '../../personal/authorization/jobs.js';
import {
  beforeDeadline, hasFields, isRevision, isSharedProject, parseReadSelection, safeReadOutcome,
  type ReadOutcome, type Selection,
} from '../../personal/authorization/rules.js';

type JournalIdentity = {
  jobId: string;
  payload: ReadJobPayload;
  leaseRef: string;
  revision: number;
};
export type PersonalReadJournalEntry = JournalIdentity & (
  | { stage: 'received' | 'begin_requested' | 'started' }
  | { stage: 'pending_report'; report: ReadResultReport; selection: Selection }
  | { stage: 'acknowledged'; receipt: Extract<ReadStatus, { receiptId: string }> }
);

export type PersonalReadPorts = {
  negotiated: boolean;
  now(): string;
  journal: {
    /** Reject unreadable records. Return null only for an absent record. */
    load(jobId: string): Promise<PersonalReadJournalEntry | null>;
    /** Durable atomic write. Null expects no record. Serialize across executor processes. */
    compareAndSet(jobId: string, expectedRevision: number | null, next: PersonalReadJournalEntry): Promise<boolean>;
  };
  /** Protected lease storage outside the task journal. A reference carries no credential. */
  leaseTokens: {
    remember(jobId: string, token: string): Promise<string>;
    get(jobId: string, ref: string): Promise<string | null>;
  };
  transport: {
    begin(jobId: string, input: ReadBeginRequest): Promise<unknown>;
    status(jobId: string, input: ReadStatusRequest): Promise<unknown>;
    /** Return {state, receiptId} only for accepted, replayed or withheld reports. */
    report(jobId: string, input: ReadResultReport & { leaseToken: string }): Promise<unknown>;
  };
  sharedRoots(): Promise<readonly string[]>;
  /** Bottom layer supplies the existing fixed reader with its filesystem revalidation. */
  read(root: string, selection: Selection, sharedRoots: string[], signal?: AbortSignal): Promise<string>;
  signal?: AbortSignal;
};

export type PersonalReadExecution = ReadStatus | { state: 'ignored' };

const unknown: ReadStatus = { state: 'unknown' };

function samePayload(a: ReadJobPayload, b: ReadJobPayload) {
  return a.dispatchKey === b.dispatchKey && a.approvalId === b.approvalId && a.grantRevision === b.grantRevision;
}

function validEntry(entry: PersonalReadJournalEntry, jobId: string) {
  return entry.jobId === jobId && isRevision(entry.revision) && !!entry.leaseRef && !!parseReadJobPayload(entry.payload)
    && ['received', 'begin_requested', 'started', 'pending_report', 'acknowledged'].includes(entry.stage);
}

async function acknowledge(
  entry: PersonalReadJournalEntry,
  status: Extract<ReadStatus, { receiptId: string }>,
  ports: PersonalReadPorts,
): Promise<ReadStatus> {
  const { jobId, payload, leaseRef, revision } = entry;
  await ports.journal.compareAndSet(jobId, revision, {
    jobId, payload, leaseRef, revision: revision + 1, stage: 'acknowledged', receipt: status,
  });
  return status;
}

async function reportPending(
  entry: Extract<PersonalReadJournalEntry, { stage: 'pending_report' }>,
  leaseToken: string,
  ports: PersonalReadPorts,
): Promise<ReadStatus> {
  const report = parseReadReport(entry.report);
  const selection = parseReadSelection(entry.selection);
  if (!report || !selection || report.result.dispatchKey !== entry.payload.dispatchKey
    || report.result.grantRevision !== entry.payload.grantRevision
    || !safeReadOutcome(report.result.outcome, selection)) return unknown;
  const reply = await ports.transport.report(entry.jobId, { leaseToken, ...report });
  const status = parseReadStatus(reply, entry.jobId);
  return status && 'receiptId' in status && status.state === (report.ok ? 'succeeded' : 'failed')
    ? acknowledge(entry, status, ports) : unknown;
}

async function reconcile(entry: PersonalReadJournalEntry, ports: PersonalReadPorts): Promise<ReadStatus> {
  if (entry.stage === 'acknowledged') {
    const stored = parseReadStatus(entry.receipt, entry.jobId);
    return stored && 'receiptId' in stored ? stored : unknown;
  }
  const leaseToken = await ports.leaseTokens.get(entry.jobId, entry.leaseRef);
  if (!leaseToken) return unknown;
  const result = await ports.transport.status(entry.jobId, { leaseToken, dispatchKey: entry.payload.dispatchKey });
  const status = parseReadStatus(result, entry.jobId);
  if (!status) return unknown;
  if (entry.stage === 'pending_report') {
    // The authority may have fixed a different result. A terminal status alone
    // cannot confirm our pending report's digest, so send the identical report.
    return status.state === 'not_started' ? unknown : reportPending(entry, leaseToken, ports);
  }
  if ('receiptId' in status) return acknowledge(entry, status, ports);
  if (entry.stage === 'started' && status.state === 'not_started') return unknown;
  return status;
}

async function readOnce(
  root: string, selection: Selection, expiresAt: string, ports: PersonalReadPorts,
): Promise<ReadOutcome> {
  try {
    if (ports.signal?.aborted) return { kind: 'failed', code: 'CANCELLED' };
    if (!beforeDeadline(ports.now(), expiresAt)) return { kind: 'failed', code: 'GRANT_EXPIRED' };
    const roots = [...await ports.sharedRoots()];
    if (!isSharedProject(root, roots)) return { kind: 'failed', code: 'LOCAL_SCOPE_CHANGED' };
    if (ports.signal?.aborted) return { kind: 'failed', code: 'CANCELLED' };
    if (!beforeDeadline(ports.now(), expiresAt)) return { kind: 'failed', code: 'GRANT_EXPIRED' };
    const value = await ports.read(root, selection, roots, ports.signal);
    if (ports.signal?.aborted) return { kind: 'failed', code: 'CANCELLED' };
    if (!beforeDeadline(ports.now(), expiresAt)) return { kind: 'failed', code: 'GRANT_EXPIRED' };
    const outcome = { kind: 'ok', value } as const;
    return typeof value === 'string' && safeReadOutcome(outcome, selection)
      ? outcome : { kind: 'failed', code: 'UNSAFE_RESULT' };
  } catch {
    return { kind: 'failed', code: 'READ_FAILED' };
  }
}

async function beginOnce(entry: JournalIdentity, leaseToken: string, ports: PersonalReadPorts): Promise<ReadStatus> {
  const { jobId, payload } = entry;
  const requested = { ...entry, stage: 'begin_requested', revision: entry.revision + 1 } as const;
  if (!await ports.journal.compareAndSet(jobId, entry.revision, requested)) return unknown;
  const response = await ports.transport.begin(jobId, {
    leaseToken, dispatchKey: payload.dispatchKey, grantRevision: payload.grantRevision,
  });
  const status = parseReadStatus(response, jobId);
  if (status) return 'receiptId' in status ? acknowledge(requested, status, ports) : status;
  if (!hasFields(response, 'admissionId', 'root', 'selection', 'expiresAt')
    || typeof response.admissionId !== 'string' || !response.admissionId
    || typeof response.root !== 'string' || typeof response.expiresAt !== 'string') return unknown;
  const selection = parseReadSelection(response.selection);
  if (!selection) return unknown;
  const started = { ...requested, stage: 'started', revision: requested.revision + 1 } as const;
  if (!await ports.journal.compareAndSet(jobId, requested.revision, started)) return unknown;
  const outcome = await readOnce(response.root, selection, response.expiresAt, ports);
  const pending = {
    ...started, stage: 'pending_report', revision: started.revision + 1, selection,
    report: {
      ok: outcome.kind === 'ok',
      result: {
        version: 2, dispatchKey: payload.dispatchKey, grantRevision: payload.grantRevision,
        admissionId: response.admissionId, outcome,
      },
    },
  } as const;
  if (!await ports.journal.compareAndSet(jobId, started.revision, pending)) return unknown;
  return reportPending(pending, leaseToken, ports);
}

/** Entry point for negotiated personal_read leases. Keep this kind out of generic execution. */
export async function handlePersonalReadJob(job: unknown, ports: PersonalReadPorts): Promise<PersonalReadExecution> {
  if (!ports.negotiated || typeof job !== 'object' || !job) return { state: 'ignored' };
  const { kind, id, leaseToken, payload: raw } = job as Record<string, unknown>;
  const payload = parseReadJobPayload(raw);
  if (kind !== 'personal_read' || typeof id !== 'string' || !id
    || typeof leaseToken !== 'string' || !leaseToken || !payload) return { state: 'ignored' };
  try {
    const prior = await ports.journal.load(id);
    if (prior) {
      if (!validEntry(prior, id) || !samePayload(prior.payload, payload)) return unknown;
      if (prior.stage !== 'received' && prior.stage !== 'begin_requested') return await reconcile(prior, ports);
      const oldToken = await ports.leaseTokens.get(id, prior.leaseRef);
      if (!oldToken || oldToken === leaseToken) return await reconcile(prior, ports);
      // The authority authenticates the new lease and certifies there was no
      // admission. Issuing it requires fencing the old lease in the same store.
      const reply = await ports.transport.status(id, { leaseToken, dispatchKey: payload.dispatchKey });
      const status = parseReadStatus(reply, id);
      if (status?.state !== 'not_started') return status ?? unknown;
    }
    const leaseRef = await ports.leaseTokens.remember(id, leaseToken);
    if (!leaseRef) return unknown;
    const entry = { jobId: id, payload, leaseRef, revision: (prior?.revision ?? 0) + 1, stage: 'received' } as const;
    if (!await ports.journal.compareAndSet(id, prior?.revision ?? null, entry)) return unknown;
    return await beginOnce(entry, leaseToken, ports);
  } catch {
    return unknown;
  }
}

/** Recovery consults the authority and can re-report a saved result, with no path back to the reader. */
export async function resumePersonalRead(jobId: string, ports: PersonalReadPorts): Promise<PersonalReadExecution> {
  if (!ports.negotiated) return { state: 'ignored' };
  try {
    const entry = await ports.journal.load(jobId);
    return entry && validEntry(entry, jobId) ? await reconcile(entry, ports) : unknown;
  } catch {
    return unknown;
  }
}
