import type { ModelMessage } from '../agent.js';

/**
 * DeepSeek thinking mode + tools replay contract.
 *
 * Evidence (https://api-docs.deepseek.com/guides/thinking_mode/):
 * "If the request carries the tools parameter: the reasoning_content of all
 * previous turns should be passed back to the API ... even for turns where the
 * model did not perform a tool call. If your code does not correctly pass back
 * reasoning_content, the API will return a 400 error."
 * The tool-call section repeats that the assistant message must keep
 * `content`, `reasoning_content` and `tool_calls` together, and its example
 * keeps the previous turn's reasoning after a new user message.
 *
 * Only the official endpoint is recognized. The documented chat models
 * (`deepseek-flash`, `deepseek-v4-pro`, and the legacy `deepseek-v4-flash`
 * alias) share `https://api.deepseek.com`, and thinking mode is enabled by
 * default, so the host is the stable boundary; model names drift with aliases.
 * A gateway, relay or mirror may forward the same model but is not proven to
 * implement the same contract, and reasoning is private chain-of-thought that
 * must not travel to an unrelated route. Model names never widen this
 * allowlist: `deepseek-flash` served by a custom gateway stays on the
 * conservative side. Adding another host requires evidence for that exact
 * route, not just a similar model name.
 */
const REASONING_REPLAY_HOSTS: ReadonlySet<string> = new Set(['api.deepseek.com']);

/** The normalized scope a stored reasoning value belongs to. */
export type ReasoningReplayScope = { route: string; model: string; identityId: string };

/** Official route origin (for example `https://api.deepseek.com`) or undefined. */
export function officialReasoningRoute(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    // The documented endpoint is HTTPS. Plain HTTP would put private reasoning
    // on the wire without transport protection, so it is not treated as known.
    if (url.protocol !== 'https:') return undefined;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return REASONING_REPLAY_HOSTS.has(host) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

export function isReasoningReplayRoute(baseUrl: string): boolean {
  return officialReasoningRoute(baseUrl) !== undefined;
}

/** A tool-call turn needs non-empty reasoning; an empty string is not a
 * faithful record and is never sent as the model's reasoning. The value must
 * also belong to the exact route, model and assistant identity in use. */
function hasReplayableReasoning(message: ModelMessage, scope: ReasoningReplayScope) {
  return typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0
    && message.reasoning_route === scope.route
    && message.reasoning_model === scope.model
    && message.reasoning_identity === scope.identityId;
}

const NOTE_PREFIX = '（此前的工具记录，未重新执行）';
function assistantText(message: ModelMessage) {
  if (typeof message.content === 'string') return message.content.trim();
  if (Array.isArray(message.content)) return message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n').trim();
  return '';
}

/** Keeps the tool result exactly as it was stored/sent (already projected by
 * the context budget, with its own retrieval handle). Folding adds a label but
 * never clips the value a second time. */
function toolResultNote(message: ModelMessage) {
  const raw = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
  let name = 'tool';
  try {
    const parsed = JSON.parse(raw) as { toolName?: unknown };
    if (typeof parsed?.toolName === 'string' && parsed.toolName) name = parsed.toolName;
  } catch { /* legacy plain-text tool rows keep the generic label */ }
  return `工具 ${name} 结果${NOTE_PREFIX}：\n${raw}`;
}

/**
 * Turns whose reasoning was not captured for this exact scope (older runs,
 * other providers/models/identities, or a response that returned none) cannot
 * be replayed faithfully. Sending the assistant tool_calls without reasoning
 * is a guaranteed HTTP 400 on the official route; an empty reasoning_content
 * is a fabrication and is also forbidden. Fold each such call together with
 * the results that directly follow it into one assistant text record: the
 * facts and the dialog survive, the tool call is not re-executed, and no
 * unknown field is invented.
 */
export function foldUnreplayableToolTurns(messages: ModelMessage[], scope: ReasoningReplayScope): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== 'assistant' || !message.tool_calls?.length || hasReplayableReasoning(message, scope)) {
      out.push(message);
      continue;
    }
    const callIds = new Set(message.tool_calls.map((call) => call.id));
    const notes: string[] = [];
    let next = index + 1;
    while (next < messages.length) {
      const result = messages[next];
      if (result.role !== 'tool' || !result.tool_call_id || !callIds.has(result.tool_call_id)) break;
      notes.push(toolResultNote(result));
      next += 1;
    }
    const content = [assistantText(message), ...notes].filter(Boolean).join('\n\n');
    // No answer text and no results: nothing semantic is lost by dropping it.
    if (content) out.push({ role: 'assistant', content });
    index = next - 1;
  }
  return out;
}

const PRIVATE_FIELDS = ['reasoning_content', 'reasoning_route', 'reasoning_model', 'reasoning_identity'] as const;

/** Wire shape for one message: only the provider's own reasoning field is
 * allowed through, and only when the current scope matched it. */
function toUpstream(message: ModelMessage, includeReasoning: boolean): ModelMessage {
  if (!PRIVATE_FIELDS.some((field) => field in message)) return message;
  const { reasoning_content, reasoning_route: _route, reasoning_model: _model, reasoning_identity: _identity, ...rest } = message;
  return includeReasoning && typeof reasoning_content === 'string' && reasoning_content.length > 0
    ? { ...rest, reasoning_content }
    : rest;
}

/**
 * Shapes the outgoing message list for one route and model.
 *
 * - Official DeepSeek + tools with a matching route/model/identity: keep the
 *   captured reasoning verbatim and fold only the turns that cannot provide it.
 * - Every other route, model or identity (and any request without tools):
 *   strip the private replay field and its provenance. It is never sent
 *   unconditionally to another model, identity or gateway.
 */
export function prepareMessagesForUpstream(
  messages: ModelMessage[],
  options: { includeTools: boolean; baseUrl: string; model?: string; identityId?: string },
): ModelMessage[] {
  const route = options.includeTools ? officialReasoningRoute(options.baseUrl) : undefined;
  const scope: ReasoningReplayScope | undefined = route && options.model && options.identityId
    ? { route, model: options.model, identityId: options.identityId }
    : undefined;
  const folded = scope ? foldUnreplayableToolTurns(messages, scope) : messages;
  return folded.map((message) => toUpstream(message, Boolean(scope) && hasReplayableReasoning(message, scope!)));
}
