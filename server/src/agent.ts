import { readIntentResponse, type IntentRequest } from './personal/chat-intent.js';
import { mermaidHasContent } from './shared/mermaid-policy.js';
import { recordStudyProgress } from './agent/study-progress.js';
import { readAssistantReasoning, type AssistantReasoning } from './domain/assistant-reasoning.js';
import { requireLiveLearningMap } from './application/learning.js';
import { parseMessageBlocks, projectBlocks } from './agent/content-blocks.js';
import type { ChatContextV2, ChatContextV3 } from './agent/chat-context.js';
import type { AssistantSource } from './agent/assistant-sources.js';
import { createHash } from 'node:crypto';
import { ToolService, type ToolResult } from './application/tool-registry.js';
import type { ToolCall } from './application/workspace.js';
import { ApprovalService } from './application/approval.js';
import { ChangeService, TaskService } from './application/workspace.js';
import { SettingsService, type ModelConfig } from './application/settings.js';
import { ContextService, ConversationService } from './application/conversation.js';
import { CommandService, canonical } from './application/commands.js';
import { assertGenericModelTarget, assertKimiCodeProfile } from './domain/kimi-code.js';
import { ownerActor, serverVersion, type Actor } from './application/security.js';
import { checkKnowledgeScope } from './application/knowledge.js';
import { appendAutoMemoryAssistant, beginAutoMemoryTurn, completeAutoMemoryTurn, failAutoMemoryTurn } from './application/auto-memory-chat.js';
import { prisma } from './infrastructure/prisma.js';
import { DomainError } from './domain/task.js';
import { readStoredApproval, type TaskBatchPreview } from './domain/task-batch-types.js';
import { approveTaskBatch, prepareTaskBatch, rejectTaskBatch, taskBatchCommitError } from './application/chat-task-batch.js';
import { builtinToolDefinitions } from './agent/capabilities.js';
import { approveAppChanges, readEnvelope, rejectAppChanges, repreviewApproval, undoPreview, type DecisionInput } from './agent/decision.js';
import { activeRunView, streamChatRun, resumeRun, runEvents, runView, scheduleRun, startRunScheduler, stopRun, type ModelStream } from './agent/runs.js';
import { approvalView } from './agent/views.js';
import { mergeModelUsage, readOpenAIUsage, type ModelUsage, type ModelUsageFrame } from './agent/model-usage.js';
import { prepareReplayForUpstream, officialReasoningRoute } from './agent/reasoning-replay.js';
import { assistantFailure } from './agent/assistant-failure.js';
import { approvalsForPage, approvalsForWindow, citationRunIds, encodeHistoryCursor, HISTORY_PAGE_DEFAULT, readHistoryFrom, readHistoryTail, toolRowsPairedOutside, type HistoryCursor } from './agent/conversation-history.js';
import { errorCodeOf, logModelCall, newModelCallId, readSafeUpstreamError, summarizeRequest, upstreamRequestId, type ModelCallRecord, type ModelCallTrace, type SafeUpstreamError } from './agent/model-diagnostics.js';

export type { ModelUsage } from './agent/model-usage.js';

export type PageContext = { topicId?: string | null; taskId?: string | null; page?: string | null };
export type ChatEvent = {
  citationSources?: AssistantSource[];
  reasoning?: Omit<AssistantReasoning, 'text'>;
  contextStats?: import('./agent/context-stats.js').ContextStats;
  context?: ChatContextV2 | ChatContextV3;
  sources?: AssistantSource[];
  type: 'reasoning_delta' | 'reasoning_end' | 'context_stats' | 'block_start' | 'block_delta' | 'block_source_delta' | 'block_chart_preview' | 'block_commit' | 'block_error' | 'user_context' | 'sources' | 'message_start' | 'message_delta' | 'message_end' | 'tool_call' | 'tool_result' | 'approval_required' | 'approval_resolved' | 'run_state' | 'external_prompt' | 'error' | 'done';
  conversationId?: string;
  messageId?: string;
  delta?: string;
  message?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  approvalId?: string;
  result?: ToolResult;
  code?: string;
  toolCallId?: string;
  preview?: TaskBatchPreview;
  runId?: string;
  seq?: number;
  state?: string;
  pauseReason?: string | null;
  blockId?: string;
  previewAvailable?: boolean;
  renderMode?: 'fragments';
  previewSpec?: import('./agent/content-blocks.js').ChartSpec;
  revision?: number;
  index?: number;
  blockType?: import('./agent/content-blocks.js').ContentBlock['type'];
  block?: import('./agent/content-blocks.js').ContentBlock;
  studySupport?: 'hint' | 'solution';
  offset?: number;
  compatibilityProjection?: boolean;
  status?: 'completed' | 'failed';
  part?: unknown;
  review?: unknown;
  proposalId?: string;
  proposalRevision?: number;
  previewHash?: string;
  /** Model call diagnostic ID (`mc_…`) for failures; matches the server log. */
  diagnosticId?: string;
};
export type ModelContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
/**
 * `reasoning_content` is the provider's full chain-of-thought for this
 * assistant turn. It lives only in the private run snapshot and the private
 * replay store, never in the conversation message, API payloads, exports or
 * diagnostics. The `reasoning_*` provenance fields bind the value to the exact
 * route, model and identity that produced it; the adapter only forwards it on a
 * matching provider and profile (see agent/reasoning-replay.ts). A missing
 * field means it was not captured.
 */
export type ModelMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ModelContentPart[] | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
  reasoning_route?: string;
  reasoning_model?: string;
  reasoning_identity?: string;
};

function serializeToolCalls(calls: ToolCall[]) {
  return JSON.stringify(calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } })));
}
export type ModelToolDelta = { index: number; id: string; name: string; argumentsDelta: string };
export type ModelDelta = { reasoning?: string; text?: string; toolCalls?: ToolCall[]; toolDelta?: ModelToolDelta; usage?: ModelUsageFrame };
export type ModelToolDefinition = { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } };

