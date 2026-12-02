import { createHash, timingSafeEqual } from 'node:crypto';
import {
  belongsTo, checkReadGrant, deny, readNodeOnline, sameReadGrant, sameTask,
  type ReadAuthorization, type ReadDenial, type ReadDenialCode, type ReadGrantV2, type ReadNodeActor,
} from './grants.js';
import {
  beforeDeadline, hasFields, isRevision, parseReadOutcome, safeReadOutcome, timeMs,
  type ReadOutcome, type Selection,
} from './rules.js';

export type ReadJobPayload = { version: 2; dispatchKey: string; approvalId: string; grantRevision: number };
export type ReadJobBinding = { jobId: string; dispatchKey: string; grant: ReadGrantV2 };
export type ReadJobLease = { token: string; expiresAt: string; active: boolean };
export type ReadAdmission = { id: string; admittedAt: string; leaseToken: string };
export type ReadAdmissionResponse = { admissionId: string; root: string; selection: Selection; expiresAt: string };
export type ReadTerminalState = 'succeeded' | 'failed';
export type ReadStatus = { state: 'not_started' | 'in_progress' | 'unknown' }
  | { state: ReadTerminalState; receiptId: string };
export type ReadReceipt = { receiptId: string; state: ReadTerminalState; digest: string; outcome: ReadOutcome | null };
export type ReadResultReport = {
  ok: boolean;
  result: { version: 2; dispatchKey: string; grantRevision: number; admissionId: string; outcome: ReadOutcome };
};
export type ReadJobSnapshot = {
  binding: ReadJobBinding;
  lease: ReadJobLease | null;
  admission: ReadAdmission | null;
  receipt: ReadReceipt | null;
  /** Positive evidence from this admission. A lease or ordinary heartbeat alone is insufficient. */
  running: boolean;
};
export type ReadJobCurrent = { job: ReadJobSnapshot; authorization: ReadAuthorization };

export type ReadStatusRequest = { leaseToken: string; dispatchKey: string };
export type ReadBeginRequest = ReadStatusRequest & { grantRevision: number };
export type ReadJobRequest = ReadStatusRequest & { actor: ReadNodeActor; jobId: string };
export type ReadBeginPlan =
  | { kind: 'admit'; admission: ReadAdmission; response: ReadAdmissionResponse }
  | { kind: 'status'; response: ReadStatus }
  | ReadDenial;
export type ReadReceiptDecision =
  | { kind: 'accept'; receipt: ReadReceipt }
  | { kind: 'withheld'; receipt: ReadReceipt; reasonCode: ReadDenialCode | 'UNSAFE_RESULT' }
  | { kind: 'replay'; state: ReadTerminalState; receiptId: string }
  | { kind: 'conflict'; reasonCode: 'BINDING_MISMATCH' | 'LEASE_INVALID' | 'INVALID_RECEIPT' | 'RESULT_CONFLICT' };

export function personalReadJobPayload(grant: ReadGrantV2): ReadJobPayload {
  return {
    version: 2,
    dispatchKey: JSON.stringify(['personal-read', grant.scope.workspaceId, grant.taskId, grant.approvalId, grant.grantRevision]),
    approvalId: grant.approvalId, grantRevision: grant.grantRevision,
  };
}

export function sameReadJobBinding(a: ReadJobBinding, b: ReadJobBinding) {
  return a.jobId === b.jobId && a.dispatchKey === b.dispatchKey && sameReadGrant(a.grant, b.grant);
}

export function parseReadJobPayload(value: unknown): ReadJobPayload | null {
  if (!hasFields(value, 'version', 'dispatchKey', 'approvalId', 'grantRevision') || value.version !== 2
    || typeof value.dispatchKey !== 'string' || !value.dispatchKey || typeof value.approvalId !== 'string'
    || !value.approvalId || !isRevision(value.grantRevision)) return null;
  return { version: 2, dispatchKey: value.dispatchKey, approvalId: value.approvalId, grantRevision: value.grantRevision };
}

export function parseReadStatus(value: unknown, jobId: string): ReadStatus | null {
  if (hasFields(value, 'state') && (value.state === 'not_started' || value.state === 'in_progress' || value.state === 'unknown')) {
    return { state: value.state };
  }
  if (hasFields(value, 'state', 'receiptId') && (value.state === 'succeeded' || value.state === 'failed')
    && value.receiptId === jobId) return { state: value.state, receiptId: jobId };
  return null;
}

export function parseReadReport(value: unknown): ReadResultReport | null {
  if (!hasFields(value, 'ok', 'result') || typeof value.ok !== 'boolean') return null;
  const result = value.result;
  if (!hasFields(result, 'version', 'dispatchKey', 'grantRevision', 'admissionId', 'outcome')
    || result.version !== 2 || typeof result.dispatchKey !== 'string' || !result.dispatchKey
    || !isRevision(result.grantRevision) || typeof result.admissionId !== 'string' || !result.admissionId) return null;
  const outcome = parseReadOutcome(result.outcome);
  if (!outcome || value.ok !== (outcome.kind === 'ok')) return null;
  return {
    ok: value.ok,
    result: { version: 2, dispatchKey: result.dispatchKey, grantRevision: result.grantRevision, admissionId: result.admissionId, outcome },
  };
}

