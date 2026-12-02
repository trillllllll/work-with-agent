import { posix } from 'node:path';
import type { Selection } from '../../node-agent/personal-read.js';

export type { Selection };
export const PERSONAL_READ_V2 = 'personal_project_read_v2';
export const PERSONAL_READ_HEADER = 'X-Dovun-Personal-Read';

export function hasFields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function timeMs(value: string): number {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ? Date.parse(value) : NaN;
}

export function beforeDeadline(now: string, deadline: string): boolean {
  return timeMs(now) < timeMs(deadline);
}

// The Mac port receives canonical paths from the directory verifier. Never normalize
// an unverified path into a valid binding, and compare shared roots by path segment.
function isCanonicalPath(path: string) {
  return typeof path === 'string' && posix.isAbsolute(path) && !path.startsWith('//')
    && !/[\\\x00-\x1f\x7f]/.test(path) && posix.normalize(path) === path
    && (path === '/' || !path.endsWith('/'));
}

const sensitiveDirectory = /^(?:\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.config|\.git|credentials?|secrets?|keychains?)$/i;

export function isSharedProject(root: string, sharedRoots: readonly string[]): boolean {
  return root !== '/' && isCanonicalPath(root)
    && !root.split('/').some((part) => sensitiveDirectory.test(part))
    && sharedRoots.some((shared) => isCanonicalPath(shared) && (
      root === shared || root.startsWith(shared === '/' ? '/' : shared + '/')
    ));
}

/** Same operation shape as V1, with the Mac path allowlist checked before approval as well. */
export function parseReadSelection(input: unknown): Selection | null {
  if (hasFields(input, 'kind') && input.kind === 'branch') return { kind: 'branch' };
  if (!hasFields(input, 'kind', 'path', 'offset', 'length') || input.kind !== 'text') return null;
  const { path, offset, length } = input;
  if (typeof path !== 'string' || !path || path.length > 512
    || !['.md', '.txt'].includes(posix.extname(path).toLowerCase())
    || path.split('/').some((part) => !part || part.startsWith('.')
      || /[:\\\x00-\x1f\x7f]|credential|secret|private|password|token|密钥|私密/i.test(part))
    || typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 262144
    || typeof length !== 'number' || !Number.isInteger(length) || length < 1 || length > 4096) return null;
  return { kind: 'text', path, offset, length };
}

export function sameSelection(left: unknown, right: unknown): boolean {
  const a = parseReadSelection(left);
  const b = parseReadSelection(right);
  return a !== null && b !== null && (a.kind === 'branch' ? b.kind === 'branch'
    : b.kind === 'text' && a.path === b.path && a.offset === b.offset && a.length === b.length);
}

export const readFailureCodes = [
  'READ_FAILED', 'LOCAL_SCOPE_CHANGED', 'GRANT_EXPIRED', 'UNSAFE_RESULT', 'CANCELLED',
] as const;
export type ReadFailureCode = (typeof readFailureCodes)[number];
export type ReadOutcome = { kind: 'ok'; value: string } | { kind: 'failed'; code: ReadFailureCode };

export function parseReadOutcome(input: unknown): ReadOutcome | null {
  if (hasFields(input, 'kind', 'value') && input.kind === 'ok' && typeof input.value === 'string'
    && input.value.length <= 4096) return { kind: 'ok', value: input.value };
  if (hasFields(input, 'kind', 'code') && input.kind === 'failed'
    && readFailureCodes.some((code) => code === input.code)) {
    return { kind: 'failed', code: input.code as ReadFailureCode };
  }
  return null;
}

const sensitiveContent = /-----BEGIN [^\r\n]*PRIVATE KEY-----|(?:password|passwd|credential|secret|api[_ -]?key|token|authorization|密钥|密码)["']?\s*[:=]|\bBearer\s+\S+/i;

export function safeReadOutcome(outcome: ReadOutcome, selection: Selection): boolean {
  if (outcome.kind === 'failed') return readFailureCodes.includes(outcome.code);
  const { value } = outcome;
  const limit = selection.kind === 'branch' ? 1024 : selection.length;
  if (!value || Buffer.byteLength(value, 'utf8') > limit || sensitiveContent.test(value)
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uD800-\uDFFF]/u.test(value)) return false;
  if (selection.kind === 'text' || value === 'HEAD (detached)') return true;
  return !/[\s~^:?*\[\\]|\.\.|@\{|\.$/.test(value)
    && value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}
