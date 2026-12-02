import { randomUUID } from 'node:crypto';
import { asObject, CodexRejected, type HarnessNotification, type HarnessRuntime } from './harness-codex.js';
import { AcpConnection, AcpError } from './harness-acp.js';
import { DSH_HOME, DshBridge, openDshAcp } from './harness-dsh-client.js';
import { dshFailure, dshTurnError, saveDshFailure } from './harness-dsh-failure.js';
import { dshAssistantItemId, dshRecordedPreset, dshToolKind, readDshTurns } from './harness-dsh-library.js';
import { codexItems, codexText } from './harness-history.js';

type Frame = Record<string, unknown>;
const SANDBOX = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' } as const;
const PRESET = { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' } as const;
type Stream = { turn: unknown; step: unknown; blocks: Set<string> };
type Prompt = {
  id: string | null;
  previousId: string | undefined;
  commandId: string;
  inputs: Frame[];
  cancelled: boolean;
  bridged: boolean;
  confirm: (result: Frame) => void;
  pending: Array<{ method: string; params: Frame; id?: number | string }>;
  committed: Set<string>;
  reading?: ReturnType<DshHarnessRuntime['readCommitted']>;
};

function resumeFailure(error: unknown): never {
  if (!(error instanceof AcpError)) throw error;
  const detail = error.message + JSON.stringify(error.data ?? '');
  if (/already owned by an active write handle/.test(detail)) throw new CodexRejected('DSH 原会话正在被占用，结束后可以继续');
  if (/cwd does not match/.test(detail)) throw new CodexRejected('这条对话不在所选项目目录中');
  throw new CodexRejected('找不到 DSH 原会话，无法恢复');
}

// Each conversation owns one `dsh --profile acp` process; the runtime translates ACP into the shared thread interface.
export class DshHarnessRuntime implements HarnessRuntime {
  private acp: AcpConnection | null = null;
  private bridge: DshBridge | null = null;
  private closing = false;
  private threadId = '';
  private turn: Prompt | null = null;
  private config: Frame[] = [];
  private catalog: Frame[] | null = null;
  private registryCatalog = false;
  private image = false;
  private preset: string = PRESET.workspaceWrite;
  private tools = new Map<string, Frame & { description: string }>();
  private stream: Stream | null = null;

  constructor(private readonly cwd: string, private readonly notify: HarnessNotification, private readonly onExit: () => void,
    private readonly advanced: () => boolean = () => false, private readonly dataDir?: string) {}

  /** True once the bridge plugin joined this launch, which is what makes preset switching and streaming available. */
  get bridgeReady() { return this.bridge?.ready ?? false; }
  get pid() { return this.acp?.pid; }

  private emit(method: string, params: Frame, id?: number | string) {
    this.notify(method, { threadId: this.threadId, ...params }, id);
  }

  private async connect() {
    if (this.acp) return this.acp;
    if (this.closing) throw new CodexRejected('本机会话已断开');
    const bridge = this.bridge ??= await DshBridge.start();
    bridge.onEvent = (event, params) => this.onBridge(event, params);
    const acp = this.acp = await openDshAcp(this.cwd, bridge.overlay, (method, params, id) => this.onMessage(method, params, id));
    void acp.exited.then(() => {
      this.acp = null;
      if (!this.closing) this.onExit();
    });
    try {
      const initialized = await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 'dovun', version: '1' } });
      this.image = asObject(asObject(initialized.agentCapabilities).promptCapabilities).image === true;
      // The plugin connects during startup. When it never does, the rest keeps working with reduced behavior.
      await bridge.waitForPlugin(1_500);
      return acp;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private current(configId: string) {
    return codexText(this.config.find((option) => option.id === configId)?.currentValue);
  }

  private async reloadConfig() {
    const acp = await this.connect();
    await acp.request('session/close', { sessionId: this.threadId });
    const resumed = await acp.request('session/resume', { sessionId: this.threadId, cwd: this.cwd, mcpServers: [] }).catch(resumeFailure);
    if (resumed.sessionId && resumed.sessionId !== this.threadId || !Array.isArray(resumed.configOptions)) {
      throw new Error('DSH 未确认原会话设置');
    }
    this.config = codexItems(resumed.configOptions);
  }

  private async setConfig(configId: 'model' | 'reasoning_effort', value: string, confirm = true) {
    const result = await (await this.connect()).request('session/set_config_option', { sessionId: this.threadId, configId, value });
    if (!Array.isArray(result.configOptions)) throw new Error('DSH 未确认原会话设置');
    this.config = codexItems(result.configOptions);
    if (confirm && this.config.find((option) => option.id === configId)?.currentValue !== value) throw new Error('DSH 未确认原会话设置');
  }

  private async flushSelection() {
    if (!this.bridgeReady) return this.reloadConfig();
    const result = await this.bridge!.call<{ saved: boolean }>('session.flush', { sessionId: this.threadId });
    if (!result?.saved) throw new Error('DSH 未确认原会话设置');
  }

  async applyModelSelection(model: string, effort: string | null) {
    if (this.turn) throw new CodexRejected('请等当前轮结束后再保存');
    const oldModel = this.current('model');
    const oldEffort = this.current('reasoning_effort');
    let modelConfirmed = false;
    try {
      if (model !== oldModel) await this.setConfig('model', model);
      modelConfirmed = true;
      const providerDefault = codexItems(this.config.find((option) => option.id === 'reasoning_effort')?.options)
        .some((option) => option.value === '');
      // Some routes expose only a concrete default effort, and ACP rejects the empty value there.
      const target = effort ?? (providerDefault ? '' : this.current('reasoning_effort'));
      if (target !== this.current('reasoning_effort')) await this.setConfig('reasoning_effort', target);
      await this.flushSelection();
      if (model !== this.current('model') || target !== this.current('reasoning_effort')) throw new Error('DSH 未确认原会话设置');
      return this.current('reasoning_effort') || null;
    } catch (error) {
      const rejected = error instanceof AcpError && error.code === -32602;
      if (rejected && !modelConfirmed) throw new CodexRejected('DSH 未接受所选模型，请刷新会话设置后重试');
      // A later option or flush can fail after the model changed. Reapply the previous confirmed selection.
      if (oldModel) {
        const restored = await (async () => {
          await this.setConfig('model', oldModel);
          if (oldEffort !== this.current('reasoning_effort')) await this.setConfig('reasoning_effort', oldEffort);
          await this.flushSelection();
          return oldModel === this.current('model') && oldEffort === this.current('reasoning_effort');
        })().catch(() => false);
        if (restored && rejected) throw new CodexRejected('DSH 未接受所选思考档位，请刷新会话设置后重试');
      }
      throw new Error('DSH 会话设置的保存结果待核实，请刷新后重试');
    }
  }

  private async recordedPreset(threadId: string) {
    const answer = await this.bridge?.call<{ current?: unknown }>('permission.current', { sessionId: threadId }) ?? null;
    const preset = codexText(answer?.current) || await dshRecordedPreset(threadId);
    return preset in SANDBOX ? preset : PRESET.workspaceWrite;
  }

  private selection() {
    const effort = this.current('reasoning_effort');
    // Full access is only reported where the page may offer it; elsewhere the next turn applies the shown preset.
    const full = this.preset === PRESET.dangerFullAccess && this.advanced();
    const type = this.preset === PRESET.readOnly ? 'readOnly' : full ? 'dangerFullAccess' : 'workspaceWrite';
    return {
      thread: { id: this.threadId, cwd: this.cwd, status: { type: 'idle' } },
      model: this.current('model'), modelProvider: 'dsh',
      ...(effort ? { reasoningEffort: effort } : {}),
      collaborationMode: { mode: 'default' }, sandbox: { type },
    };
  }

  private async models(refresh = false) {
    if (refresh) {
      if (this.turn) throw new CodexRejected('请等当前轮结束后刷新模型列表');
      if (this.bridgeReady) {
        // The bridge reads the providers directly, without taking the session's write lock again.
        const answer = await this.bridge!.call<{ models?: unknown }>('catalog', {}, 5_000);
        if (!Array.isArray(answer?.models)) throw new Error('Invalid DSH model catalog');
        this.catalog = codexItems(answer.models);
        this.registryCatalog = true;
      } else {
        // Without the bridge the ACP resume metadata is the native source of selectable options.
        await this.reloadConfig();
        this.catalog = null;
        this.registryCatalog = false;
      }
    }
    if (!this.catalog && this.bridge?.ready) {
      const answer = await this.bridge.call<{ models?: unknown }>('catalog', {}, 5_000);
      if (answer) this.catalog = codexItems(answer.models);
    }
    const detailed = new Map((this.catalog ?? []).map((model) => [codexText(model.value), model]));
    const options = this.config.find((item) => item.id === 'model')?.options;
    if (!this.registryCatalog && !Array.isArray(options)) throw new Error('Invalid DSH model catalog');
    const groups = codexItems(options);
    const choices = this.registryCatalog ? (this.catalog ?? []).map((entry) => ({
      group: { name: entry.provider }, choice: { value: entry.value, name: entry.label },
    })) : groups.flatMap((group) => Array.isArray(group.options)
      ? codexItems(group.options).map((choice) => ({ group, choice })) : [{ group: {}, choice: group }]);
    const names = choices.map(({ choice }) => codexText(choice.name));
    const selected = this.current('model');
    // Without the bridge only the selected model's efforts are known, from the options ACP returns with it.
    const liveEfforts = codexItems(this.config.find((item) => item.id === 'reasoning_effort')?.options).map((item) => codexText(item.value));
    return choices.flatMap(({ group, choice }): Frame[] => {
      const value = codexText(choice.value);
      if (!value) return [];
      const extra = detailed.get(value);
      const efforts = extra && Array.isArray(extra.efforts) ? extra.efforts.filter((id): id is string => typeof id === 'string')
        : value === selected ? liveEfforts : [];
      const name = codexText(choice.name) || value;
      const shared = names.filter((other) => other && other === name).length > 1;
      const defaults = typeof extra?.defaultEffort === 'string' ? extra.defaultEffort : '';
      return [{ model: value, displayName: shared ? `${name} (${codexText(group.name)})` : name,
        supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
        ...(defaults ? { defaultReasoningEffort: defaults } : {}) }];
    });
  }

  async request(method: string, params: Frame): Promise<Frame> {
    const threadId = codexText(params.threadId);
    if (method === 'thread/start') {
      const created = await (await this.connect()).request('session/new', { cwd: this.cwd, mcpServers: [] });
      const id = codexText(created.sessionId);
      if (!id) throw new Error('DSH 会话创建结果待核实');
      this.threadId = id;
      this.config = codexItems(created.configOptions);
      // A new session takes the preset of its launch, which the executor fixes to the middle one.
      this.preset = PRESET.workspaceWrite;
      return this.selection();
    }
    if (method === 'thread/resume') {
      const acp = await this.connect();
      const resumed = await acp.request('session/resume', { sessionId: threadId, cwd: this.cwd, mcpServers: [] }).catch(resumeFailure);
      this.threadId = threadId;
      this.config = codexItems(resumed.configOptions);
      this.preset = await this.recordedPreset(threadId);
      return this.selection();
    }
    if (method === 'thread/turns/list') return readDshTurns(threadId, this.cwd, codexText(params.cursor) || null, Number(params.limit) || 20, true, this.dataDir);
    if (method === 'model/list') return { data: await this.models(params.refresh === true) };
    // DSH exposes no plan mode over ACP.
    if (method === 'collaborationMode/list') return { data: [] };
    if (method === 'turn/start') return this.send(params);
    if (method === 'turn/interrupt') {
      if (!this.turn || params.turnId !== this.turn.id) throw new CodexRejected('该轮已结束，请刷新会话');
      this.turn.cancelled = true;
      (await this.connect()).notify('session/cancel', { sessionId: this.threadId });
      return {};
    }
    throw new CodexRejected('本机不支持这个会话操作');
  }

  private async selectPermission(preset: string) {
    if (preset === this.preset) return;
    const answer = await this.bridge?.call<{ current?: unknown }>('permission.set', { sessionId: this.threadId, preset }) ?? null;
    if (!answer) throw new CodexRejected('DSH 权限桥接未加载，暂时无法切换权限档位');
    this.preset = codexText(answer.current) || preset;
  }

  private async send(params: Frame) {
    if (this.turn) throw new CodexRejected('当前轮仍在运行，请稍候再试');
    const acp = await this.connect();
    const model = codexText(params.model);
    if (model && model !== this.current('model')) {
      await this.setConfig('model', model, false).catch((error: unknown) => {
        if (error instanceof AcpError && error.code === -32602) throw new CodexRejected('DSH 未接受所选模型，请刷新会话设置后重试');
        throw new Error('DSH 会话设置的保存结果待核实，请刷新后重试');
      });
    }
    const effort = codexText(params.effort);
    // An effort the selected model does not offer keeps the provider default instead of failing the turn.
    if (effort && effort !== this.current('reasoning_effort')) {
      this.config = codexItems(await acp.request('session/set_config_option', { sessionId: this.threadId, configId: 'reasoning_effort', value: effort })
        .catch(() => ({ configOptions: this.config })).then((result) => result.configOptions));
    }
    const policy = asObject(params.sandboxPolicy).type;
    const preset = typeof policy === 'string' && policy in PRESET ? PRESET[policy as keyof typeof PRESET] : undefined;
    if (preset) await this.selectPermission(preset);
    const inputs = codexItems(params.input);
    const images = inputs.flatMap((part) => {
      const image = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(codexText(part.url));
      return image ? [{ type: 'image', mimeType: image[1], data: image[2] }] : [];
    });
    if (images.length && !this.image) throw new CodexRejected('DSH 当前模型不支持图片附件');
    const textInputs = inputs.filter((part) => part.type === 'text');
    const text = textInputs.map((part) => codexText(part.text)).join('\n');
    const previousId = (await this.latestTurn())?.id;
    // ACP replies at the end of the turn. The durable native user record is the admission signal.
    let confirm!: (result: Frame) => void;
    const admitted = new Promise<Frame>((resolve) => { confirm = resolve; });
    const turn: Prompt = { id: null, previousId, commandId: codexText(params.clientUserMessageId) || randomUUID(),
      inputs: textInputs, cancelled: false, bridged: this.bridgeReady, confirm, pending: [], committed: new Set() };
    this.turn = turn;
    const settled = acp.request('session/prompt', { sessionId: this.threadId, prompt: [{ type: 'text', text }, ...images] }, 0)
      .then((result) => this.finish(turn, result), (error: Error) => this.finish(turn, {}, error));
    // The read-only fallback also covers a bridge that stopped reporting during prompt admission.
    const poll = setInterval(() => { void this.readCommitted(turn); }, 250);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DSH 尚未确认收件，操作结果待核实')), 12_000);
    });
    try {
      return await Promise.race([admitted, settled.then(() => admitted), timeout]);
    } finally {
      clearInterval(poll);
      clearTimeout(timer);
    }
  }

  private async latestTurn() {
    return (await readDshTurns(this.threadId, this.cwd, null, 1, true, this.dataDir)).data[0];
  }

  private admit(turn: Prompt, id: string) {
    if (!id || id === turn.previousId || turn.id || this.turn !== turn) return;
    turn.id = id;
    const started = { id, status: 'inProgress' };
    this.emit('turn/started', { turn: started });
    this.emit('item/completed', { turnId: id, item: { id, clientId: turn.commandId, type: 'userMessage', content: turn.inputs } });
    turn.confirm({ turn: started });
    for (const update of turn.pending.splice(0)) this.onMessage(update.method, update.params, update.id);
  }

  private readCommitted(turn: Prompt, includeText = !turn.bridged): Promise<Awaited<ReturnType<typeof readDshTurns>>['data'][number] | undefined> {
    return turn.reading ??= this.latestTurn().then((latest) => {
      if (this.turn !== turn || !latest || latest.id === turn.previousId) return;
      this.admit(turn, latest.id);
      if (latest.id !== turn.id) return;
      if (includeText) {
        for (const item of latest.items) {
          if (item.type === 'agentMessage') this.commitText(turn, item);
        }
      }
      return latest;
    }, () => {
      // An unreadable log is no evidence of whether ACP accepted the request.
      return undefined;
    }).finally(() => { turn.reading = undefined; });
  }

  private async finish(turn: Prompt, result: Frame, error?: Error) {
    if (this.turn !== turn) return;
    // Drain the bridge and flush turn/end before reconciling ACP status with the log.
    if (turn.bridged) await this.bridge?.call('session.flush', { sessionId: this.threadId }, 1_000);
    await turn.reading;
    const latest = await this.readCommitted(turn, true);
    this.discardStream();
    this.turn = null;
    this.tools.clear();
    if (!turn.id) {
      // Invalid params and the explicit admission error are returned before DSH queues the prompt.
      // Internal errors can also come from a running turn, so keep those uncertain.
      if (error instanceof AcpError && (error.code === -32602 || /^(?:Internal error: )?(?:prompt was not queued:|unable to persist the prompt image batch$)/.test(error.message))) {
        throw new CodexRejected('DSH 拒绝了消息，未开始执行');
      }
      throw new Error('DSH 尚未确认收件，操作结果待核实');
    }
    const stopReason = result.stopReason;
    const status = turn.cancelled || stopReason === 'cancelled' || latest?.status === 'interrupted' ? 'interrupted'
      : latest?.status === 'failed' ? 'failed'
        : latest?.status === 'completed' || !error && (stopReason === 'end_turn' || stopReason === 'max_tokens') ? 'completed' : 'failed';
    const facts = status === 'failed' ? {
      ...dshFailure(stopReason === 'refusal' ? { code: 'CONTENT_REFUSED' } : null),
      ...dshFailure(error ?? result), ...latest?.dshFailure,
    } : undefined;
    // Most failures are already durable in DSH. Keep ACP-only facts in executor data for the same history row.
    if (facts && this.dataDir && (latest?.status !== 'failed' || dshTurnError(facts) !== dshTurnError(latest.dshFailure))) {
      await saveDshFailure(this.dataDir, DSH_HOME(), this.cwd, this.threadId, turn.id, facts);
    }
    this.emit('turn/completed', { turn: { id: turn.id, status, ...(facts ? { dshFailure: facts } : {}) } });
  }

  private discardStream() {
    const stream = this.stream;
    this.stream = null;
    for (const id of stream?.blocks ?? []) {
      this.emit('item/completed', { turnId: this.turn?.id, item: { id, type: 'agentMessage', text: '', phase: 'commentary' } });
    }
  }

  private commitText(turn: Prompt, item: Frame) {
    const id = codexText(item.id);
    if (!turn.id || !id || turn.committed.has(id)) return;
    turn.committed.add(id);
    this.stream?.blocks.delete(id);
    this.emit('item/completed', { turnId: turn.id, item });
  }

  private onBridge(event: string, params: Frame) {
    const turn = this.turn;
    if (!turn?.bridged || params.sessionId !== this.threadId) return;
    if (event === 'prompt') { this.admit(turn, codexText(params.messageId)); return; }
    if (!turn.id) return;
    if (event === 'stream-start') {
      this.discardStream();
      this.stream = { turn: params.turn, step: params.step, blocks: new Set() };
    } else if (event === 'text-delta' && this.stream) {
      const id = dshAssistantItemId(turn.id, this.stream.turn, this.stream.step, params.index);
      const delta = codexText(params.text);
      if (!id || !delta || turn.committed.has(id)) return;
      if (!this.stream.blocks.has(id)) {
        this.stream.blocks.add(id);
        this.emit('item/started', { turnId: turn.id, item: { id, type: 'agentMessage', text: '' } });
      }
      this.emit('item/agentMessage/delta', { turnId: turn.id, itemId: id, delta });
    } else if (event === 'message') {
      const messageId = codexText(params.messageId);
      for (const { index, text } of codexItems(params.texts)) {
        this.commitText(turn, { id: dshAssistantItemId(turn.id, params.turn, params.step, index) || `${messageId}#${index}`, type: 'agentMessage',
          text: codexText(text).slice(0, 24_000), phase: params.tools === true ? 'commentary' : 'final_answer' });
      }
    } else if (event === 'stream-end' && params.eventType !== 'assistant/message') this.discardStream();
  }

  private onMessage(method: string, params: Frame, id?: number | string) {
    const turn = this.turn;
    if ((method === 'session/update' || method === 'session/request_permission') && params.sessionId !== this.threadId) {
      if (id !== undefined) this.acp?.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    if (turn && !turn.id && (method === 'session/request_permission' || method === 'session/update')) {
      if (turn.pending.length < 256) turn.pending.push({ method, params, id });
      else if (id !== undefined) this.acp?.respond(id, { outcome: { outcome: 'cancelled' } });
      if (!turn.bridged) void this.readCommitted(turn);
      return;
    }
    if (id !== undefined) {
      if (method === 'session/request_permission') this.approval(id, params);
      else this.acp?.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    if (method !== 'session/update') return;
    const update = asObject(params.update);
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (turn && !turn.bridged) void this.readCommitted(turn);
        return;
      }
      case 'tool_call': {
        if (!turn) return;
        const toolCallId = codexText(update.toolCallId);
        const raw = asObject(update.rawInput);
        const kind = dshToolKind(codexText(update.title), raw, this.cwd);
        if (!toolCallId || !kind) return;
        const item = { id: toolCallId, ...kind };
        this.tools.set(toolCallId, { ...item, description: codexText(raw.description) });
        this.emit('item/started', { turnId: turn.id, item });
        return;
      }
      case 'tool_call_update': {
        if (!turn) return;
        const base = this.tools.get(codexText(update.toolCallId));
        if (!base) return;
        this.tools.delete(codexText(update.toolCallId));
        const { description: _description, ...item } = base;
        const output = codexItems(update.content).map((part) => codexText(asObject(part.content).text)).join('\n');
        this.emit('item/completed', { turnId: turn.id, item: { ...item, status: update.status === 'failed' ? 'failed' : 'completed',
          ...(output ? { aggregatedOutput: output.slice(0, 16_000) } : {}) } });
        return;
      }
      case 'usage_update': {
        if (!turn || typeof update.used !== 'number' || !Number.isSafeInteger(update.used) || update.used < 0) return;
        const limit = typeof update.size === 'number' && Number.isSafeInteger(update.size) ? update.size : null;
        this.emit('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: update.used }, total: { totalTokens: update.used },
          ...(limit ? { modelContextWindow: limit } : {}) } });
        return;
      }
      case 'config_option_update':
        this.config = codexItems(update.configOptions);
    }
  }

  private approval(id: number | string, params: Frame) {
    const turn = this.turn;
    const base = this.tools.get(codexText(asObject(params.toolCall).toolCallId));
    // A request outside a Dovun turn, or for a tool this runtime never showed, is declined rather than left pending.
    if (!turn || !base || !this.acp) {
      this.acp?.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const command = base.type === 'commandExecution';
    this.emit(command ? 'item/commandExecution/requestApproval' : 'item/tool/requestApproval', {
      turnId: turn.id, ...(command ? { command: base.command } : { description: base.tool }),
      ...(base.description ? { reason: base.description } : {}), availableDecisions: ['accept', 'decline'],
    }, id);
  }

  async reply(id: number | string, result: Frame) {
    if (!this.acp) throw new CodexRejected('这条权限请求已处理或决定无效');
    this.acp.respond(id, { outcome: { outcome: 'selected', optionId: result.decision === 'accept' ? 'allow-once' : 'reject-once' } });
    this.emit('serverRequest/resolved', { requestId: id });
  }

  async unsupported(id: number | string) {
    this.acp?.respond(id, { outcome: { outcome: 'cancelled' } });
  }

  async close() {
    this.closing = true;
    const acp = this.acp;
    this.acp = null;
    await acp?.close();
    const bridge = this.bridge;
    this.bridge = null;
    await bridge?.stop();
  }
}
