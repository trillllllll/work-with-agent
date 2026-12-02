import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PERSONAL_READ_V2, authorizeReadBegin, canRequeueReadJob, checkPublishedReadGrant, checkReadGrant,
  checkReadPublication, chooseReadTarget, classifyReadReceipt, decideReadGrant, discoverReadTarget,
  getReadStatus, offerReadGrant, personalReadJobPayload, sameReadJobBinding,
  type ReadAuthorization, type ReadCatalog, type ReadChoiceWait, type ReadGrantV2,
  type ReadJobCurrent, type ReadLocation, type ReadNode, type ReadResultReport, type ReadTaskRef,
} from '../../personal/authorization/index.js';
import {
  handlePersonalReadJob, resumePersonalRead, type PersonalReadJournalEntry, type PersonalReadPorts,
} from './index.js';

const at = (seconds: number) => new Date(Date.UTC(2030, 0, 1) + seconds * 1000).toISOString();
const scope = { ownerId: 'synthetic-owner', workspaceId: 'workspace-a', timelineId: 'line-a' };
const task: ReadTaskRef = { scope, originSeq: 7, taskId: 'task-a' };
const actor = { ownerId: scope.ownerId, workspaceId: scope.workspaceId, nodeId: 'mac-a', pairingRevision: 1 };
const node: ReadNode = {
  ...actor, name: 'Synthetic Mac', paired: true, personalRead: PERSONAL_READ_V2,
  accepts: [PERSONAL_READ_V2], onlineUntil: at(120), sharedRoots: ['/synthetic/shared'],
};
const location: ReadLocation = {
  scope, nodeId: node.nodeId, locationKind: 'personal_directory', locationId: 'location-a',
  canonicalRoot: '/synthetic/shared/sample', name: '样例', verified: true,
};
const selection = { kind: 'text', path: 'docs/Readme.MD', offset: 0, length: 8 } as const;
const catalog: ReadCatalog = { nodes: [node], locations: [location] };
const project = { scope, target: { kind: 'project', name: ' 样例 ' }, selection } as const;
const choice = { nodeId: node.nodeId, locationId: location.locationId };
const differentScope = { ...scope, workspaceId: 'workspace-other' };
const otherNode = { ...node, nodeId: 'mac-b' };
const otherLocation = { ...location, nodeId: otherNode.nodeId, locationId: 'location-b' };

function offer(now = at(0)) {
  const candidate = discoverReadTarget(project, catalog, now);
  assert.ok(candidate.kind === 'offered');
  const result = offerReadGrant({ ...task, ...candidate, approvalId: 'approval-a', grantRevision: 1 }, catalog, now);
  assert.ok(result.kind === 'offered');
  return result.record;
}

function approved(now = at(0)): ReadAuthorization & { grant: { grant: ReadGrantV2; status: 'approved' } } {
  const { grant } = offer(now);
  return { grant: { grant, status: 'approved' }, task: { ...task, canAct: true }, node, location };
}

test('discovery uses verified in-scope locations on paired, negotiated machines', () => {
  const offerResult = discoverReadTarget(project, catalog, at(0));
  assert.ok(offerResult.kind === 'offered');
  assert.equal(offerResult.candidate.canonicalRoot, location.canonicalRoot);
  assert.equal(discoverReadTarget(project, { ...catalog, nodes: [{ ...node, paired: false }] }, at(0)).kind, 'none');
  assert.deepEqual(discoverReadTarget(project, { ...catalog, nodes: [{
    ...node, workspaceId: differentScope.workspaceId,
  }] }, at(0)), { kind: 'none', reasonCode: 'NO_PAIRING' });
  for (const badCatalog of [
    { ...catalog, nodes: [{ ...node, accepts: [] }] },
    { ...catalog, nodes: [{ ...node, personalRead: 'personal_project_read_v1' }] },
    { ...catalog, nodes: [{ ...node, sharedRoots: ['/synthetic/shar'] }] },
    { ...catalog, locations: [{ ...location, verified: false }] },
    { ...catalog, locations: [{ ...location, scope: { ...scope, timelineId: 'line-other' } }] },
    { ...catalog, locations: [{ ...location, canonicalRoot: '/synthetic/shared/../outside' }] },
    { ...catalog, locations: [{ ...location, canonicalRoot: '/synthetic/shared/.ssh/project' }] },
    { ...catalog, locations: [location, { ...location, locationKind: 'harness_directory' as const }] },
  ]) {
    assert.deepEqual(discoverReadTarget(project, badCatalog, at(0)), { kind: 'none', reasonCode: 'NO_ELIGIBLE_LOCATION' });
  }
  const explicit = { ...project, target: { kind: 'location', ...choice, projectPath: '/synthetic/other' } } as const;
  assert.equal(discoverReadTarget(explicit, catalog, at(0)).kind, 'none');
  assert.equal(discoverReadTarget(project, catalog, at(120)).kind, 'offline');
  assert.equal(discoverReadTarget(project, {
    nodes: [node, { ...otherNode, onlineUntil: null }], locations: [location, otherLocation],
  }, at(0)).kind, 'offered');
});

