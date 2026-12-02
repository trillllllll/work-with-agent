import { randomBytes } from 'node:crypto';
import { MODEL_CALL_ID_PATTERN } from '../domain/assistant-failure.js';
import { classifyKimiLimit, type KimiLimit } from '../domain/kimi-code.js';

/**
 * Structured diagnostics for the model HTTP boundary.
 *
 * One JSON line per model call phase, written through the existing console
 * outlet (container stdout/stderr). Records carry identifiers, timings, status
 * and a structural summary of the request only. They never contain message
 * text, system prompts, tool arguments or results, attachments, raw upstream
 * bodies, free-form upstream messages, URLs or credentials.
 */

export const MODEL_LOG_TAG = '[model-http]';

/** Correlation context for one model call. `callId` is filled in by the adapter.
 * The `reasoning*` fields tell the run loop which private replay scope the
 * response belongs to. They are not logged. */
export type ModelCallTrace = {
  runId?: string;
  round?: number;
  purpose?: string;
  callId?: string;
  reasoningReplay?: boolean;
  reasoningRoute?: string;
  reasoningModel?: string;
};

export const isModelCallId = (value: unknown): value is string => typeof value === 'string' && MODEL_CALL_ID_PATTERN.test(value);
export const newModelCallId = () => `mc_${randomBytes(8).toString('hex')}`;

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_PARAM = /^(?:(?:model|stream|stream_options(?:\.include_usage)?|tool_choice|temperature|max_tokens|max_completion_tokens|response_format(?:\.type)?|reasoning_effort|input)|messages(?:\[\d{1,6}\]|\.\d{1,6})?(?:\.(?:role|content|name|tool_call_id|reasoning_content|tool_calls)(?:(?:\[\d{1,6}\]|\.\d{1,6})\.(?:id|type|function(?:\.(?:name|arguments))?))?)?|tools(?:\[\d{1,6}\]|\.\d{1,6})?(?:\.(?:type|function(?:\.(?:name|description|parameters|strict))?))?)$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9_.:-]{6,128}$/;
const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PURPOSE = /^[a-z_]{1,32}$/;
const SAFE_MODEL = /^[A-Za-z0-9_.:/@-]{1,96}$/;

/** Response headers that providers and gateways use for their own request ID. */
const REQUEST_ID_HEADERS = ['x-request-id', 'request-id', 'x-oneapi-request-id', 'x-amzn-requestid', 'x-ms-request-id', 'apim-request-id', 'cf-ray'] as const;

export const ERROR_BODY_LIMIT = 16 * 1024;
const ERROR_BODY_READ_TIMEOUT_MS = 1_000;
const UPSTREAM_ERROR_TAGS = new Set([
  'invalid_request', 'invalid_request_error', 'invalid_value', 'invalid_type', 'missing_required_parameter',
  'unsupported_parameter', 'unsupported_value', 'invalid_api_key', 'authentication_error', 'permission_error',
  'insufficient_quota', 'rate_limit_error', 'rate_limit_exceeded', 'model_not_found', 'context_length_exceeded',
  'content_filter', 'content_policy_violation', 'request_too_large', 'server_error', 'internal_error',
  'api_error', 'overloaded_error', 'not_found', 'not_found_error', 'billing_error', 'bad_request',
  'tool_use_mismatch', 'invalid_tool_calls', 'invalid_tools',
]);
const CREDENTIAL_LIKE = /(?:^|[:.])(?:sk[-_]|Bearer[-_]|gh[pousr]_|github_pat_|AKIA|ASIA|xox[baprs]-|eyJ[A-Za-z0-9_-]{8,}\.)/i;
const ROLE_SEQUENCE_LIMIT = 48;

const safe = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value) ? value : undefined;
const safeTag = (value: unknown) => typeof value === 'string' && UPSTREAM_ERROR_TAGS.has(value) ? value : undefined;
const safeCode = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 1e6 ? String(value) : safeTag(value);

export function upstreamRequestId(headers: Headers) {
  for (const name of REQUEST_ID_HEADERS) {
    const value = safe(headers.get(name)?.trim(), SAFE_REQUEST_ID);
    if (value && !CREDENTIAL_LIKE.test(value)) return { header: name, value };
  }
  return undefined;
}

export type SafeUpstreamError = { bodyState: 'json' | 'not_json' | 'too_large' | 'empty' | 'unreadable'; code?: string; type?: string; param?: string; kimiLimit?: KimiLimit };

