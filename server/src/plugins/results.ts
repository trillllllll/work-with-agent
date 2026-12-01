import { denied, type Policy } from './catalog.js';

type RecordValue = Record<string, unknown>;
const object = (v: unknown): v is RecordValue => Boolean(v && typeof v === 'object' && !Array.isArray(v));
export function remoteData(result: RecordValue): unknown {
  if (result.isError) denied('PLUGIN_REMOTE', 502);
  if (result.structuredContent !== undefined) return result.structuredContent;
  const blocks = Array.isArray(result.content) ? result.content : [];
  if (blocks.length !== 1 || blocks[0]?.type !== 'text' || typeof blocks[0].text !== 'string')
    denied('PLUGIN_REMOTE', 502);
  try {
    const decoded: unknown = JSON.parse(blocks[0].text);
    return object(decoded) || Array.isArray(decoded) ? decoded : blocks[0].text;
  } catch {
    return blocks[0].text;
  }
}
// Only configured scalar leaves survive. A selected object never grants its entire subtree.
export function project(data: unknown, policy: Policy): unknown {
  if (policy.text && typeof data === 'string') return data.slice(0, 8000);
  function pick(value: unknown, paths: string[][]): unknown {
    if (Array.isArray(value)) return value.slice(0, 100).map((row) => pick(row, paths));
    if (!object(value)) {
      if (!paths.some((p) => !p.length)) return undefined;
      return typeof value === 'string' ? value.slice(0, 8000) : value;
    }
    const result: RecordValue = {};
    for (const key of new Set(paths.map((p) => p[0]).filter(Boolean))) {
      if (!Object.hasOwn(value, key)) continue;
      result[key] = pick(
        value[key],
        paths.filter((p) => p[0] === key).map((p) => p.slice(1)),
      );
    }
    return result;
  }
  const result = pick(
    data,
    policy.fields.map((p) => p.split('.')),
  );
  if (JSON.stringify(result ?? {}).length > 64000) denied('PLUGIN_LIMIT', 413);
  return result ?? {};
}
export function jobField(data: unknown, key: string): string {
  if (!object(data) || typeof data[key] !== 'string' || !data[key] || (data[key] as string).length > 200)
    denied('PLUGIN_REMOTE', 502);
  return data[key] as string;
}
export function artifactList(data: unknown, spec: NonNullable<Policy['job']>) {
  const rows = object(data) ? data[spec.artifactsField] : null;
  if (!Array.isArray(rows) || !rows.length || rows.length > 64) denied('PLUGIN_REMOTE', 502);
  return rows.map((row) => {
    const id = jobField(row, spec.artifactId);
    if (!/^[\w-]{1,160}$/.test(id)) denied('PLUGIN_REMOTE', 502);
    // Only the operator's fixed route and an opaque path segment can become a link.
    const open = spec.openBase ? new URL(id, new URL(spec.openBase.replace(/\/?$/, '/'))).href : undefined;
    return {
      id,
      name: jobField(row, spec.artifactName),
      mime: jobField(row, spec.artifactMime),
      version: jobField(row, spec.artifactVersion),
      open,
    };
  });
}