test('choice fixes the candidate, task, wait and its own 60-second deadline', () => {
  const choices = discoverReadTarget(project, { nodes: [node, otherNode], locations: [location, otherLocation] }, at(0));
  assert.ok(choices.kind === 'choose');
  const wait: ReadChoiceWait = { ...task, ...choices, waitId: 'wait-a' };
  const input = { ...task, waitId: wait.waitId, choice };
  assert.equal(wait.expiresAt, at(60));
  assert.equal(chooseReadTarget(input, wait, at(10)).kind, 'offered');
  assert.deepEqual(chooseReadTarget(input, wait, at(60)), { kind: 'denied', reasonCode: 'CHOICE_EXPIRED' });
  assert.deepEqual(chooseReadTarget({ ...input, originSeq: 8 }, wait, at(10)), {
    kind: 'denied', reasonCode: 'BINDING_MISMATCH',
  });
  assert.deepEqual(chooseReadTarget({ ...input, waitId: 'other-wait' }, wait, at(10)), {
    kind: 'denied', reasonCode: 'BINDING_MISMATCH',
  });
  assert.equal(chooseReadTarget({ ...input, choice: { cancel: true } }, wait, at(10)).kind, 'cancelled');
  const injectedChoice = { ...choice, canonicalRoot: '/synthetic/other' };
  assert.equal(chooseReadTarget({ ...input, choice: injectedChoice }, wait, at(10)).kind, 'denied');
  const chosen = chooseReadTarget(input, wait, at(15));
  assert.ok(chosen.kind === 'offered');
  const offered = offerReadGrant({ ...task, ...chosen, approvalId: 'approval-a', grantRevision: 1 }, catalog, at(15));
  assert.ok(offered.kind === 'offered');
  assert.equal(offered.record.grant.expiresAt, at(75));
  for (const changedCatalog of [
    { nodes: [{ ...node, pairingRevision: 2 }], locations: [location] },
    { nodes: [node], locations: [{ ...location, canonicalRoot: '/synthetic/shared/moved' }] },
    { nodes: [otherNode], locations: [otherLocation] },
  ]) {
    assert.equal(offerReadGrant({ ...task, ...chosen, approvalId: 'approval-a', grantRevision: 1 }, changedCatalog, at(16)).kind, 'denied');
  }
});

test('reconnection may offer the original offline candidate with its original pairing', () => {
  const offline = discoverReadTarget(project, {
    ...catalog, nodes: [{ ...node, onlineUntil: null }],
  }, at(0));
  assert.ok(offline.kind === 'offline');
  const input = { ...task, candidate: offline.candidates[0], selection: offline.selection, approvalId: 'approval-a', grantRevision: 1 };
  const reopened = offerReadGrant(input, catalog, at(2));
  assert.ok(reopened.kind === 'offered');
  assert.equal(reopened.record.grant.nodeId, node.nodeId);
  assert.deepEqual(offerReadGrant(input, {
    ...catalog, nodes: [{ ...node, pairingRevision: 2 }],
  }, at(2)), { kind: 'denied', reasonCode: 'PAIRING_CHANGED' });
});

test('selection validation enforces operation, path and byte-range limits before discovery', () => {
  for (const invalid of [
    { kind: 'command', command: 'synthetic' }, { kind: 'branch', args: [] },
    { ...selection, length: 0 }, { ...selection, length: 4097 }, { ...selection, offset: 262145 },
    { ...selection, offset: 0.5 }, { ...selection, path: 'x'.repeat(510) + '.md' },
    ...['../a.md', '/a.md', '.git/a.txt', 'dir/../a.txt', 'dir//a.txt', 'dir\\a.txt',
      'disk:a.txt', 'dir/private.txt', 'dir/token-notes.md', 'dir/example.json', 'dir/a\x00.txt'].map((path) => ({ ...selection, path })),
  ]) {
    assert.deepEqual(discoverReadTarget({ ...project, selection: invalid }, catalog, at(0)), {
      kind: 'none', reasonCode: 'INVALID_SELECTION',
    });
  }
  assert.equal(discoverReadTarget({ ...project, selection: { ...selection, length: 4096, offset: 262144 } }, catalog, at(0)).kind, 'offered');
});

