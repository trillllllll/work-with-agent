import { posix } from 'node:path';
import {
  PERSONAL_READ_V2, beforeDeadline, hasFields, isRevision, isSharedProject, parseReadSelection, sameSelection, timeMs,
  type Selection,
} from './rules.js';

export type Scope = { ownerId: string; workspaceId: string; timelineId: string };
export type ReadTaskRef = { scope: Scope; taskId: string; originSeq: number };
export type ReadNodeActor = Pick<Scope, 'ownerId' | 'workspaceId'> & { nodeId: string; pairingRevision: number };
export type ReadNode = ReadNodeActor & {
  name: string;
  paired: boolean;
  personalRead?: string;
  accepts: readonly string[];
  onlineUntil: string | null;
  sharedRoots: readonly string[];
};
export type LocationKind = 'personal_directory' | 'project_location' | 'harness_directory';
export type ReadLocation = {
  scope: Scope;
  nodeId: string;
  locationKind: LocationKind;
  locationId: string;
  canonicalRoot: string;
  name: string;
  verified: boolean;
};
export type ReadCatalog = { nodes: readonly ReadNode[]; locations: readonly ReadLocation[] };
export type ReadCandidate = ReadLocation & { pairingRevision: number; computer: string };
export type DiscoverReadInput = {
  scope: Scope;
  selection: unknown;
  target: { kind: 'project'; name: string; device?: string | null; question?: string }
    | { kind: 'location'; nodeId: string; locationId: string; projectPath?: string };
};

export type ReadDiscovery =
  | { kind: 'none'; reasonCode: 'INVALID_SELECTION' | 'NO_PAIRING' | 'NO_ELIGIBLE_LOCATION' }
  | { kind: 'offline'; candidates: ReadCandidate[]; selection: Selection }
  | { kind: 'choose'; candidates: ReadCandidate[]; selection: Selection; expiresAt: string }
  | { kind: 'offered'; candidate: ReadCandidate; selection: Selection };

export type ReadGrantV2 = ReadTaskRef & {
  approvalId: string;
  grantRevision: number;
  nodeId: string;
  pairingRevision: number;
  locationKind: LocationKind;
  locationId: string;
  canonicalRoot: string;
  selection: Selection;
  expiresAt: string;
};
export type ReadGrantRecord = { grant: ReadGrantV2; status: 'offered' | 'approved' | 'denied' | 'revoked' | 'expired' };
export type ReadAuthorization = {
  /** The worker or route checked the current checkpoint action and schedule/coordinator fences. */
  task: (ReadTaskRef & { canAct: boolean }) | null;
  grant: ReadGrantRecord | null;
  node: ReadNode | null;
  location: ReadLocation | null;
};
export type ReadDenialCode =
  | 'BINDING_MISMATCH' | 'INVALID_SELECTION' | 'CHOICE_EXPIRED' | 'CANDIDATE_CHANGED'
  | 'PAIRING_CHANGED' | 'CAPABILITY_UNAVAILABLE' | 'LOCATION_CHANGED' | 'SHARED_ROOT_CHANGED'
  | 'DEVICE_OFFLINE' | 'TASK_INACTIVE' | 'GRANT_PENDING' | 'GRANT_DENIED'
  | 'GRANT_REVOKED' | 'GRANT_EXPIRED' | 'LEASE_INVALID';
export type ReadDenial = { kind: 'denied'; reasonCode: ReadDenialCode };
export type ReadGrantCheck = { kind: 'allowed' } | ReadDenial;

const deadline = (now: string) => new Date(timeMs(now) + 60_000).toISOString();
const normalizeName = (name: string) => name.normalize('NFKC').trim().toLowerCase();
export const deny = (reasonCode: ReadDenialCode): ReadDenial => ({ kind: 'denied', reasonCode });

export function sameScope(a: Scope, b: Scope) {
  return a.ownerId === b.ownerId && a.workspaceId === b.workspaceId && a.timelineId === b.timelineId;
}

