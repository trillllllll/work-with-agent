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
  return typeof message.reasoning_content === 'string' && /\S/.test(message.reasoning_content)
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

function prepareToolReplay(messages: ModelMessage[], scope: ReasoningReplayScope) {
  const lastUser = messages.map(message => message.role).lastIndexOf('user');
  const out: ModelMessage[] = [];
  let disableThinking = false;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== 'assistant' || !message.tool_calls?.length || hasReplayableReasoning(message, scope)) {
      out.push(message);
      continue;
    }
    const callIds = new Set(message.tool_calls.map((call) => call.id));
    const results: ModelMessage[] = [];
    let next = index + 1;
    while (next < messages.length) {
      const result = messages[next];
      if (result.role !== 'tool' || !result.tool_call_id || !callIds.has(result.tool_call_id)) break;
      results.push(result);
      next += 1;
    }
    if (index <= lastUser) {
      // The user has since sent another message. Keep the legacy history note.
      const content = [assistantText(message), ...results.map(toolResultNote)].filter(Boolean).join('\n\n');
      if (content) out.push({ role: 'assistant', content });
    } else if (results.length) {
      // The current request still depends on these results. Keep the native
      // tool data boundary, including after resume or a subsequent tool call.
      // In a partial snapshot only replay calls with an observed result.
      const resultIds = new Set(results.map(result => result.tool_call_id));
      const tool_calls = message.tool_calls.filter(call => resultIds.has(call.id));
      out.push({ ...message, tool_calls }, ...results);
      disableThinking = true;
    }
    // An unfinished active call without reasoning or results stays in the
    // snapshot. Omitting it from the request avoids an assistant prefix.
    index = next - 1;
  }
  return { messages: out, disableThinking };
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
 * Replay only reasoning owned by this route, model and identity. On the
 * official route, a missing link in the active tool chain selects non-thinking
 * tool calls (https://api-docs.deepseek.com/guides/tool_calls/). Derive the
 * mode from the snapshot each time so resumes and further calls agree. After
 * a new user message the old link is folded and the default mode applies.
 */
export function prepareReplayForUpstream(
  messages: ModelMessage[],
  options: { includeTools: boolean; baseUrl: string; model?: string; identityId?: string; subscriptionScope?: string },
) {
  const route = options.includeTools ? options.subscriptionScope ?? officialReasoningRoute(options.baseUrl) : undefined;
  const scope: ReasoningReplayScope | undefined = route && options.model && options.identityId
    ? { route, model: options.model, identityId: options.identityId }
    : undefined;
  if (!scope) return { messages: messages.map(message => toUpstream(message, false)) };
  const replay = prepareToolReplay(messages, scope);
  // Kimi's thinking models require the original reasoning on tool calls.
  // https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
  if (options.subscriptionScope && replay.disableThinking) {
    throw Object.assign(new Error('Kimi Code 工具回合缺少原始推理记录，请重新发送消息'), { code: 'KIMI_TOOL_PROTOCOL' });
  }
  return {
    messages: replay.messages.map(message => toUpstream(message, hasReplayableReasoning(message, scope))),
    ...(replay.disableThinking ? { thinking: { type: 'disabled' as const } } : {}),
  };
}