test('approval preserves the deadline and revision; expiry and revocation fence the grant', () => {
  const offered = offer();
  const { grant } = offered;
  const input = { ...task, approvalId: grant.approvalId, grantRevision: grant.grantRevision };
  const decision = decideReadGrant({ ...input, decision: 'approve' }, offered, at(30));
  assert.deepEqual(decision, { kind: 'changed', record: { grant, status: 'approved' } });
  const late = decideReadGrant({ ...input, decision: 'approve' }, offered, at(60));
  assert.deepEqual(late, { kind: 'denied', reasonCode: 'GRANT_EXPIRED', record: {
    grant: { ...grant, grantRevision: 2 }, status: 'expired',
  } });
  const denied = decideReadGrant({ ...input, decision: 'deny' }, offered, at(1));
  assert.deepEqual(denied, { kind: 'changed', record: { grant, status: 'denied' } });
  const auth = approved();
  const expired = decideReadGrant({ ...input, decision: 'expire' }, auth.grant, at(60));
  assert.ok(expired.kind === 'changed');
  assert.equal(checkReadGrant(grant, { ...auth, grant: expired.record }, at(61)).kind, 'denied');
  assert.equal(checkPublishedReadGrant(grant, { ...auth, grant: expired.record }).kind, 'allowed');
  const revoked = decideReadGrant({ ...input, grantRevision: 2, decision: 'revoke' }, expired.record, at(61));
  assert.ok(revoked.kind === 'changed');
  assert.equal(revoked.record.grant.grantRevision, 3);
  assert.deepEqual(checkPublishedReadGrant(grant, { ...auth, grant: revoked.record }), { kind: 'denied', reasonCode: 'GRANT_REVOKED' });
});

test('grant matching rejects a moved scope, task, action, pairing, directory or share', () => {
  const auth = approved();
  const { grant } = auth.grant;
  assert.deepEqual(checkReadGrant(grant, auth, at(2)), { kind: 'allowed' });
  for (const mismatch of [
    { ...grant, scope: { ...scope, ownerId: 'other-owner' } },
    { ...grant, scope: differentScope },
    { ...grant, scope: { ...scope, timelineId: 'other-line' } },
    { ...grant, taskId: 'other-task' }, { ...grant, originSeq: 8 },
    { ...grant, approvalId: 'other-approval' }, { ...grant, grantRevision: 2 },
    { ...grant, nodeId: otherNode.nodeId }, { ...grant, locationKind: 'harness_directory' as const },
    { ...grant, locationId: 'other-location' }, { ...grant, canonicalRoot: '/synthetic/shared/other' },
    { ...grant, selection: { ...selection, offset: 1 } }, { ...grant, selection: { kind: 'branch' as const } },
  ]) {
    assert.deepEqual(checkReadGrant(mismatch, auth, at(2)), { kind: 'denied', reasonCode: 'BINDING_MISMATCH' });
  }
  for (const [different, reasonCode] of [
    [{ ...auth, node: { ...node, pairingRevision: 2 } }, 'PAIRING_CHANGED'],
    [{ ...auth, node: { ...node, sharedRoots: ['/synthetic/shared/samp'] } }, 'SHARED_ROOT_CHANGED'],
    [{ ...auth, node: { ...node, accepts: [] } }, 'CAPABILITY_UNAVAILABLE'],
    [{ ...auth, location: { ...location, verified: false } }, 'LOCATION_CHANGED'],
    [{ ...auth, task: { ...task, canAct: false } }, 'TASK_INACTIVE'],
  ] as const) {
    assert.deepEqual(checkReadGrant(grant, different, at(2)), { kind: 'denied', reasonCode });
  }
  assert.deepEqual(checkReadGrant(grant, auth, at(60)), { kind: 'denied', reasonCode: 'GRANT_EXPIRED' });
});