export function sameTask(a: ReadTaskRef, b: ReadTaskRef) {
  return a.taskId === b.taskId && a.originSeq === b.originSeq && sameScope(a.scope, b.scope);
}

export function belongsTo(node: Pick<ReadNodeActor, 'ownerId' | 'workspaceId'>, scope: Scope) {
  return node.ownerId === scope.ownerId && node.workspaceId === scope.workspaceId;
}

export function readNodeOnline(node: ReadNode, now: string) {
  return node.onlineUntil !== null && beforeDeadline(now, node.onlineUntil);
}

function supportsRead(node: ReadNode) {
  return node.personalRead === PERSONAL_READ_V2 && node.accepts.includes(PERSONAL_READ_V2);
}

function sameLocation(a: Pick<ReadLocation, 'scope' | 'nodeId' | 'locationKind' | 'locationId' | 'canonicalRoot'>, b: typeof a) {
  return sameScope(a.scope, b.scope) && a.nodeId === b.nodeId && a.locationKind === b.locationKind
    && a.locationId === b.locationId && a.canonicalRoot === b.canonicalRoot;
}

function validLocation(location: ReadLocation, node: ReadNode) {
  return location.verified && location.nodeId === node.nodeId
    && belongsTo(node, location.scope) && isSharedProject(location.canonicalRoot, node.sharedRoots);
}

export function discoverReadTarget(input: DiscoverReadInput, catalog: ReadCatalog, now: string): ReadDiscovery {
  const selection = parseReadSelection(input.selection);
  if (!selection) return { kind: 'none', reasonCode: 'INVALID_SELECTION' };
  const paired = catalog.nodes.filter((node) => belongsTo(node, input.scope) && node.paired && isRevision(node.pairingRevision));
  if (!paired.length) return { kind: 'none', reasonCode: 'NO_PAIRING' };
  const nodes = new Map(paired.filter(supportsRead).map((node) => [node.nodeId, node]));
  const target = input.target;
  // Compare the user's original words with real node names, including ineligible nodes.
  // A provider omitting a named Windows computer must not broaden a request to any paired Mac.
  const question = target.kind === 'project' && target.question ? normalizeName(target.question) : '';
  const mentioned = question && target.kind === 'project' ? catalog.nodes.map(node => normalizeName(node.name))
    .filter(name => name && name !== normalizeName(target.name) && !/^(?:mac|macos|苹果电脑)$/i.test(name) && question.includes(name)) : [];
  const namedDevices = mentioned.filter(name => !mentioned.some(other => other !== name && other.includes(name)));
  const seen = new Set<string>();
  const online: ReadCandidate[] = [];
  const offline: ReadCandidate[] = [];
  for (const location of catalog.locations) {
    if (!sameScope(location.scope, input.scope)) continue;
    const matches = target.kind === 'location'
      ? location.nodeId === target.nodeId && location.locationId === target.locationId
        && (target.projectPath === undefined || target.projectPath === location.canonicalRoot)
      : [location.name, posix.basename(location.canonicalRoot)].some((name) =>
        normalizeName(name) !== '' && normalizeName(name) === normalizeName(target.name));
    const node = nodes.get(location.nodeId);
    if (!matches || !node || !validLocation(location, node)) continue;
    if (namedDevices.length && !namedDevices.includes(normalizeName(node.name))) continue;
    if (target.kind === 'project' && target.device && !/^(?:mac|macos|苹果电脑)$/i.test(target.device)
      && normalizeName(node.name) !== normalizeName(target.device)) continue;
    // Browser references carry no location kind. A conflicting reference cannot be selected.
    if (catalog.locations.some((other) => sameScope(other.scope, location.scope)
      && other.nodeId === location.nodeId && other.locationId === location.locationId
      && !sameLocation(other, location))) continue;
    const key = JSON.stringify([node.nodeId, location.canonicalRoot]);
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = { ...location, scope: { ...location.scope }, pairingRevision: node.pairingRevision, computer: node.name };
    (readNodeOnline(node, now) ? online : offline).push(candidate);
  }
  if (online.length === 1) return { kind: 'offered', candidate: online[0], selection };
  if (online.length) return { kind: 'choose', candidates: online, selection, expiresAt: deadline(now) };
  if (offline.length) return { kind: 'offline', candidates: offline, selection };
  return { kind: 'none', reasonCode: 'NO_ELIGIBLE_LOCATION' };
}