const modelError = (message: string, code = 'MODEL_ERROR') => Object.assign(new Error(message), { code });

function subscriptionHttpError(status: number, limit?: SafeUpstreamError['kimiLimit']) {
  switch (status) {
    case 401: return modelError('Kimi Code HTTP 401 · 套餐密钥无效或已过期', 'KIMI_AUTHENTICATION');
    case 403: return modelError('Kimi Code HTTP 403 · 请核对会员权益、模型和客户端权限', 'KIMI_PERMISSION');
    case 429:
      switch (limit) {
        case 'quota': return modelError('Kimi Code HTTP 429 · 可用额度不足，请在 Kimi 查看额度详情', 'KIMI_QUOTA');
        case 'credit': return modelError('Kimi Code HTTP 429 · 额外用量受限，请在 Kimi 查看详情', 'KIMI_EXTRA_USAGE_LIMIT');
        case 'concurrency': return modelError('Kimi Code HTTP 429 · 已达到并发限制，请等进行中的请求结束', 'KIMI_CONCURRENCY');
        case 'temporary': return modelError('Kimi Code HTTP 429 · 当前请求过多或服务繁忙，请稍后再试', 'KIMI_TEMPORARY_LIMIT');
        default: return modelError('Kimi Code HTTP 429 · 请求受限，具体原因未确认', 'KIMI_LIMIT');
      }
    default: return modelError(`Kimi Code HTTP ${status} · 套餐请求失败`, 'KIMI_HTTP_ERROR');
  }
}

type CallContext = { started: number; base: Pick<ModelCallRecord, 'callId' | 'trace' | 'model' | 'stream' | 'startedAt'>; upstreamRequestId?: ModelCallRecord['upstreamRequestId'] };

/** Attach the model call ID to the original error without replacing it. */
function tagDiagnostic(error: unknown, callId: string) {
  if (error && typeof error === 'object' && !('diagnosticId' in error)) {
    try { Object.assign(error, { diagnosticId: callId }); } catch { /* frozen error: keep it as is */ }
  }
  return error;
}

export class ModelAdapter {
  constructor(private readonly settings = new SettingsService(), private readonly toolDefinitions: () => ModelToolDefinition[] = () => []) {}

  private endpoint(config: ModelConfig) { return `${config.baseUrl.replace(/\/$/, '')}/chat/completions`; }