function harness() {
  const authorization = approved();
  const { grant } = authorization.grant;
  const payload = personalReadJobPayload(grant);
  const job = { id: 'job-a', kind: 'personal_read', phase: 'work', payload, leaseToken: 'synthetic-lease-1' };
  const current: ReadJobCurrent = {
    authorization,
    job: {
      binding: { jobId: job.id, grant, dispatchKey: payload.dispatchKey },
      lease: { token: job.leaseToken, active: true, expiresAt: at(10) },
      admission: null, receipt: null, running: false,
    },
  };
  const journal = new Map<string, PersonalReadJournalEntry>();
  const keys = new Map<string, string>();
  const stages: string[] = [];
  const sent: ReadResultReport[] = [];
  let now = at(0);
  let beginLoss: 'before' | 'after' | null = null;
  let reportLoss: 'before' | 'after' | null = null;
  let reads = 0;
  let begins = 0;
  let statuses = 0;
  const beginInput = { actor, jobId: job.id, leaseToken: job.leaseToken, dispatchKey: payload.dispatchKey, grantRevision: payload.grantRevision };
  const ports: PersonalReadPorts = {
    negotiated: true,
    now: () => now,
    journal: {
      async load(id) {
        return structuredClone(journal.get(id) ?? null);
      },
      async compareAndSet(id, revision, next) {
        if ((journal.get(id)?.revision ?? null) !== revision) return false;
        assert.equal(next.revision, (revision ?? 0) + 1);
        assert.equal(next.jobId, id);
        assert.equal(Object.hasOwn(next, 'leaseToken'), false);
        journal.set(id, structuredClone(next));
        stages.push(next.stage);
        return true;
      },
    },
    leaseTokens: {
      async remember(id, token) {
        const ref = 'protected-ref-' + (keys.size + 1);
        keys.set(JSON.stringify([id, ref]), token);
        return ref;
      },
      async get(id, ref) { return keys.get(JSON.stringify([id, ref])) ?? null; },
    },
    transport: {
      async begin(jobId, input) {
        begins++;
        if (beginLoss === 'before') throw new Error('synthetic request loss');
        const result = authorizeReadBegin({ jobId, actor, ...input }, current, now, 'admission-a');
        if (result.kind === 'admit') current.job.admission = result.admission;
        if (beginLoss === 'after') throw new Error('synthetic response loss');
        return result.kind === 'denied' ? result : result.response;
      },
      async status(jobId, input) {
        statuses++;
        return getReadStatus({ jobId, actor, ...input }, current);
      },
      async report(jobId, { leaseToken, ...report }) {
        sent.push(structuredClone(report));
        if (reportLoss === 'before') throw new Error('synthetic request loss');
        const result = classifyReadReceipt({ actor, jobId, leaseToken, report }, current, now);
        if (result.kind === 'conflict') return result;
        if (result.kind !== 'replay') current.job.receipt = result.receipt;
        if (reportLoss === 'after') throw new Error('synthetic response loss');
        return getReadStatus({ jobId, actor, leaseToken, dispatchKey: payload.dispatchKey }, current);
      },
    },
    async sharedRoots() { return node.sharedRoots; },
    async read(root, operation, roots) {
      assert.equal(journal.get(job.id)?.stage, 'started');
      assert.equal(root, location.canonicalRoot);
      assert.deepEqual(operation, selection);
      assert.deepEqual(roots, node.sharedRoots);
      reads++;
      return '样例';
    },
  };
  const grantDecision = (decision: 'revoke' | 'expire' | 'deny') => {
    const record = current.authorization.grant!;
    const change = decideReadGrant({ ...record.grant, decision }, record, now);
    assert.ok(change.kind === 'changed');
    current.authorization.grant = change.record;
  };
  return {
    job, current, ports, journal, stages, sent, beginInput, grantDecision,
    readCount: () => reads, beginCount: () => begins, statusCount: () => statuses,
    at: (seconds: number) => { now = at(seconds); },
    loseBegin: (loss: typeof beginLoss) => { beginLoss = loss; },
    loseReport: (loss: typeof reportLoss) => { reportLoss = loss; },
  };
}

type Harness = ReturnType<typeof harness>;

function admit(h: Harness) {
  const result = authorizeReadBegin(h.beginInput, h.current, h.ports.now(), 'admission-a');
  assert.ok(result.kind === 'admit');
  h.current.job.admission = result.admission;
}

function receipt(h: Harness, value = '样例'): ReadResultReport {
  return {
    ok: true, result: { version: 2, dispatchKey: h.job.payload.dispatchKey, grantRevision: 1,
      admissionId: 'admission-a', outcome: { kind: 'ok', value } },
  };
}

function classify(h: Harness, report: unknown) {
  return classifyReadReceipt({ actor, jobId: h.job.id, leaseToken: h.job.leaseToken, report }, h.current, h.ports.now());
}