/** Reads at most ERROR_BODY_LIMIT bytes and keeps only whitelisted identifier fields. */
export async function readSafeUpstreamError(response: Response, provider?: 'kimi-code'): Promise<SafeUpstreamError> {
  if (!response.body) return { bodyState: 'empty' };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ERROR_BODY_READ_TIMEOUT_MS); });
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), expired]);
      if (!chunk) { void reader.cancel().catch(() => undefined); return { bodyState: 'unreadable' }; }
      const { value, done } = chunk;
      if (done) break;
      size += value.byteLength;
      if (size > ERROR_BODY_LIMIT) { void reader.cancel().catch(() => undefined); return { bodyState: 'too_large' }; }
      chunks.push(value);
    }
  } catch { return { bodyState: 'unreadable' }; } finally { clearTimeout(timer); }
  if (!size) return { bodyState: 'empty' };
  let parsed: unknown;
  const text = Buffer.concat(chunks).toString('utf8');
  const kimi429 = provider === 'kimi-code' && response.status === 429;
  try { parsed = JSON.parse(text); } catch {
    const kimiLimit = kimi429 ? classifyKimiLimit(text) : undefined;
    return { bodyState: 'not_json', ...(kimiLimit && { kimiLimit }) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { bodyState: 'not_json' };
  const root = parsed as Record<string, unknown>;
  // Recognized formats: OpenAI-compatible `{ error: { type, code, param } }`,
  // Anthropic-style `{ type: 'error', error: { type } }`, and gateways that put
  // `{ code, type }` at the top level. Never expose free-form provider messages.
  const nested = root.error && typeof root.error === 'object' && !Array.isArray(root.error) ? root.error as Record<string, unknown> : undefined;
  const source = nested ?? root;
  const code = safeCode(source.code);
  const type = safeTag(source.type);
  const param = safe(source.param, SAFE_PARAM);
  const kimiLimit = kimi429 ? classifyKimiLimit(source.message, code, type) : undefined;
  return { bodyState: 'json', ...(code ? { code } : {}), ...(type ? { type } : {}), ...(param ? { param } : {}), ...(kimiLimit && { kimiLimit }) };
}

type SummaryMessage = { role: string; content: unknown; tool_calls?: Array<{ id?: string }>; tool_call_id?: string };

const ROLE_CODE: Record<string, string> = { system: 's', user: 'u', assistant: 'a', tool: 't' };

/** Shape of the request only: counts, ordering and pairing, never values. */
export function summarizeRequest(messages: SummaryMessage[], toolDefinitionCount: number, requestBytes: number) {
  const roles = messages.map((message) => ROLE_CODE[message.role] ?? '?');
  const open = new Set<string>();
  let toolCalls = 0;
  let toolResults = 0;
  let orphanToolResults = 0;
  let imageParts = 0;
  let toolResultOutOfOrder = false;
  for (const [index, message] of messages.entries()) {
    if (Array.isArray(message.content)) imageParts += message.content.filter((part) => (part as { type?: unknown })?.type === 'image_url').length;
    if (message.role === 'assistant') for (const call of message.tool_calls ?? []) { toolCalls += 1; if (call.id) open.add(call.id); }
    if (message.role === 'tool') {
      toolResults += 1;
      if (!message.tool_call_id || !open.delete(message.tool_call_id)) orphanToolResults += 1;
      const previous = messages[index - 1]?.role;
      if (previous !== 'assistant' && previous !== 'tool') toolResultOutOfOrder = true;
    }
  }
  return {
    messageCount: messages.length,
    roleSequence: roles.length > ROLE_SEQUENCE_LIMIT ? `${roles.slice(0, ROLE_SEQUENCE_LIMIT / 2).join('')}…${roles.slice(-ROLE_SEQUENCE_LIMIT / 2).join('')}` : roles.join(''),
    toolCalls,
    toolResults,
    unansweredToolCalls: open.size,
    orphanToolResults,
    toolResultOutOfOrder,
    imageParts,
    toolDefinitions: toolDefinitionCount,
    requestBytes,
  };
}

export type ModelCallRecord = {
  callId: string;
  phase: 'http_error' | 'network_error' | 'aborted' | 'completed' | 'stream_error';
  trace?: ModelCallTrace;
  model?: string;
  stream?: boolean;
  startedAt: string;
  durationMs: number;
  status?: number;
  upstreamRequestId?: { header: string; value: string };
  upstreamError?: SafeUpstreamError;
  request?: ReturnType<typeof summarizeRequest>;
  errorName?: string;
  errorCode?: string;
  result?: { toolCalls?: number; textChars?: number; inputTokens?: number; outputTokens?: number };
};

function sanitize(record: ModelCallRecord) {
  const runId = safe(record.trace?.runId, SAFE_RUN_ID);
  const round = typeof record.trace?.round === 'number' && Number.isInteger(record.trace.round) ? record.trace.round : undefined;
  const purpose = safe(record.trace?.purpose, SAFE_PURPOSE);
  return {
    event: 'model_call',
    callId: record.callId,
    phase: record.phase,
    ...(runId ? { runId } : {}),
    ...(round !== undefined ? { round } : {}),
    ...(purpose ? { purpose } : {}),
    ...(safe(record.model, SAFE_MODEL) && !CREDENTIAL_LIKE.test(record.model!) ? { model: record.model } : {}),
    ...(record.stream !== undefined ? { stream: record.stream } : {}),
    startedAt: record.startedAt,
    durationMs: Math.max(0, Math.round(record.durationMs)),
    ...(record.status !== undefined ? { status: record.status } : {}),
    ...(record.upstreamRequestId ? { upstreamRequestId: record.upstreamRequestId } : {}),
    ...(record.upstreamError ? { upstreamError: record.upstreamError } : {}),
    ...(record.request ? { request: record.request } : {}),
    ...(safe(record.errorName, SAFE_TOKEN) ? { errorName: record.errorName } : {}),
    ...(safe(record.errorCode, SAFE_TOKEN) ? { errorCode: record.errorCode } : {}),
    ...(record.result ? { result: record.result } : {}),
  };
}

/** Never throws: a logging failure must not mask the model error or break the run. */
export function logModelCall(record: ModelCallRecord) {
  try {
    const line = `${MODEL_LOG_TAG} ${JSON.stringify(sanitize(record))}`;
    if (record.phase === 'completed' || record.phase === 'aborted') console.info(line);
    else console.warn(line);
  } catch { /* diagnostics are best effort */ }
}

export function errorCodeOf(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined;
}