  private async request(config: ModelConfig, messages: ModelMessage[], includeTools: boolean, stream: boolean, signal: AbortSignal | undefined, tools: ModelToolDefinition[] | undefined, call: CallContext, identityId?: string, subscriptionScope?: string) {
    const toolList = includeTools ? tools ?? this.toolDefinitions() : [];
    // The private replay field is kept only where the route, model and identity
    // require it; every other target receives the same messages without it.
    const replay = prepareReplayForUpstream(messages, { includeTools, baseUrl: config.baseUrl, model: config.model, identityId, subscriptionScope });
    const body = JSON.stringify({ model: config.model, ...replay, ...(includeTools ? { tools: toolList, tool_choice: 'auto' } : {}), stream, ...(stream && !subscriptionScope ? { stream_options: { include_usage: true } } : {}) });
    const failure = (phase: 'http_error' | 'network_error' | 'aborted', extra: Partial<ModelCallRecord>) => logModelCall({
      ...call.base, phase, durationMs: Date.now() - call.started, ...extra,
      ...(phase === 'aborted' ? {} : { request: summarizeRequest(replay.messages, toolList.length, Buffer.byteLength(body)) }),
    });
    let response: Response;
    try {
      response = await fetch(this.endpoint(config), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}`, ...(subscriptionScope ? { 'User-Agent': `Dovun/${serverVersion}` } : {}) },
        ...(subscriptionScope ? { redirect: 'error' as const } : {}),
        signal,
        body,
      });
    } catch (error) {
      failure(signal?.aborted ? 'aborted' : 'network_error', { errorName: error instanceof Error ? error.name : undefined });
      if (subscriptionScope && !signal?.aborted) throw tagDiagnostic(modelError('无法连接 Kimi Code 套餐服务', 'KIMI_NETWORK_ERROR'), call.base.callId);
      throw tagDiagnostic(error, call.base.callId);
    }
    const requestId = upstreamRequestId(response.headers);
    if (requestId && !requestId.value.includes(config.apiKey)) call.upstreamRequestId = requestId;
    if (!response.ok) {
      let upstreamError: SafeUpstreamError | undefined;
      try { upstreamError = await readSafeUpstreamError(response, subscriptionScope ? 'kimi-code' : undefined); } catch { upstreamError = { bodyState: 'unreadable' }; }
      failure('http_error', { status: response.status, upstreamRequestId: call.upstreamRequestId, upstreamError });
      const error = subscriptionScope ? subscriptionHttpError(response.status, upstreamError.kimiLimit) : modelError(`模型服务错误：${response.status}`, 'MODEL_HTTP_ERROR');
      throw Object.assign(error, { upstreamStatus: response.status, diagnosticId: call.base.callId });
    }
    return response;
  }

  private callContext(config: ModelConfig, stream: boolean, trace?: ModelCallTrace): CallContext {
    const callId = newModelCallId();
    // Callers may read the ID back from their trace object, even when the
    // failure happens outside this adapter (e.g. while consuming the stream).
    if (trace) trace.callId = callId;
    const started = Date.now();
    return { started, base: { callId, trace, model: config.model, stream, startedAt: new Date(started).toISOString() } };
  }

  async testConnection(config: ModelConfig) {
    assertGenericModelTarget(config.baseUrl, config.apiKey);
    const call = this.callContext(config, false, { purpose: 'connection_test' });
    const response = await this.request(config, [{ role: 'system', content: '你是连接测试助手。' }, { role: 'user', content: '请回复“连接成功”。' }], false, false, undefined, undefined, call);
    const payload = await response.json().catch(() => null) as any;
    logModelCall({ ...call.base, phase: payload?.choices?.[0] ? 'completed' : 'stream_error', durationMs: Date.now() - call.started, status: response.status, upstreamRequestId: call.upstreamRequestId, ...(payload?.choices?.[0] ? {} : { errorCode: 'MODEL_INVALID_RESPONSE' }) });
    if (!payload?.choices?.[0]) throw modelError('模型服务返回了无效的连接测试结果', 'MODEL_INVALID_RESPONSE');
  }

  async *stream(messages: ModelMessage[], signal?: AbortSignal, includeTools = true, tools?: ModelToolDefinition[], identityId?: string, trace?: ModelCallTrace): AsyncGenerator<ModelDelta> {
    const config = await this.settings.credentials(identityId);
    if (!config) throw modelError('未配置模型服务，请先在设置页填写接口地址、API Key 和模型名称', 'MODEL_NOT_CONFIGURED');
    assertGenericModelTarget(config.baseUrl, config.apiKey);
    yield* this.streamConfig(config, messages, signal, includeTools, tools, identityId, trace);
  }

  async personalTurn() {
    const identityId = 'personal';
    const config = await this.settings.credentials(identityId);
    if (!config) throw modelError('未配置模型服务，请先在设置页填写接口地址、API Key 和模型名称', 'MODEL_NOT_CONFIGURED');
    assertGenericModelTarget(config.baseUrl, config.apiKey);
    // Pack against the same profile that will receive this payload, even if settings change during a run.
    const stream: ModelStream = (messages, signal) => this.streamConfig(config, messages, signal, false, [], identityId);
    const decide: IntentRequest = async (messages, signal) => {
      const call = this.callContext(config, false);
      const response = await this.request(config, messages, false, false, signal, [], call, identityId);
      const decision = await readIntentResponse(response);
      logModelCall({ ...call.base, phase: decision === undefined ? 'stream_error' : 'completed', durationMs: Date.now() - call.started,
        status: response.status, upstreamRequestId: call.upstreamRequestId });
      return decision;
    };
    return { contextWindow: config.contextWindow ?? null, stream, decide };
  }

  async subscriptionTurn(profileId: string, live: AbortSignal) {
    const profile = await this.settings.subscriptionProfile(profileId);
    const stream: ModelStream = (messages, signal, includeTools = true, tools, identityId, trace) => {
      live.throwIfAborted();
      assertKimiCodeProfile(profile);
      return this.streamConfig(profile, messages, signal ? AbortSignal.any([live, signal]) : live, includeTools, tools, identityId, trace, profile.baseUrl + '#' + profile.id);
    };
    return { profileId, signal: live, contextWindow: profile.contextWindow, stream };
  }

  private async *streamConfig(config: ModelConfig, messages: ModelMessage[], signal: AbortSignal | undefined, includeTools: boolean, tools?: ModelToolDefinition[], identityId?: string, trace?: ModelCallTrace, subscriptionScope?: string): AsyncGenerator<ModelDelta> {
    // Capture is gated by the same route/model check as sending, so a snapshot
    // can only ever replay reasoning produced for the target that requires it.
    const reasoningRoute = subscriptionScope ?? officialReasoningRoute(config.baseUrl);
    if (trace) {
      trace.reasoningReplay = includeTools && Boolean(reasoningRoute);
      trace.reasoningRoute = reasoningRoute;
      trace.reasoningModel = config.model;
    }
    const call = this.callContext(config, true, trace);
    const response = await this.request(config, messages, includeTools, true, signal, tools, call, identityId, subscriptionScope);
    const result = { textChars: 0, toolCalls: 0, inputTokens: undefined as number | undefined, outputTokens: undefined as number | undefined };
    let settled = false;
    const finish = (phase: 'completed' | 'stream_error' | 'aborted', error?: unknown) => {
      if (settled) return;
      settled = true;
      logModelCall({ ...call.base, phase, durationMs: Date.now() - call.started, status: response.status, upstreamRequestId: call.upstreamRequestId,
        result: { textChars: result.textChars, toolCalls: result.toolCalls, ...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}), ...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {}) },
        ...(error !== undefined ? { errorName: error instanceof Error ? error.name : undefined, errorCode: errorCodeOf(error) } : {}) });
    };
    try {
      for await (const delta of this.consumeStream(response, config, identityId === 'personal')) {
        if (delta.text) result.textChars += delta.text.length;
        if (delta.toolCalls) result.toolCalls += delta.toolCalls.length;
        if (typeof delta.usage?.inputTokens === 'number') result.inputTokens = delta.usage.inputTokens;
        if (typeof delta.usage?.outputTokens === 'number') result.outputTokens = delta.usage.outputTokens;
        yield delta;
      }
      finish('completed');
    } catch (error) {
      finish(signal?.aborted ? 'aborted' : 'stream_error', error);
      throw tagDiagnostic(error, call.base.callId);
    } finally {
      // The consumer stopped iterating early (its own error, stop or lease loss).
      finish('aborted', Object.assign(new Error('consumer closed'), { name: 'ConsumerClosed' }));
    }
  }

  private async *consumeStream(response: Response, config: ModelConfig, requireEnd = false): AsyncGenerator<ModelDelta> {
    const subscription = config.source === 'kimi-code';
    const invalidSubscriptionStream = () => modelError('Kimi Code 返回的聊天流格式无效', 'KIMI_INVALID_STREAM');
    if (subscription && response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
      await response.body?.cancel();
      throw invalidSubscriptionStream();
    }
    let finished = false;
    if (!response.body) throw modelError('模型服务没有返回流', 'MODEL_EMPTY_STREAM');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
    let receivedEnd = false;
    let emittedToolCalls = false;
    let argumentBytes = 0;
    const emitToolCalls = () => {
      if (emittedToolCalls || !toolCalls.size) return [] as ToolCall[];
      emittedToolCalls = true;
      const calls: ToolCall[] = [];
      for (const [, value] of [...toolCalls.entries()].sort(([left], [right]) => left - right)) {
        if (subscription && (!value.id || !value.name)) throw invalidSubscriptionStream();
        let args: unknown;
        let invalidArguments = false;
        try { args = JSON.parse(value.arguments || '{}'); } catch { invalidArguments = true; }
        if (!args || typeof args !== 'object' || Array.isArray(args)) invalidArguments = true;
        calls.push({ id: value.id, name: value.name, arguments: invalidArguments ? {} : args as Record<string, unknown>, ...(invalidArguments ? { invalidArguments: true } : {}) });
      }
      return calls;
    };
    const consume = async function* (frame: string): AsyncGenerator<ModelDelta> {
      for (const line of frame.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { receivedEnd = true; continue; }
        if (!payload) continue;
        let chunk: any;
        try { chunk = JSON.parse(payload); } catch { throw modelError('模型返回了无效 SSE JSON', 'MODEL_INVALID_STREAM'); }
        if (subscription && (!Array.isArray(chunk?.choices) || chunk.error || chunk.choices.length > 1 || (chunk.choices.length && !chunk.choices[0]?.delta))) throw invalidSubscriptionStream();
        if ((chunk.choices ?? []).some((choice: any) => choice.index !== undefined && choice.index !== 0)) throw modelError('不支持多 choice 交错的回复', 'MODEL_INVALID_STREAM');
        const finish = chunk.choices?.[0]?.finish_reason;
        if (subscription && finish && !['stop', 'tool_calls', 'length', 'content_filter'].includes(finish)) throw invalidSubscriptionStream();
        if (finish) finished = true;
        const delta = chunk.choices?.[0]?.delta;
        if (typeof delta?.reasoning_content === 'string') yield { reasoning: delta.reasoning_content };
        else if (!subscription && typeof delta?.reasoning === 'string') yield { reasoning: delta.reasoning };
        if (typeof delta?.content === 'string') yield { text: delta.content };
        for (const item of delta?.tool_calls ?? []) {
          const index = Number(item.index ?? 0);
          if (!Number.isInteger(index) || index < 0 || index >= 32) throw modelError('工具调用索引超出限制', 'MODEL_INVALID_STREAM');
          argumentBytes += Buffer.byteLength(item.function?.arguments ?? '');
          if (argumentBytes > 512 * 1024) throw modelError('累计工具参数超过大小限制', 'MODEL_INVALID_STREAM');
          const current = toolCalls.get(index) ?? { id: item.id ?? (subscription ? '' : `call_${index}`), name: '', arguments: '' };
          if (item.id) current.id = item.id;
          if (item.function?.name) current.name += item.function.name;
          if (item.function?.arguments) current.arguments += item.function.arguments;
          if (current.arguments.length > 512 * 1024) throw modelError('工具参数超过大小限制', 'MODEL_INVALID_STREAM');
          toolCalls.set(index, current);
          yield { toolDelta: { index, id: current.id, name: current.name, argumentsDelta: item.function?.arguments ?? '' } };
        }
        if (chunk.choices?.[0]?.finish_reason === 'tool_calls') {
          if (subscription && !toolCalls.size) throw invalidSubscriptionStream();
          const calls = emitToolCalls();
          if (calls.length) yield { toolCalls: calls };
        }
        const usage = readOpenAIUsage(chunk, config.model);
        if (usage) yield { usage };
      }
    };
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      if (buffer.length > 1024 * 1024) throw modelError('模型 SSE 帧超过大小限制', 'MODEL_INVALID_STREAM');
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) yield* consume(frame);
      if (done) break;
    }
    if (buffer.trim()) yield* consume(buffer);
    if (requireEnd && !receivedEnd && !finished) throw modelError('回复已中断，已保留收到的内容。', 'MODEL_INVALID_STREAM');
    if (subscription && (!finished || (toolCalls.size && !emittedToolCalls))) throw invalidSubscriptionStream();
    const calls = emitToolCalls();
    if (calls.length) yield { toolCalls: calls };
  }

  async complete(messages: ModelMessage[], signal?: AbortSignal, includeTools = false, tools?: ModelToolDefinition[], identityId?: string) {
    let text = '';
    const toolCalls: ToolCall[] = [];
    let usage: ModelUsage = {};
    let sawUsage = false;
    for await (const delta of this.stream(messages, signal, includeTools, tools, identityId)) {
      text += delta.text ?? '';
      if (delta.toolCalls) toolCalls.push(...delta.toolCalls);
      if (delta.usage) {
        sawUsage = true;
        usage = mergeModelUsage(usage, delta.usage);
      }
    }
    return { text, toolCalls, ...(sawUsage ? { usage } : {}) };
  }
}

export class AgentService {
  private model: ModelAdapter;
  private tools: ToolService;
  private approvals = new ApprovalService();
  private conversations = new ConversationService();
  private tasks = new TaskService();
  private context: ContextService;

  private stopRuns: (() => void) | null = null;

  constructor(model: ModelAdapter | undefined = undefined, tools = new ToolService()) { this.tools = tools; this.model = model ?? new ModelAdapter(new SettingsService(), () => builtinToolDefinitions()); this.context = new ContextService(this.model); }

  private streamModel(messages: ModelMessage[], signal?: AbortSignal, includeTools = true, tools?: ModelToolDefinition[], identityId?: string, trace?: ModelCallTrace) { return this.model.stream(messages, signal, includeTools, tools, identityId, trace); }

  private readonly runStream: ModelStream = (messages, signal, includeTools, tools, identityId, trace) => this.streamModel(messages, signal, includeTools ?? true, tools, identityId, trace);

  async boot() {
    this.stopRuns?.();
    this.stopRuns = startRunScheduler(this.runStream, this.context);
  }

  stopScheduler() { this.stopRuns?.(); this.stopRuns = null; }

  async *chatStream(input: { conversationId?: string; message: string; learningMapId?: string | null; pageContext?: PageContext; context?: unknown; requestKey?: string; identityId?: string; signal?: AbortSignal }, actor?: Actor, selection?: { profileId: string; signal: AbortSignal }): AsyncGenerator<ChatEvent> {
    if (selection && actor?.kind !== 'user') throw new DomainError('KIMI_INTERACTIVE_ONLY', '请直接登录工作区，在助手中使用个人套餐', 409);
    const turn = selection ? await this.model.subscriptionTurn(selection.profileId, selection.signal) : undefined;
    yield* streamChatRun(input, this.runStream, this.context, actor, turn);
  }

  async chat(input: { conversationId?: string; message: string; learningMapId?: string | null; pageContext?: PageContext; context?: unknown; requestKey?: string; identityId?: string; signal?: AbortSignal }) { const events: ChatEvent[] = []; for await (const event of this.chatStream(input)) events.push(event); return { conversationId: events.find((event) => event.conversationId)?.conversationId, events }; }

  async summarize(conversationId: string, text: string, signal?: AbortSignal) {
    try { const result = await this.model.complete([{ role: 'system', content: '请用简短中文说明刚才的任务变更结果，不要调用工具。' }, { role: 'user', content: text }], signal); return result.text || '变更已执行。'; } catch { return undefined; }
  }

  async testConnection(config: ModelConfig) { return this.model.testConnection(config); }

  private async recordResolvedTool(conversationId: string | null | undefined, toolName: string, toolCallId: string | undefined, result: ToolResult) {
    if (!conversationId || !toolCallId) return;
    await this.conversations.addMessage(conversationId, 'tool', JSON.stringify({ toolName, toolCallId, ...result }), 'completed', { toolCallId });
  }

  async approve(approvalId: string, input: DecisionInput = {}): Promise<any> {
    const approval = await this.approvals.get(approvalId); if (!approval) throw Object.assign(new Error('审核记录不存在'), { status: 404 });
    if (approval.toolName.startsWith('execute_')) throw new DomainError('CAPABILITY_REMOVED', '此能力已移出内置 AI', 409);
    const envelope = readEnvelope(approval.result);
    if (envelope) {
      const body = await approveAppChanges(approvalId, input);
      if (body && typeof body === 'object' && (body as { resumed?: boolean }).resumed) scheduleRun(envelope.runId, this.runStream, this.context);
      return { approval: await approvalView(approvalId), run: await runView(envelope.runId), ...(body as object) };
    }
    if (readStoredApproval(approval.result).resultState === 'batch') return approveTaskBatch(approvalId);
    const proposal = approval.result ? JSON.parse(approval.result) : null;
    const toolCallId = typeof proposal?.toolCallId === 'string' ? proposal.toolCallId : undefined;
    if (approval.toolName === 'library' && typeof proposal?.undoChangeId === 'string') {
      if (approval.status !== 'pending') throw Object.assign(new Error('该审核已处理'), { status: 409 });
      const undone = await new ChangeService().undo(proposal.undoChangeId, { source: 'user', actor: ownerActor, conversationId: approval.conversationId ?? undefined, approvalId: approval.id });
      const result: ToolResult = { success: true, data: undone };
      await prismaApprovalComplete(approval.id, result);
      await this.recordResolvedTool(approval.conversationId, approval.toolName, toolCallId, result);
      const assistantMessage = approval.conversationId ? await this.summarize(approval.conversationId, JSON.stringify({ toolName: approval.toolName, result })) : undefined;
      if (assistantMessage && approval.conversationId) await this.conversations.addMessage(approval.conversationId, 'assistant', assistantMessage);
      return { result, assistantMessage, summaryError: !assistantMessage ? '无法生成自动总结' : undefined };
    }
    if (proposal?.proposalId) {
      if (approval.status !== 'pending') throw Object.assign(new Error('该审核已处理'), { status: 409 });
      const applied = await new CommandService().approve(ownerActor, proposal.proposalId, { expectedRevision: proposal.proposalRevision, requestId: `approval:${approval.id}` });
      const results = Array.isArray(applied.results) ? applied.results : [];
      const result: ToolResult = { success: true, data: results.length > 1 ? results[results.length - 1] : results[0] };
      // The Proposal and Receipt commit with the Todo mutation. This compatibility
      // Approval row is recoverable by replaying the same receipt after a crash.
      await prismaApprovalComplete(approval.id, result);
      await this.recordResolvedTool(approval.conversationId, approval.toolName, toolCallId, result);
      const assistantMessage = approval.conversationId ? await this.summarize(approval.conversationId, JSON.stringify({ toolName: approval.toolName, result })) : undefined;
      if (assistantMessage && approval.conversationId) await this.conversations.addMessage(approval.conversationId, 'assistant', assistantMessage);
      return { result, assistantMessage, summaryError: !assistantMessage ? '无法生成自动总结' : undefined };
    }
    throw new DomainError('APPROVAL_REPREVIEW_REQUIRED', '这份历史方案需要先重新生成预览，才能确认', 409);
  }
  async reject(approvalId: string, input: DecisionInput = {}): Promise<any> {
    const approval = await this.approvals.get(approvalId); if (!approval) throw Object.assign(new Error('审核记录不存在'), { status: 404 });
    const envelope = readEnvelope(approval.result);
    if (envelope) {
      const body = await rejectAppChanges(approvalId, input);
      return { approval: await approvalView(approvalId), run: envelope.runId ? await runView(envelope.runId) : null, ...(body as object) };
    }
    if (approval.toolName.startsWith('execute_')) {
      if (approval.status !== 'pending') throw Object.assign(new Error('该审核已处理'), { status: 409 });
      return this.approvals.update(approvalId, 'rejected');
    }
    if (readStoredApproval(approval.result).resultState === 'batch') return rejectTaskBatch(approvalId);
    if (approval.status !== 'pending') throw Object.assign(new Error('该审核已处理'), { status: 409 });
    const proposal = approval.result ? JSON.parse(approval.result) : null;
    if (proposal?.proposalId) await new CommandService().reject(ownerActor, proposal.proposalId, { expectedRevision: proposal.proposalRevision });
    await this.recordResolvedTool(approval.conversationId, approval.toolName, typeof proposal?.toolCallId === 'string' ? proposal.toolCallId : undefined, { success: false, error: '用户拒绝，数据未修改' }); // i18n-ignore: protocol text; the client matches it (userRejectedError)
    return this.approvals.update(approvalId, 'rejected');
  }
  async previewApproval(approvalId: string) { return this.approvals.preview(approvalId); }
  async getRun(runId: string) { const run = await runView(runId); if (!run) throw Object.assign(new Error('请求不存在'), { status: 404 }); return run; }
  async listRunEvents(runId: string, after = 0) { return runEvents(runId, after); }
  async resume(runId: string) { const run = await resumeRun(runId, (messages, signal, includeTools, tools, _identityId, trace) => this.streamModel(messages, signal, includeTools ?? true, tools, undefined, trace), this.context); return runView(run.id); }
  async stop(runId: string) { const run = await stopRun(runId); return runView(run.id); }
  async getApproval(approvalId: string) { const approval = await approvalView(approvalId); if (!approval) throw Object.assign(new Error('审核记录不存在'), { status: 404 }); return { approval, run: approval.runId ? await runView(approval.runId) : null }; }
  async repreview(approvalId: string, input: { requestKey?: string } = {}) { return repreviewApproval(approvalId, input); }
  /** Conversation-level settings: web search, and for the study assistant the topic it is bound to. */
  async updateConversation(conversationId: string, input: { webSearchEnabled?: unknown; learningMapId?: unknown }) {
    if (input?.learningMapId === undefined) return this.setConversationWebSearch(conversationId, input);
    return prisma.$transaction(async tx => {
      const existing = await tx.conversation.findUnique({ where: { id: conversationId }, select: { id: true, identityId: true, webSearchEnabled: true, activeRunId: true } });
      if (!existing) throw Object.assign(new Error('会话不存在'), { status: 404 });
      if (existing.identityId !== 'study') throw new DomainError('INVALID_CONVERSATION_PATCH', '只有学习助手的会话可以绑定学习主题', 400);
      const active = existing.activeRunId ? await tx.agentRun.findUnique({ where: { id: existing.activeRunId }, select: { state: true } }) : null;
      if (active && ['queued', 'running', 'waiting_approval'].includes(active.state) || await tx.approval.count({ where: { conversationId, status: 'pending' } })) throw new DomainError('CONVERSATION_BUSY', '请先处理当前运行或待确认方案，再切换学习主题', 409);
      const learningMapId = await requireLiveLearningMap(input.learningMapId, tx);
      if (input.webSearchEnabled !== undefined && typeof input.webSearchEnabled !== 'boolean') throw new DomainError('INVALID_CONVERSATION_PATCH', 'webSearchEnabled 必须是布尔值', 400);
      const webSearchEnabled = typeof input.webSearchEnabled === 'boolean' ? input.webSearchEnabled : existing.webSearchEnabled;
      await tx.conversation.update({ where: { id: conversationId }, data: { learningMapId, webSearchEnabled, updatedAt: new Date().toISOString() } });
      return { id: conversationId, webSearchEnabled, learningMapId };
    });
  }
  async setConversationWebSearch(conversationId: string, input: { webSearchEnabled?: unknown }) {
    if (typeof input?.webSearchEnabled !== 'boolean') throw new DomainError('INVALID_CONVERSATION_PATCH', 'webSearchEnabled 必须是布尔值', 400);
    const existing = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true } });
    if (!existing) throw Object.assign(new Error('会话不存在'), { status: 404 });
    await prisma.conversation.update({ where: { id: conversationId }, data: { webSearchEnabled: input.webSearchEnabled, updatedAt: new Date().toISOString() } });
    return { id: conversationId, webSearchEnabled: input.webSearchEnabled };
  }
  async activeRun(conversationId: string) { return activeRunView(conversationId); }
  async prepareUndo(approvalId: string) { return undoPreview(approvalId); }
  async requestByKey(requestKey: string) {
    const run = await prisma.agentRun.findUnique({ where: { requestKey }, select: { id: true, conversationId: true, state: true, sourceUserMessageId: true, contextJson: true } });
    if (!run) return null;
    const message = await prisma.message.findUnique({ where: { id: run.sourceUserMessageId }, select: { content: true } });
    const context = JSON.parse(run.contextJson) as { attachments?: Array<{ id: string }> };
    return { id: run.id, conversationId: run.conversationId, state: run.state, message: message?.content || '', attachmentIds: context.attachments?.map((item) => item.id) || [] };
  }
  async conversationList(cursor?: string, identityId?: string, learningMapId?: string) {
    const rows = await prisma.conversation.findMany({
      take: 31, orderBy: learningMapId ? [{ updatedAt: 'desc' }, { id: 'desc' }] : [{ createdAt: 'desc' }, { id: 'desc' }],
      where: identityId || learningMapId ? { ...(identityId ? { identityId } : {}), ...(learningMapId ? { learningMapId } : {}) } : undefined,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, identityId: true, learningMapId: true, createdAt: true, updatedAt: true, messages: { where: { role: 'user' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 1, select: { content: true } } },
    });
    return { items: rows.slice(0, 30).map((row) => ({ id: row.id, identityId: row.identityId, learningMapId: row.learningMapId, createdAt: row.createdAt, updatedAt: row.updatedAt, title: row.messages[0]?.content.slice(0, 100) || '新对话' })), nextCursor: rows.length > 30 ? rows[29].id : null };
  }
  /** A same-origin UI acknowledgement, never a model tool. It cannot alter block content. */
  async acknowledgeBlockPreview(messageId: string, blockId: string, source: string) {
    return prisma.$transaction(async tx => {
      const message = await tx.message.findUnique({ where: { id: messageId } });
      const block = parseMessageBlocks(message?.blocksJson).find(item => item.id === blockId);
      if (!message || !block || block.type !== 'mermaid' || !mermaidHasContent(source) || !block.source?.startsWith(source)) throw new DomainError('INVALID_PREVIEW', '预览不属于这条已接收内容', 409);
      const parts = JSON.parse(message.partsJson || '[]') as Array<{ type: string; runId?: string }>;
      const runId = parts.find(part => part.type === 'assistant_citations')?.runId;
      const run = runId ? await tx.agentRun.findUnique({ where: { id: runId } }) : null;
      if (!run || run.conversationId !== message.conversationId) throw new DomainError('INVALID_PREVIEW', '预览没有对应请求', 409);
      await recordStudyProgress(tx, run, 'block_preview_seen', {});
      return { ok: true };
    });
  }
  async messages(conversationId: string) { return (await this.snapshot(conversationId)).messages; }
  /**
   * Without options this is the full snapshot every existing caller relies on.
   * With `limit` (and optionally `from`, the client's window start) it returns
   * only the latest turns plus `history` for paging back with `history()`.
   */
  snapshot(conversationId: string): ReturnType<AgentService['fullSnapshot']>;
  snapshot(conversationId: string, options: { limit?: number; from?: HistoryCursor }): ReturnType<AgentService['windowSnapshot']>;
  snapshot(conversationId: string, options?: { limit?: number; from?: HistoryCursor }): ReturnType<AgentService['fullSnapshot']> | ReturnType<AgentService['windowSnapshot']>;
  snapshot(conversationId: string, options?: { limit?: number; from?: HistoryCursor }) {
    if (options) return this.windowSnapshot(conversationId, options.limit ?? HISTORY_PAGE_DEFAULT, options.from);
    return this.fullSnapshot(conversationId);
  }
  /** Full history; kept public only so `snapshot`'s overloads can name its type. Call `snapshot`. */
  async fullSnapshot(conversationId: string) {
    return prisma.$transaction(async (tx) => {
      const conversation = await tx.conversation.findUnique({ where: { id: conversationId } });
      if (!conversation) throw Object.assign(new Error('会话不存在'), { status: 404 });
      const messages = await tx.message.findMany({ where: { conversationId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      const runs = await tx.agentRun.findMany({ where: { conversationId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, state: true, pauseReason: true, errorCode: true, errorMessage: true, nextEventSeq: true, sourceUserMessageId: true, contextJson: true, cursorJson: true } });
      const runById = new Map(runs.map(run => [run.id, run]));
      const approvals = await tx.approval.findMany({ where: { conversationId }, orderBy: { createdAt: 'asc' } });
      const active = runs.find((run) => run.id === conversation.activeRunId) ?? null;
      const contextEvent = active
        ? await tx.agentRunEvent.findFirst({ where: { runId: active.id, type: 'context_stats' }, orderBy: { seq: 'desc' }, select: { dataJson: true } })
        : await tx.agentRunEvent.findFirst({ where: { runId: { in: runs.map(run => run.id) }, type: 'context_stats' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { dataJson: true } });
      const liveMessageId = active && ['queued', 'running'].includes(active.state) ? (JSON.parse(active.cursorJson) as { assistantMessageId?: string }).assistantMessageId : null;
      const contexts = runContexts(runs);
      return {
        identityId: conversation.identityId,
        webSearchEnabled: conversation.webSearchEnabled,
        learningMapId: conversation.learningMapId,
        messages: messages.map((message) => projectSnapshotMessage(message, liveMessageId, runById, contexts)),
        approvals,
        contextStats: contextEvent ? JSON.parse(contextEvent.dataJson).contextStats : null,
        watermarks: Object.fromEntries(runs.map((run) => [run.id, run.nextEventSeq])),
        activeRun: active ? { id: active.id, state: active.state, pauseReason: active.pauseReason } : null,
      };
    });
  }
  /** The latest turns of a conversation; the payload no longer grows with the whole history. */
  async windowSnapshot(conversationId: string, limit: number, from?: HistoryCursor) {
    return prisma.$transaction(async (tx) => {
      const conversation = await tx.conversation.findUnique({ where: { id: conversationId } });
      if (!conversation) throw Object.assign(new Error('会话不存在'), { status: 404 });
      const kept = from ? await readHistoryFrom<MessageRow>(tx, conversationId, from) : null;
      // The kept range grew past its bound: start over from the latest turns.
      const reset = Boolean(from && !kept);
      const page = kept ?? await readHistoryTail<MessageRow>(tx, conversationId, limit);
      const rows = page.rows;
      const since = rows[0]?.createdAt ?? '';
      const ids = rows.map(row => row.id);
      const cited = [...citationRunIds(rows)];
      const runs = await tx.agentRun.findMany({
        where: { conversationId, OR: [{ createdAt: { gte: since } }, { updatedAt: { gte: since } }, { sourceUserMessageId: { in: ids } }, { id: { in: cited } }, ...(conversation.activeRunId ? [{ id: conversation.activeRunId }] : [])] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, state: true, pauseReason: true, errorCode: true, errorMessage: true, nextEventSeq: true, sourceUserMessageId: true, contextJson: true, cursorJson: true },
      });
      const runById = new Map(runs.map(run => [run.id, run]));
      const active = runs.find((run) => run.id === conversation.activeRunId) ?? null;
      const contextEvent = active
        ? await tx.agentRunEvent.findFirst({ where: { runId: active.id, type: 'context_stats' }, orderBy: { seq: 'desc' }, select: { dataJson: true } })
        : await tx.agentRunEvent.findFirst({ where: { run: { conversationId }, type: 'context_stats' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { dataJson: true } });
      const liveMessageId = active && ['queued', 'running'].includes(active.state) ? (JSON.parse(active.cursorJson) as { assistantMessageId?: string }).assistantMessageId : null;
      const contexts = runContexts(runs.filter(run => ids.includes(run.sourceUserMessageId)));
      const approvals = await approvalsForWindow(tx, conversationId, await tx.approval.findMany({ where: { conversationId }, orderBy: { createdAt: 'asc' } }), rows);
      const outside = await toolRowsPairedOutside(tx, conversationId, rows);
      return {
        identityId: conversation.identityId,
        webSearchEnabled: conversation.webSearchEnabled,
        learningMapId: conversation.learningMapId,
        messages: rows.map((message) => ({ ...projectSnapshotMessage(message, liveMessageId, runById, contexts), ...(outside.has(message.id) ? { pairedOutside: true } : {}) })),
        approvals,
        contextStats: contextEvent ? JSON.parse(contextEvent.dataJson).contextStats : null,
        watermarks: Object.fromEntries(runs.map((run) => [run.id, run.nextEventSeq])),
        activeRun: active ? { id: active.id, state: active.state, pauseReason: active.pauseReason } : null,
        history: { startCursor: rows[0] ? encodeHistoryCursor(rows[0]) : null, hasOlder: page.hasOlder, ...(reset ? { reset: true } : {}) },
      };
    });
  }
  /** One older page, read backwards from `before` (a row cursor from `snapshot` or a previous page). */
  async history(conversationId: string, before: HistoryCursor, limit = HISTORY_PAGE_DEFAULT) {
    return prisma.$transaction(async (tx) => {
      const conversation = await tx.conversation.findUnique({ where: { id: conversationId }, select: { id: true } });
      if (!conversation) throw Object.assign(new Error('会话不存在'), { status: 404 });
      const { rows, hasOlder } = await readHistoryTail<MessageRow>(tx, conversationId, limit, before);
      const ids = rows.map(row => row.id);
      const cited = [...citationRunIds(rows)];
      const runs = ids.length ? await tx.agentRun.findMany({ where: { conversationId, OR: [{ sourceUserMessageId: { in: ids } }, { id: { in: cited } }] }, select: { id: true, state: true, pauseReason: true, errorCode: true, errorMessage: true, sourceUserMessageId: true, contextJson: true } }) : [];
      const runById = new Map(runs.map(run => [run.id, run]));
      const approvals = approvalsForPage(await tx.approval.findMany({ where: { conversationId }, orderBy: { createdAt: 'asc' } }), rows);
      const outside = await toolRowsPairedOutside(tx, conversationId, rows);
      const contexts = runContexts(runs);
      // Older pages never hold the live reply, so nothing here is still streaming.
      return {
        messages: rows.map((message) => ({ ...projectSnapshotMessage(message, null, runById, contexts), ...(outside.has(message.id) ? { pairedOutside: true } : {}) })),
        approvals,
        startCursor: rows[0] ? encodeHistoryCursor(rows[0]) : null,
        hasOlder,
      };
    });
  }
  async approvalList(status?: string) { if (status && !['pending', 'approved', 'rejected', 'executed', 'failed'].includes(status)) throw Object.assign(new Error('审核状态无效'), { status: 400 }); return this.approvals.list(status as any); }
}

type MessageRow = import('@prisma/client').Message;
type SnapshotRun = { id: string; state: string; pauseReason: string | null; errorCode: string | null; errorMessage: string | null };

function runContexts(runs: Array<{ sourceUserMessageId: string; contextJson: string }>) {
  return new Map(runs.map((run) => [run.sourceUserMessageId, (() => { const { timeZoneSource, ...context } = JSON.parse(run.contextJson); return context; })()]));
}

/** One stored message as the assistant UI reads it (shared by full and paged snapshots). */
function projectSnapshotMessage(message: MessageRow, liveMessageId: string | null | undefined, runById: Map<string, SnapshotRun>, contexts: Map<string, unknown>) {
  const stale = message.status !== 'streaming' || message.id !== liveMessageId;
  const blocks = parseMessageBlocks(message.blocksJson).map((block) => stale && block.status === 'pending' ? { ...block, status: 'error' as const, error: '回复已中断，内容未完成' } : block);
  const citationPart = (JSON.parse(message.partsJson || '[]') as Array<{ type: string; runId?: string; sources?: AssistantSource[] }>).find(part => part.type === 'assistant_citations');
  const reasoning = readAssistantReasoning(message.partsJson);
  if (reasoning?.status === 'streaming' && stale) { reasoning.status = 'interrupted'; }
  return ({ ...message,
    ...(reasoning ? { reasoning } : {}),
    ...(citationPart ? { runId: citationPart.runId, citationSources: citationPart.sources ?? [] } : {}),
    ...(blocks.length ? { blocksJson: JSON.stringify({ schemaVersion: 1, blocks }), content: projectBlocks(blocks) } : {}),
    status: message.status === 'streaming' && message.id !== liveMessageId ? 'completed' : message.status,
    ...(message.role === 'assistant' && message.status === 'failed' ? { failure: assistantFailure(message.partsJson, citationPart?.runId ? runById.get(citationPart.runId) : undefined) } : {}),
    ...(message.role === 'user' ? { context: contexts.get(message.id) ?? null } : {}),
    sources: (JSON.parse(message.partsJson || '[]') as Array<{ type: string; sources?: AssistantSource[] }>).filter((part) => part.type === 'assistant_sources').flatMap((part) => part.sources ?? []),
  });
}

async function prismaApprovalComplete(id: string, result: ToolResult) {
  const { prisma } = await import('./infrastructure/prisma.js');
  await prisma.approval.update({ where: { id }, data: { status: 'executed', result: JSON.stringify(result), updatedAt: new Date().toISOString() } });
}