const unknown = { state: 'unknown' };
const success = { state: 'succeeded', receiptId: 'job-a' };
const failure = { state: 'failed', receiptId: 'job-a' };

test('begin requires the current lease and returns an executable response only for first admission', () => {
  const h = harness();
  const { beginInput: input, current } = h;
  assert.equal(sameReadJobBinding(current.job.binding, { ...current.job.binding }), true);
  assert.equal(sameReadJobBinding(current.job.binding, { ...current.job.binding, grant: {
    ...current.job.binding.grant, selection: { kind: 'branch' },
  } }), false);
  assert.equal(h.job.payload.dispatchKey, JSON.stringify(['personal-read', scope.workspaceId, task.taskId, 'approval-a', 1]));
  for (const invalid of [
    { ...input, leaseToken: 'synthetic-other-lease' }, { ...input, grantRevision: 2 },
    { ...input, dispatchKey: 'wrong-key' }, { ...input, jobId: 'other-job' },
    { ...input, actor: { ...actor, workspaceId: differentScope.workspaceId } },
    { ...input, actor: { ...actor, nodeId: otherNode.nodeId } },
  ]) {
    assert.equal(authorizeReadBegin(invalid, current, at(0), 'admission-a').kind, 'denied');
  }
  assert.deepEqual(authorizeReadBegin(input, current, at(10), 'admission-a'), { kind: 'denied', reasonCode: 'LEASE_INVALID' });
  const result = authorizeReadBegin(input, current, at(0), 'admission-a');
  assert.ok(result.kind === 'admit');
  assert.deepEqual(result.response, { admissionId: 'admission-a', root: location.canonicalRoot, selection, expiresAt: at(60) });
  current.job.admission = result.admission;
  assert.deepEqual(authorizeReadBegin(input, current, at(11), 'second-id'), { kind: 'status', response: unknown });
  assert.equal(canRequeueReadJob(current, at(11)), false);
  current.job.running = true;
  assert.deepEqual(getReadStatus(input, current), { state: 'in_progress' });
});

test('receipts bind the admission and original lease; replay returns metadata even after revoke', () => {
  const h = harness();
  admit(h);
  h.at(12);
  const expected = receipt(h);
  for (const invalid of [
    { ...expected, ok: false },
    { ...expected, result: { ...expected.result, version: 1 } },
    { ...expected, result: { ...expected.result, grantRevision: 2 } },
    { ...expected, result: { ...expected.result, dispatchKey: 'wrong-key' } },
    { ...expected, result: { ...expected.result, admissionId: 'wrong-admission' } },
    { ...expected, ok: false, result: { ...expected.result, outcome: { kind: 'failed', code: 'arbitrary-detail' } } },
  ]) {
    assert.equal(classify(h, invalid).kind, 'conflict');
  }
  const rotatedActor = { ...actor, pairingRevision: 2 };
  assert.equal(classifyReadReceipt({
    actor: rotatedActor, jobId: h.job.id, leaseToken: h.job.leaseToken, report: expected,
  }, h.current, at(12)).kind, 'conflict');
  const fixed = classify(h, expected);
  assert.ok(fixed.kind === 'accept');
  h.current.job.receipt = fixed.receipt;
  assert.equal(checkReadPublication(h.current, at(12)).kind, 'allowed');
  assert.equal(checkReadPublication(h.current, at(60)).kind, 'denied');
  h.grantDecision('revoke');
  assert.deepEqual(classify(h, expected), { kind: 'replay', ...success });
  assert.deepEqual(classify(h, receipt(h, '另一份')), { kind: 'conflict', reasonCode: 'RESULT_CONFLICT' });
  assert.equal(checkReadPublication(h.current, at(12)).kind, 'denied');
});

test('unsafe results and late results after revocation, expiry or pairing change retain only status and digest', () => {
  for (const scenario of ['sensitive', 'too-many-bytes', 'revoke', 'expire', 'pairing', 'unshare']) {
    const h = harness();
    if (scenario === 'sensitive') {
      const old = h.current.job.binding.grant;
      const grant = { ...old, selection: { ...selection, length: 64 } };
      h.current.job.binding.grant = grant;
      h.current.authorization.grant = { grant, status: 'approved' };
    }
    admit(h);
    if (scenario === 'revoke') h.grantDecision('revoke');
    if (scenario === 'expire') h.at(60);
    if (scenario === 'pairing') h.current.authorization.node = { ...node, pairingRevision: 2 };
    if (scenario === 'unshare') h.current.authorization.node = { ...node, sharedRoots: [] };
    const value = scenario === 'sensitive' ? 'password: SYNTHETIC' : scenario === 'too-many-bytes' ? '样例字' : '样例';
    const report = receipt(h, value);
    const result = classify(h, report);
    assert.ok(result.kind === 'withheld', scenario);
    assert.equal(result.receipt.outcome, null);
    assert.equal(result.receipt.state, 'succeeded');
    assert.equal(result.receipt.digest.length, 64);
    h.current.job.receipt = result.receipt;
    assert.deepEqual(classify(h, report), { kind: 'replay', ...success });
    assert.equal(checkReadPublication(h.current, h.ports.now()).kind, 'denied');
  }
});