export type ReadChoiceWait = ReadTaskRef & Extract<ReadDiscovery, { kind: 'choose' }> & { waitId: string };
export type ReadChoice = { nodeId: string; locationId: string } | { cancel: true };

export function chooseReadTarget(
  input: ReadTaskRef & { waitId: string; choice: ReadChoice },
  wait: ReadChoiceWait,
  now: string,
): Extract<ReadDiscovery, { kind: 'offered' }> | ReadDenial | { kind: 'cancelled' } {
  if (!sameTask(input, wait) || input.waitId !== wait.waitId) return deny('BINDING_MISMATCH');
  if (!beforeDeadline(now, wait.expiresAt)) return deny('CHOICE_EXPIRED');
  const choice: unknown = input.choice;
  if (hasFields(choice, 'cancel') && choice.cancel === true) return { kind: 'cancelled' };
  if (!hasFields(choice, 'nodeId', 'locationId')) return deny('CANDIDATE_CHANGED');
  const candidate = wait.candidates.find((item) => item.nodeId === choice.nodeId && item.locationId === choice.locationId);
  return candidate ? { kind: 'offered', candidate, selection: wait.selection } : deny('CANDIDATE_CHANGED');
}

export function offerReadGrant(
  input: ReadTaskRef & { approvalId: string; grantRevision: number; candidate: ReadCandidate; selection: unknown },
  catalog: ReadCatalog,
  now: string,
): { kind: 'offered'; record: ReadGrantRecord } | ReadDenial {
  const { candidate } = input;
  const selection = parseReadSelection(input.selection);
  if (!selection) return deny('INVALID_SELECTION');
  if (!sameScope(input.scope, candidate.scope) || !input.approvalId
    || !isRevision(input.grantRevision) || !isRevision(input.originSeq)) return deny('BINDING_MISMATCH');
  const node = catalog.nodes.find((item) => item.nodeId === candidate.nodeId && belongsTo(item, input.scope));
  const location = catalog.locations.find((item) => sameLocation(item, candidate));
  if (!node?.paired || !isRevision(node.pairingRevision) || node.pairingRevision !== candidate.pairingRevision) {
    return deny('PAIRING_CHANGED');
  }
  if (!supportsRead(node)) return deny('CAPABILITY_UNAVAILABLE');
  if (!location?.verified) return deny('LOCATION_CHANGED');
  if (!validLocation(location, node)) return deny('SHARED_ROOT_CHANGED');
  if (!readNodeOnline(node, now)) return deny('DEVICE_OFFLINE');
  return {
    kind: 'offered',
    record: {
      status: 'offered',
      grant: {
        scope: { ...input.scope }, taskId: input.taskId, originSeq: input.originSeq,
        approvalId: input.approvalId, grantRevision: input.grantRevision,
        nodeId: node.nodeId, pairingRevision: node.pairingRevision,
        locationKind: location.locationKind, locationId: location.locationId, canonicalRoot: location.canonicalRoot,
        selection, expiresAt: deadline(now),
      },
    },
  };
}

export type ReadDecision = ReadTaskRef & {
  approvalId: string; grantRevision: number; decision: 'approve' | 'deny' | 'revoke' | 'expire';
};