function tokenMatches(supplied: string, expected?: string): boolean {
  if (!supplied || !expected) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bindingMatches(input: Omit<ReadJobRequest, 'leaseToken'>, current: ReadJobCurrent): boolean {
  const { binding } = current.job;
  const { actor } = input;
  const { grant } = binding;
  return input.jobId === binding.jobId && input.dispatchKey === binding.dispatchKey
    && binding.dispatchKey === personalReadJobPayload(grant).dispatchKey
    && actor.nodeId === grant.nodeId && actor.pairingRevision === grant.pairingRevision && belongsTo(actor, grant.scope)
    && current.authorization.task !== null && sameTask(current.authorization.task, grant);
}

function jobStatus(job: ReadJobSnapshot): ReadStatus {
  if (job.receipt) return { state: job.receipt.state, receiptId: job.receipt.receiptId };
  if (!job.admission) return { state: 'not_started' };
  return { state: job.running ? 'in_progress' : 'unknown' };
}

export function getReadStatus(input: ReadJobRequest, current: ReadJobCurrent): ReadStatus | ReadDenial {
  if (!bindingMatches(input, current)) return deny('BINDING_MISMATCH');
  const { job } = current;
  // An admitted job stays addressable by its original token, even after lease expiry.
  if (!tokenMatches(input.leaseToken, job.admission ? job.admission.leaseToken : job.lease?.token)) {
    return deny('LEASE_INVALID');
  }
  return jobStatus(job);
}

/** Call under the same transaction and lease fence used to persist the admission. */
export function authorizeReadBegin(
  input: ReadJobRequest & { grantRevision: number },
  current: ReadJobCurrent,
  now: string,
  admissionId: string,
): ReadBeginPlan {
  if (!bindingMatches(input, current) || input.grantRevision !== current.job.binding.grant.grantRevision) {
    return deny('BINDING_MISMATCH');
  }
  const { job, authorization } = current;
  if (job.admission) {
    const response = getReadStatus(input, current);
    return 'kind' in response ? response : { kind: 'status', response };
  }
  if (!job.lease?.active || !tokenMatches(input.leaseToken, job.lease.token)
    || !beforeDeadline(now, job.lease.expiresAt)) return deny('LEASE_INVALID');
  if (job.receipt || !admissionId) return deny('BINDING_MISMATCH');
  const { grant } = job.binding;
  const allowed = checkReadGrant(grant, authorization, now);
  if (allowed.kind === 'denied') return allowed;
  if (!readNodeOnline(authorization.node!, now)) return deny('DEVICE_OFFLINE');
  return {
    kind: 'admit',
    admission: { id: admissionId, admittedAt: now, leaseToken: input.leaseToken },
    response: { admissionId, root: grant.canonicalRoot, selection: grant.selection, expiresAt: grant.expiresAt },
  };
}

/** True only for the old lease that the caller must fence atomically before returning the same job to queued. */
export function canRequeueReadJob(current: ReadJobCurrent, now: string): boolean {
  const { job, authorization } = current;
  return !job.admission && !job.receipt && job.lease !== null && timeMs(now) >= timeMs(job.lease.expiresAt)
    && job.binding.dispatchKey === personalReadJobPayload(job.binding.grant).dispatchKey
    && checkReadGrant(job.binding.grant, authorization, now).kind === 'allowed';
}

export function classifyReadReceipt(
  input: { actor: ReadNodeActor; jobId: string; leaseToken: string; report: unknown },
  current: ReadJobCurrent,
  now: string,
): ReadReceiptDecision {
  const { job, authorization } = current;
  const report = parseReadReport(input.report);
  if (!report) return { kind: 'conflict', reasonCode: 'INVALID_RECEIPT' };
  const result = report.result;
  if (!bindingMatches({ ...input, dispatchKey: result.dispatchKey }, current)
    || result.grantRevision !== job.binding.grant.grantRevision || result.admissionId !== job.admission?.id) {
    return { kind: 'conflict', reasonCode: 'BINDING_MISMATCH' };
  }
  if (!tokenMatches(input.leaseToken, job.admission.leaseToken)) return { kind: 'conflict', reasonCode: 'LEASE_INVALID' };
  const { outcome } = result;
  const digest = createHash('sha256').update(JSON.stringify([
    2, input.jobId, result.dispatchKey, result.grantRevision, result.admissionId,
    outcome.kind, outcome.kind === 'ok' ? outcome.value : outcome.code,
  ])).digest('hex');
  if (job.receipt) {
    return job.receipt.digest === digest
      ? { kind: 'replay', state: job.receipt.state, receiptId: job.receipt.receiptId }
      : { kind: 'conflict', reasonCode: 'RESULT_CONFLICT' };
  }
  const state = outcome.kind === 'ok' ? 'succeeded' : 'failed';
  const checked = checkReadGrant(job.binding.grant, authorization, now);
  if (checked.kind !== 'allowed' || !safeReadOutcome(outcome, job.binding.grant.selection)) {
    return {
      kind: 'withheld', reasonCode: checked.kind === 'denied' ? checked.reasonCode : 'UNSAFE_RESULT',
      receipt: { receiptId: input.jobId, state, digest, outcome: null },
    };
  }
  return { kind: 'accept', receipt: { receiptId: input.jobId, state, digest, outcome } };
}

/** Use immediately before the first body projection or sending the body to the model. */
export function checkReadPublication(current: ReadJobCurrent, now: string): ReadDenial | { kind: 'allowed'; outcome: ReadOutcome } {
  const { job, authorization } = current;
  const checked = checkReadGrant(job.binding.grant, authorization, now);
  if (checked.kind === 'denied') return checked;
  if (!job.admission || job.binding.dispatchKey !== personalReadJobPayload(job.binding.grant).dispatchKey
    || job.receipt?.receiptId !== job.binding.jobId || !job.receipt.outcome
    || !safeReadOutcome(job.receipt.outcome, job.binding.grant.selection)) return deny('BINDING_MISMATCH');
  return { kind: 'allowed', outcome: job.receipt.outcome };
}