test('leased entry point uses durable stages and reads only once under concurrent delivery', async () => {
  const h = harness();
  const results = await Promise.all([
    handlePersonalReadJob(h.job, h.ports),
    handlePersonalReadJob(h.job, h.ports),
    handlePersonalReadJob(h.job, h.ports),
  ]);
  assert.ok(results.some((result) => result.state === 'succeeded'));
  assert.deepEqual(h.stages, ['received', 'begin_requested', 'started', 'pending_report', 'acknowledged']);
  assert.equal(h.beginCount(), 1);
  assert.equal(h.readCount(), 1);
  assert.deepEqual(h.current.job.receipt?.outcome, { kind: 'ok', value: '样例' });
  assert.equal(Object.hasOwn(h.journal.get(h.job.id)!, 'report'), false);
  assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), success);
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), success);
  assert.equal(h.sent.length, 1);
});

test('both feature negotiation and a closed job payload are required for dispatch', async () => {
  const h = harness();
  assert.deepEqual(await handlePersonalReadJob(h.job, { ...h.ports, negotiated: false }), { state: 'ignored' });
  for (const invalid of [
    { ...h.job, kind: 'run' },
    { ...h.job, payload: { ...h.job.payload, version: 1 } },
    { ...h.job, payload: { ...h.job.payload, root: location.canonicalRoot } },
    { ...h.job, payload: { ...h.job.payload, command: 'synthetic' } },
  ]) assert.deepEqual(await handlePersonalReadJob(invalid, h.ports), { state: 'ignored' });
  assert.equal(h.beginCount(), 0);
  assert.equal(h.readCount(), 0);
});

test('revocation and expiry before admission prevent local execution and re-lease', async () => {
  for (const decision of ['revoke', 'expire'] as const) {
    const h = harness();
    if (decision === 'expire') {
      h.at(60);
      h.current.job.lease = { token: h.job.leaseToken, active: true, expiresAt: at(70) };
    }
    h.grantDecision(decision);
    assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
    assert.equal(h.current.job.admission, null);
    assert.equal(h.readCount(), 0);
    assert.equal(canRequeueReadJob(h.current, at(70)), false);
  }
});

test('a lost pre-admission request requires status and a newly fenced lease on the same job', async () => {
  const h = harness();
  h.loseBegin('before');
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
  assert.equal(canRequeueReadJob(h.current, at(9)), false);
  assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), { state: 'not_started' });
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), { state: 'not_started' });
  assert.equal(h.beginCount(), 1);
  h.at(10);
  assert.equal(canRequeueReadJob(h.current, at(10)), true);
  const replacement = { ...h.job, leaseToken: 'synthetic-lease-2' };
  h.loseBegin(null);
  assert.deepEqual(await handlePersonalReadJob(replacement, h.ports), unknown);
  // The fake authority atomically replaces the expired token before re-delivery.
  h.current.job.lease = { token: replacement.leaseToken, active: true, expiresAt: at(25) };
  assert.deepEqual(authorizeReadBegin(h.beginInput, h.current, at(10), 'stale'), { kind: 'denied', reasonCode: 'LEASE_INVALID' });
  assert.deepEqual(await handlePersonalReadJob(replacement, h.ports), success);
  assert.equal(h.readCount(), 1);
  assert.equal(h.beginCount(), 2);
  assert.ok(h.statusCount() >= 4);
  assert.equal(h.current.job.binding.dispatchKey, h.job.payload.dispatchKey);
});

test('a lost committed begin stays unknown, including after a missing node log and redelivery', async () => {
  const h = harness();
  h.loseBegin('after');
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
  assert.ok(h.current.job.admission);
  h.loseBegin(null);
  h.at(12);
  assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), unknown);
  assert.equal(canRequeueReadJob(h.current, h.ports.now()), false);
  h.journal.clear();
  assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), unknown);
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
  assert.equal(h.readCount(), 0);
});