export function decideReadGrant(input: ReadDecision, current: ReadGrantRecord, now: string):
  | { kind: 'changed'; record: ReadGrantRecord }
  | (ReadDenial & { record?: ReadGrantRecord }) {
  const { grant, status } = current;
  if (!sameTask(input, grant) || input.approvalId !== grant.approvalId
    || input.grantRevision !== grant.grantRevision) return deny('BINDING_MISMATCH');
  const change = (next: ReadGrantRecord['status'], bump = false): ReadGrantRecord => ({
    status: next, grant: { ...grant, grantRevision: grant.grantRevision + Number(bump) },
  });
  if (input.decision === 'revoke' && ['offered', 'approved', 'expired'].includes(status)) {
    return { kind: 'changed', record: change('revoked', true) };
  }
  if (status === 'revoked') return deny('GRANT_REVOKED');
  if (status === 'denied') return deny('GRANT_DENIED');
  if (status === 'expired') return deny('GRANT_EXPIRED');
  const expired = !beforeDeadline(now, grant.expiresAt);
  if (input.decision === 'expire') return expired
    ? { kind: 'changed', record: change('expired', true) } : deny('BINDING_MISMATCH');
  if (expired) return { ...deny('GRANT_EXPIRED'), record: change('expired', true) };
  if (status !== 'offered' || (input.decision !== 'approve' && input.decision !== 'deny')) {
    return deny('BINDING_MISMATCH');
  }
  return { kind: 'changed', record: change(input.decision === 'approve' ? 'approved' : 'denied') };
}

function sameGrantIdentity(a: ReadGrantV2, b: ReadGrantV2) {
  return sameTask(a, b) && a.approvalId === b.approvalId && a.pairingRevision === b.pairingRevision
    && sameLocation(a, b) && a.expiresAt === b.expiresAt && sameSelection(a.selection, b.selection);
}

export function sameReadGrant(a: ReadGrantV2, b: ReadGrantV2) {
  return a.grantRevision === b.grantRevision && sameGrantIdentity(a, b);
}

function checkCurrentBinding(input: ReadGrantV2, current: ReadAuthorization): ReadGrantCheck {
  if (!current.task || !sameTask(input, current.task) || !current.grant || !sameGrantIdentity(input, current.grant.grant)) {
    return deny('BINDING_MISMATCH');
  }
  const { node, location } = current;
  if (!node?.paired || node.nodeId !== input.nodeId || !belongsTo(node, input.scope)
    || node.pairingRevision !== input.pairingRevision) return deny('PAIRING_CHANGED');
  if (!location?.verified || !sameLocation(location, input)) return deny('LOCATION_CHANGED');
  if (!isSharedProject(input.canonicalRoot, node.sharedRoots)) return deny('SHARED_ROOT_CHANGED');
  return { kind: 'allowed' };
}

export function checkReadGrant(input: ReadGrantV2, current: ReadAuthorization, now: string): ReadGrantCheck {
  const binding = checkCurrentBinding(input, current);
  if (binding.kind === 'denied') return binding;
  const record = current.grant!;
  if (record.status === 'revoked') return deny('GRANT_REVOKED');
  if (record.status === 'expired' || !beforeDeadline(now, input.expiresAt)) return deny('GRANT_EXPIRED');
  if (record.grant.grantRevision !== input.grantRevision) return deny('BINDING_MISMATCH');
  if (record.status === 'offered') return deny('GRANT_PENDING');
  if (record.status === 'denied') return deny('GRANT_DENIED');
  if (record.status !== 'approved') return deny('BINDING_MISMATCH');
  if (!current.task!.canAct) return deny('TASK_INACTIVE');
  if (!supportsRead(current.node!)) return deny('CAPABILITY_UNAVAILABLE');
  return { kind: 'allowed' };
}

/** For a result already published while authorized. Deadline expiry preserves history. */
export function checkPublishedReadGrant(input: ReadGrantV2, current: ReadAuthorization): ReadGrantCheck {
  const binding = checkCurrentBinding(input, current);
  if (binding.kind === 'denied') return binding;
  const { grant, status } = current.grant!;
  if (status === 'revoked') return deny('GRANT_REVOKED');
  if ((status === 'approved' && grant.grantRevision === input.grantRevision)
    || (status === 'expired' && grant.grantRevision === input.grantRevision + 1)) return { kind: 'allowed' };
  return deny('BINDING_MISMATCH');
}
