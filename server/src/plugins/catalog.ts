import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';

const problems = {
  PLUGIN_DENIED: { status: 403, message: '当前工作区或助手没有这项授权' },
  PLUGIN_CHANGED: { status: 409, message: '连接或工具已变化，请重新审查授权' },
  PLUGIN_CONFIG: { status: 400, message: '外部服务目录配置无效' },
  PLUGIN_CREDENTIAL: { status: 409, message: '服务端尚未配置这个账号的有效凭据' },
  PLUGIN_REMOTE: { status: 502, message: '外部服务暂不可用或返回了无效结果' },
  PLUGIN_ARGUMENTS: { status: 400, message: '工具参数不在已批准的范围内' },
  PLUGIN_CONFLICT: { status: 409, message: '操作已变化，请刷新工作台' },
  PLUGIN_LIMIT: { status: 413, message: '外部服务结果超过大小限制' },
};
export function denied(code: keyof typeof problems = 'PLUGIN_DENIED', status = problems[code].status): never {
  throw new DomainError(code, problems[code].message, status);
}
export function digest(value: unknown): string {
  const canonical = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(canonical)
      : item && typeof item === 'object'
        ? Object.fromEntries(
            Object.entries(item)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, canonical(v)]),
          )
        : item;
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const field = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/)
  .refine((v) => !['constructor', 'prototype'].includes(v));
const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const path = z
  .string()
  .max(160)
  .refine((v) => v.split('.').every((p) => field.safeParse(p).success));
const artifactShape = {
  artifactsField: field,
  artifactId: field,
  artifactName: field,
  artifactMime: field,
  artifactVersion: field,
  openBase: z.string().url().optional(),
};
const job = z
  .object({
    idField: field,
    argument: field,
    statusTool: toolName,
    resultTool: toolName,
    cancelTool: toolName.optional(),
    stateField: field,
    completed: z.string(),
    failed: z.string(),
    cancelled: z.string(),
    working: z.array(z.string()).min(1),
    ...artifactShape,
  })
  .strict()
  .or(z.object(artifactShape).strict());
const policy = z
  .object({
    kind: z.enum(['metadata', 'content', 'generate']),
    inputs: z.array(field).max(32),
    requiredInputs: z.array(field).max(32).default([]),
    fixed: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
    fields: z.array(path).max(32).default([]),
    text: z.boolean().default(false),
    job: job.optional(),
  })
  .strict()
  .refine((p) => p.requiredInputs.every((k) => p.inputs.includes(k)))
  .refine((p) => (p.kind === 'generate') === Boolean(p.job) && (!p.text || p.kind === 'content'));
const definition = z
  .object({
    id: identifier,
    label: z.string().min(1).max(100),
    endpoint: z.string().url(),
    accounts: z.record(identifier, z.string().regex(/^DOVUN_PLUGIN_TOKEN_[A-Z0-9_]+$/)),
    tools: z.record(toolName, policy),
    resources: z
      .array(z.object({ uri: z.string().min(1).max(1000), mime: z.string().min(1).max(120) }).strict())
      .max(64)
      .default([]),
  })
  .strict();
export type Definition = z.infer<typeof definition>;
export const resourceTool = (uri: string) => 'resource:' + digest(uri);
export type Policy = z.infer<typeof policy>;
export const googleDrive = {
  id: 'google-drive',
  label: 'Google Drive',
  endpoint: 'https://drivemcp.googleapis.com/mcp/v1',
  accounts: { default: 'DOVUN_PLUGIN_TOKEN_GOOGLE_DRIVE' },
  tools: {
    search_files: {
      kind: 'metadata',
      inputs: ['query', 'pageToken', 'pageSize'],
      requiredInputs: ['query'],
      fixed: { excludeContentSnippets: true },
      fields: ['files.id', 'files.title', 'files.mimeType', 'files.modifiedTime', 'nextPageToken'],
    },
    read_file_content: {
      kind: 'content',
      inputs: ['fileId'],
      requiredInputs: ['fileId'],
      fixed: { includeComments: false },
      fields: ['title', 'fileContent', 'textFormattingNotSupported'],
    },
  },
};
// The workbench accepts a literal filename fragment, not Drive's query language.
export function outboundArguments(provider: string, tool: string, raw: Record<string, unknown>) {
  if (provider !== googleDrive.id || tool !== 'search_files') return raw;
  const title = typeof raw.query === 'string' ? raw.query.trim() : '';
  if (!title || title.length > 300 || /[\u0000-\u001f\u007f]/u.test(title)) denied('PLUGIN_ARGUMENTS');
  const literal = title.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return { ...raw, query: "title contains '" + literal + "'", excludeContentSnippets: true };
}

export function httpsEndpoint(raw: string) {
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.hostname.includes('.') ||
    /^(?:[\d.]+|\[)/.test(url.hostname) ||
    /\.(?:localhost|local|internal)\.?$/i.test(url.hostname)
  )
    denied('PLUGIN_CONFIG', 400);
  return url;
}
export function catalog(): Definition[] {
  try {
    const extra: unknown = JSON.parse(process.env.DOVUN_PLUGIN_CATALOG || '[]');
    if (!Array.isArray(extra)) denied('PLUGIN_CONFIG', 400);
    const defs = z
      .array(definition)
      .max(64)
      .parse([googleDrive, ...extra]);
    if (new Set(defs.map((d) => d.id)).size !== defs.length) denied('PLUGIN_CONFIG', 400);
    const credentialRefs = defs.flatMap((d) => Object.values(d.accounts));
    if (new Set(credentialRefs).size !== credentialRefs.length) denied('PLUGIN_CONFIG', 400);
    for (const d of defs) {
      httpsEndpoint(d.endpoint);
      for (const resource of d.resources) {
        const uri = new URL(resource.uri);
        if (
          !uri.protocol ||
          ['file:', 'data:', 'javascript:', 'http:', 'ftp:', 'blob:'].includes(uri.protocol) ||
          uri.username ||
          uri.search ||
          uri.hash ||
          uri.password
        )
          denied('PLUGIN_CONFIG', 400);
        if (uri.protocol === 'https:') httpsEndpoint(resource.uri);
        d.tools[resourceTool(resource.uri)] = {
          kind: 'content',
          inputs: [],
          requiredInputs: [],
          fixed: {},
          fields: ['uri', 'mimeType', 'text'],
          text: false,
        };
      }
      for (const p of Object.values(d.tools)) if (p.job?.openBase) httpsEndpoint(p.job.openBase);
    }
    return defs;
  } catch {
    return denied('PLUGIN_CONFIG', 400);
  }
}
export function binding(provider: string, account: string) {
  const def = catalog().find((d) => d.id === provider);
  if (!def || !Object.hasOwn(def.accounts, account)) denied();
  const token = process.env[def.accounts[account]];
  if (!token || !/^[!-~]{1,8192}$/.test(token)) denied('PLUGIN_CREDENTIAL', 409);
  return { def, token, stamp: digest([def, account, token]) };
}