test('a crash after the reader started with no saved report never recreates the operation', async () => {
  const h = harness();
  const commit = h.ports.journal.compareAndSet;
  h.ports.journal.compareAndSet = async (id, revision, next) => {
    if (next.stage === 'pending_report') throw new Error('synthetic storage interruption');
    return commit(id, revision, next);
  };
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
  assert.equal(h.journal.get(h.job.id)?.stage, 'started');
  assert.equal(h.sent.length, 0);
  h.current.job.running = true;
  assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), { state: 'in_progress' });
  h.current.job.running = false;
  h.ports.journal.compareAndSet = commit;
  assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), unknown);
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
  assert.equal(h.readCount(), 1);
});

for (const loss of ['before', 'after'] as const) {
  test('result transport loss ' + loss + ' commit only replays the saved report', async () => {
    const h = harness();
    h.loseReport(loss);
    assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
    assert.equal(h.journal.get(h.job.id)?.stage, 'pending_report');
    assert.equal(h.current.job.receipt !== null, loss === 'after');
    h.loseReport(null);
    h.at(12);
    assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), success);
    assert.equal(h.readCount(), 1);
    assert.equal(h.beginCount(), 1);
    assert.deepEqual(h.sent[0], h.sent[1]);
    assert.equal(h.journal.get(h.job.id)?.stage, 'acknowledged');
  });
}

test('a conflicting terminal receipt cannot acknowledge a pending node report', async () => {
  const h = harness();
  h.loseReport('before');
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
  const fixed = classify(h, receipt(h, '另份'));
  assert.ok(fixed.kind === 'accept');
  h.current.job.receipt = fixed.receipt;
  h.loseReport(null);
  assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), unknown);
  assert.equal(h.journal.get(h.job.id)?.stage, 'pending_report');
  assert.equal(h.readCount(), 1);
});

test('revocation after admission allows late reconciliation and suppresses publication', async () => {
  const h = harness();
  const read = h.ports.read;
  h.ports.read = async (...args) => {
    h.grantDecision('revoke');
    return read(...args);
  };
  h.loseReport('before');
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), unknown);
  assert.deepEqual(getReadStatus(h.beginInput, h.current), unknown);
  h.loseReport(null);
  assert.deepEqual(await resumePersonalRead(h.job.id, h.ports), success);
  assert.equal(h.current.job.receipt?.outcome, null);
  assert.equal(h.readCount(), 1);
});

test('local guard rechecks shares, deadline and cancellation immediately before the read', async () => {
  const reshared = harness();
  reshared.ports.sharedRoots = async () => ['/synthetic/shared/samp'];
  assert.deepEqual(await handlePersonalReadJob(reshared.job, reshared.ports), failure);
  assert.equal(reshared.readCount(), 0);
  assert.deepEqual(reshared.sent[0].result.outcome, { kind: 'failed', code: 'LOCAL_SCOPE_CHANGED' });

  const expired = harness();
  expired.ports.sharedRoots = async () => {
    expired.at(60);
    return node.sharedRoots;
  };
  assert.deepEqual(await handlePersonalReadJob(expired.job, expired.ports), failure);
  assert.equal(expired.readCount(), 0);
  assert.deepEqual(expired.sent[0].result.outcome, { kind: 'failed', code: 'GRANT_EXPIRED' });

  const cancelled = harness();
  const controller = new AbortController();
  cancelled.ports.signal = controller.signal;
  controller.abort();
  assert.deepEqual(await handlePersonalReadJob(cancelled.job, cancelled.ports), failure);
  assert.equal(cancelled.readCount(), 0);
  assert.deepEqual(cancelled.sent[0].result.outcome, { kind: 'failed', code: 'CANCELLED' });
});

test('unsafe result cannot enter the pending report or outbound payload', async () => {
  for (const value of ['token: x', '样例字', 'x\x00', '\ud800']) {
    const h = harness();
    h.ports.read = async () => value;
    assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), failure);
    assert.deepEqual(h.sent[0].result.outcome, { kind: 'failed', code: 'UNSAFE_RESULT' });
  }
});

