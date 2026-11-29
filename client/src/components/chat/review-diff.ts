import type { AppReviewEntity, AppReviewField } from '../../../../server/src/domain/task-batch-types.js';
import type { ReviewCardState } from '@/chat.js';

/**
 * Pure model behind the review diff card. It only re-arranges the AppReview the server already
 * produced: no field is invented, and the tense of every label follows the card's API state.
 */

export type DiffOp = 'create' | 'update' | 'delete' | 'restore' | 'archive' | 'retire';
/** will = proposal not applied yet; done = API reports executed; not = rejected/failed (atomic, nothing applied); plain = state unknown. */
export type DiffTone = 'will' | 'done' | 'not' | 'plain';
export type ValueKind = 'value' | 'unset' | 'cleared';
export type DiffNode = { entity: AppReviewEntity; op: DiffOp; fields: AppReviewField[]; children: DiffNode[] };

const knownOps = new Set<DiffOp>(['create', 'update', 'delete', 'restore', 'archive', 'retire']);
const longKeys = new Set(['description', 'resultSummary', 'content', 'instructions', 'detail', 'draftSummary', 'goal', 'evidence']);
const scheduleKeys = new Set(['scheduledStart', 'scheduledEnd']);
const LONG_CHARS = 40;

export function opOf(entity: AppReviewEntity): DiffOp {
  return knownOps.has(entity.operation as DiffOp) ? entity.operation as DiffOp : 'update';
}

export function toneOf(state: ReviewCardState): DiffTone {
  if (state === 'pending' || state === 'approving' || state === 'rejecting') return 'will';
  if (state === 'executed') return 'done';
  if (state === 'rejected' || state === 'failed') return 'not';
  return 'plain';
}

/** null means the field has no value; an empty string or list means it is (or becomes) cleared. */
export function valueKind(value: unknown): ValueKind {
  if (value === null || value === undefined) return 'unset';
  if (value === '' || (Array.isArray(value) && value.length === 0)) return 'cleared';
  return 'value';
}

export function isLongField(field: AppReviewField) {
  if (longKeys.has(field.key)) return true;
  return Array.from(field.beforeText).length > LONG_CHARS || Array.from(field.afterText).length > LONG_CHARS;
}

/** Common prefix/suffix stay plain; only the changed middle is marked. Works on code points. */
export function textSegments(before: string, after: string) {
  const left = Array.from(before);
  const right = Array.from(after);
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let end = 0;
  while (end < left.length - start && end < right.length - start && left[left.length - 1 - end] === right[right.length - 1 - end]) end++;
  return {
    prefix: left.slice(0, start).join(''),
    was: left.slice(start, left.length - end).join(''),
    now: right.slice(start, right.length - end).join(''),
    suffix: left.slice(left.length - end).join(''),
  };
}

export function scheduleText(key: string, value: unknown, fallback: string) {
  if (!scheduleKeys.has(key) || typeof value !== 'string') return fallback;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(value);
  return match ? `${match[1]} ${match[2]}` : fallback;
}

function afterParentOf(entity: AppReviewEntity) {
  const field = entity.fields.find((item) => item.key === 'parentId');
  if (field) return typeof field.after === 'string' && field.after ? field.after : null;
  return null;
}

/**
 * Tasks nest under the task their proposed parentId points at, when that task is in the same review.
 * Every entity appears exactly once. Unknown parents (unchanged tasks are not in the review) stay at the root.
 */
export function diffTree(entities: AppReviewEntity[]): DiffNode[] {
  const tasks = new Map(entities.filter((entity) => entity.entityType === 'task').map((entity) => [entity.entityId, entity]));
  const parentOf = new Map<string, string>();
  for (const entity of tasks.values()) {
    if (opOf(entity) === 'delete') continue;
    const parent = afterParentOf(entity);
    if (!parent || parent === entity.entityId) continue;
    const target = tasks.get(parent);
    if (!target || opOf(target) === 'delete') continue;
    parentOf.set(entity.entityId, parent);
  }
  // Break cycles defensively: walk up; if we come back to the start, detach.
  for (const id of [...parentOf.keys()]) {
    const seen = new Set([id]);
    let cursor = parentOf.get(id);
    while (cursor) {
      if (seen.has(cursor)) { parentOf.delete(id); break; }
      seen.add(cursor);
      cursor = parentOf.get(cursor);
    }
  }
  const nodes = new Map<AppReviewEntity, DiffNode>();
  for (const entity of entities) {
    const op = opOf(entity);
    const nested = entity.entityType === 'task' && parentOf.has(entity.entityId);
    const fields = entity.fields.filter((field) => {
      if (field.key === 'deletedAt' && (op === 'delete' || op === 'restore')) return false;
      if (field.key === 'archivedAt' && op === 'archive') return false;
      if (field.key === 'sortOrder') return false;
      // A new child placed under its parent: the position already says it.
      if (field.key === 'parentId' && nested && op === 'create') return false;
      return true;
    });
    nodes.set(entity, { entity, op, fields, children: [] });
  }
  const roots: DiffNode[] = [];
  for (const entity of entities) {
    const node = nodes.get(entity)!;
    const parent = entity.entityType === 'task' ? parentOf.get(entity.entityId) : undefined;
    const host = parent ? nodes.get(tasks.get(parent)!) : undefined;
    if (host) host.children.push(node);
    else roots.push(node);
  }
  return roots;
}

export function flatten(nodes: DiffNode[]): DiffNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

export function diffCounts(entities: AppReviewEntity[]) {
  const counts = { create: 0, update: 0, delete: 0, other: 0, fields: 0 };
  for (const entity of entities) {
    const op = opOf(entity);
    if (op === 'create') counts.create++;
    else if (op === 'update') { counts.update++; counts.fields += entity.fields.filter((field) => field.key !== 'sortOrder').length; }
    else if (op === 'delete') counts.delete++;
    else counts.other++;
  }
  return counts;
}

/** Resolve a reference id to a title from the same review; otherwise null so the caller says "existing". */
export function referenceTitle(entities: AppReviewEntity[], id: unknown, side: 'before' | 'after') {
  if (typeof id !== 'string' || !id) return null;
  const entity = entities.find((item) => item.entityId === id);
  if (!entity) return null;
  const title = side === 'before' ? entity.titleBefore ?? entity.titleAfter : entity.titleAfter ?? entity.titleBefore;
  return title ? { title, created: opOf(entity) === 'create' } : null;
}