test('branch is a separate allowlisted reader operation with a branch-shaped result', async () => {
  const h = harness();
  const grant = { ...h.current.job.binding.grant, selection: { kind: 'branch' as const } };
  h.current.job.binding.grant = grant;
  h.current.authorization.grant = { grant, status: 'approved' };
  h.ports.read = async (root, operation) => {
    assert.equal(root, location.canonicalRoot);
    assert.deepEqual(operation, { kind: 'branch' });
    return 'feature/synthetic';
  };
  assert.deepEqual(await handlePersonalReadJob(h.job, h.ports), success);
  assert.deepEqual(h.current.job.receipt?.outcome, { kind: 'ok', value: 'feature/synthetic' });
  assert.equal(classify(h, receipt(h, 'feature/other')).kind, 'conflict');
});

test('malformed admission, unreadable journal and mismatched redelivery fail closed', async () => {
  const badResponse = harness();
  badResponse.ports.transport.begin = async () => ({
    admissionId: 'admission-a', root: location.canonicalRoot,
    selection: { ...selection, path: '../outside.md' }, expiresAt: at(60),
  });
  assert.deepEqual(await handlePersonalReadJob(badResponse.job, badResponse.ports), unknown);
  assert.equal(badResponse.readCount(), 0);

  const broken = harness();
  broken.ports.journal.load = async () => { throw new Error('synthetic unreadable journal'); };
  assert.deepEqual(await handlePersonalReadJob(broken.job, broken.ports), unknown);
  assert.deepEqual(await resumePersonalRead(broken.job.id, broken.ports), unknown);
  assert.equal(broken.beginCount(), 0);

  const mismatch = harness();
  mismatch.loseBegin('before');
  await handlePersonalReadJob(mismatch.job, mismatch.ports);
  const wrongJob = { ...mismatch.job, payload: { ...mismatch.job.payload, approvalId: 'other' } };
  assert.deepEqual(await handlePersonalReadJob(wrongJob, mismatch.ports), unknown);
  assert.equal(mismatch.beginCount(), 1);
});

test('filesystem journal preserves one fixed read across a lost report and restart', async t => {
  const { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { personalReadFiles } = await import('./journal.js');
  const { executePersonalRead } = await import('../personal-read.js');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'dovun-read-journal-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'fixture-project');
  await mkdir(join(root, '.git'), { recursive: true });
  await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/fixture/read-only\n');
  await writeFile(join(root, 'notes.md'), 'xxxabcdEF');
  assert.equal(await executePersonalRead(root, { kind: 'branch' }, [directory]), 'fixture/read-only');
  const text = { kind: 'text', path: 'notes.md', offset: 3, length: 4 } as const;
  const job = { id: 'fixture-file-job', kind: 'personal_read', payload: personalReadJobPayload(offer().grant),
    leaseToken: 'synthetic-local-lease' };
  let reads = 0;
  let begins = 0;
  let loseResult = true;
  const reports: unknown[] = [];
  const transport: PersonalReadPorts['transport'] = {
    async begin() { begins++; return { admissionId: 'fixture-admission', root, selection: text, expiresAt: at(60) }; },
    async status() { return { state: 'succeeded', receiptId: job.id }; },
    async report(_id, report) {
      reports.push(report);
      if (loseResult) throw new Error('Synthetic response lost after commit');
      return { state: 'succeeded', receiptId: job.id };
    },
  };
  const ports = (files = personalReadFiles(directory)): PersonalReadPorts => ({
    ...files, negotiated: true, now: () => at(1), transport, sharedRoots: async () => [directory],
    async read(...args) { reads++; return executePersonalRead(args[0], args[1], args[2]); },
  });
  const first = personalReadFiles(directory);
  await handlePersonalReadJob(job, ports(first));
  assert.equal((await first.journal.load(job.id))?.stage, 'pending_report');
  assert.equal(reads, 1);
  loseResult = false;
  const restarted = personalReadFiles(directory);
  assert.deepEqual(await restarted.pending(), [job.id]);
  assert.deepEqual(await resumePersonalRead(job.id, ports(restarted)), { state: 'succeeded', receiptId: job.id });
  assert.equal(begins, 1);
  assert.equal(reads, 1);
  assert.deepEqual(reports[0], reports[1]);
  assert.equal((reports[0] as ReadResultReport).result.outcome.kind, 'ok');
  assert.deepEqual((reports[0] as ReadResultReport).result.outcome, { kind: 'ok', value: 'abcd' });
  assert.deepEqual(await restarted.pending(), []);
  const log = join(directory, 'jobs', 'personal-read-v2', job.id);
  for (const filename of await readdir(log)) {
    assert.ok(filename.endsWith('.json'));
    const body = await readFile(join(log, filename), 'utf8');
    assert.ok(!body.includes('abcd') && !body.includes(job.leaseToken));
  }
});
