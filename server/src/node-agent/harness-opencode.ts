import { randomUUID } from 'node:crypto';
import { asObject, CodexRejected, type HarnessNotification, type HarnessRuntime } from './harness-codex.js';
import { codexItems, codexText } from './harness-history.js';
import {
  ensureOpenCodeService, OpenCodeError, openCodeRequest, subscribeOpenCodeEvents, type OpenCodeService,
} from './harness-opencode-client.js';
import {
  openCodeSessionBusy, openCodeToolKind, openCodeToolResult, openCodeUserItem, readOpenCodeThread, readOpenCodeTurns,
} from './harness-opencode-library.js';
import { HARNESS_EVENTS, type HarnessSettingsSelection } from './harness-protocol.js';

type Frame = Record<string, unknown>;

// OpenCode keeps every session inside a shared local service; the runtime only attaches to it.
export class OpenCodeHarnessRuntime implements HarnessRuntime {
  private connection: Promise<OpenCodeService> | null = null;
  private readonly stream = new AbortController();
  private closing = false;
  private threadId = '';
  private turn: string | null = null;
  private pendingEvents: Frame[] | null = null;
  private model = '';
  // OpenCode 2 Model.Ref carries variant separately from the bare model id.
  private variant: string | null = null;
  private agent = 'build';
  private legacyVariant = false;
  private models: Frame[] | null = null;

  constructor(private readonly cwd: string, private readonly notify: HarnessNotification,
    private readonly onExit: () => void) {}

  // The shared service is not owned by this executor, so restarts never wait for its pid.
  get pid() { return undefined; }

  private emit(method: string, params: Frame, id?: string) {
    this.notify(method, { threadId: this.threadId, ...params }, id);
  }

  private connect() {
    if (this.closing) throw new CodexRejected('本机会话已断开');
    return this.connection ??= this.open();
  }

  private async open() {
    const service = await ensureOpenCodeService();
    const timeout = setTimeout(() => this.stream.abort(), 8_000);
    try {
      await subscribeOpenCodeEvents(service, (event) => this.receive(event), this.stream.signal, () => this.disconnect());
      return service;
    } finally { clearTimeout(timeout); }
  }

  private disconnect() {
    if (this.closing) return;
    void this.close();
    this.onExit();
  }

  private async session(threadId: string) {
    return readOpenCodeThread(await this.connect(), threadId, this.cwd, [this.cwd]);
  }

  private threadResult(session: Frame) {
    const model = asObject(session.model);
    const provider = codexText(model.providerID), id = codexText(model.id);
    // Older Dovun wrote an invalid suffixed id. Keep the original session and repair
    // it on explicit save or before sending, never choose a different model.
    const [base, suffix] = id.split('#', 2);
    const variant = codexText(model.variant) || suffix || null;
    if ((id && !provider) || (provider && !base) || provider.length + base.length + 1 > 200 || (variant?.length ?? 0) > 200) {
      throw new CodexRejected('Mac 上的 OpenCode 模型配置不完整或不可用，请检查原会话');
    }
    this.legacyVariant = Boolean(suffix);
    const agent = codexText(session.agent) || 'build';
    this.model = provider && base ? `${provider}/${base}` : '';
    this.variant = this.model ? variant : null;
    this.agent = agent;
    return {
      thread: { id: codexText(session.id), cwd: this.cwd, status: { type: 'idle' } },
      model: this.model, reasoningEffort: this.variant, modelProvider: 'opencode',
      collaborationMode: { mode: agent === 'plan' ? 'plan' : 'default' },
    };
  }

  private replay(events: Frame[]) {
    this.pendingEvents = null;
    for (const event of events) this.receive(event);
  }

  private async adoptForeignTurn() {
    if (this.pendingEvents || this.turn) return;
    const events: Frame[] = this.pendingEvents = [];
    try {
      const service = await this.connect();
      const threadId = this.threadId;
      if (!await openCodeSessionBusy(service, threadId)) return;
      const path = `/api/session/${encodeURIComponent(threadId)}`;
      const page = await openCodeRequest<{ data?: Frame[] }>(service, 'GET', path + '/message?limit=50');
      const user = codexItems(page.data).find((message) => message.type === 'user' && codexText(message.id));
      if (!user) throw new Error('无法识别正在运行的 OpenCode 轮次');
      const item = openCodeUserItem(user);
      this.turn = item.id;
      this.emit('turn/started', { turn: { id: item.id, status: 'inProgress' } });
      this.emit('item/completed', { turnId: item.id, item });
      const approvals = await openCodeRequest<{ data?: Frame[] }>(service, 'GET', path + '/permission');
      for (const request of codexItems(approvals.data)) {
        if (request.sessionID === threadId) this.approval(request, item.id);
      }
    } finally { this.replay(events); }
  }

  async isBusy() {
    try { return await openCodeSessionBusy(await this.connect(), this.threadId); }
    catch { throw new CodexRejected('无法确认 OpenCode 当前轮次状态，请刷新后重试'); }
  }

  async readSelection(): Promise<HarnessSettingsSelection> {
    try {
      this.threadResult(await this.session(this.threadId));
      return { model: this.model || null, effort: this.variant, mode: this.agent === 'plan' ? 'plan' : 'default',
        permission: 'workspace', revision: 0 };
    } catch (error) {
      if (error instanceof CodexRejected && error.message === '找不到 OpenCode 原会话，无法恢复') throw error;
      throw new CodexRejected('无法读取 Mac 上的 OpenCode 会话设置，请刷新后重试');
    }
  }

  private async switchModel(model: string, variant: string | null) {
    const split = /^([^/]+)\/(.+)$/.exec(model);
    if (!split || !split[2] || split[2].includes('#')) throw new CodexRejected('这个模型在本机不可用');
    const options = this.models ?? [];
    const option = options.find((option) => codexText(option.model) === model);
    if (!option) throw new CodexRejected('这个模型在本机不可用，请刷新模型列表后重新选择');
    if (variant && !variantEfforts(option).includes(variant)) throw new CodexRejected('这个模型不支持所选思考档位');
    const service = await this.connect();
    try {
      await openCodeRequest(service, 'POST', `/api/session/${encodeURIComponent(this.threadId)}/model`,
        { model: { id: split[2], providerID: split[1], ...(variant ? { variant } : {}) } });
    } catch (error) {
      if (!(error instanceof CodexRejected) && !(error instanceof OpenCodeError)) throw error;
      throw new CodexRejected('OpenCode 未确认模型设置，请刷新并检查模型及思考档位');
    }
  }

  private async switchAgent(agent: string) {
    const service = await this.connect();
    try {
      await openCodeRequest(service, 'POST', `/api/session/${encodeURIComponent(this.threadId)}/agent`, { agent });
    } catch (error) {
      if (!(error instanceof CodexRejected) && !(error instanceof OpenCodeError)) throw error;
      throw new CodexRejected('OpenCode 未确认工作模式，请刷新后重试');
    }
  }

  /** Both native writes must be confirmed by a fresh session read, not just HTTP success.
   * Validate before mutating; on a partial failure restore the previous known values
   * when possible, and let the controller reconcile the actual session on failure. */
  async applySelection(selection: Pick<HarnessSettingsSelection, 'model' | 'effort' | 'mode'>, expected?: Pick<HarnessSettingsSelection, 'model' | 'effort' | 'mode'>) {
    const before = await this.readSelection();
    if (expected && (before.model !== expected.model || before.effort !== expected.effort || before.mode !== expected.mode)) {
      throw new CodexRejected('Mac 上的会话设置已变更，请刷新后重试');
    }
    const beforeAgent = this.agent;
    const agent = selection.mode === before.mode ? beforeAgent : selection.mode === 'plan' ? 'plan' : 'build';
    if (agent !== beforeAgent) {
      const modes = await this.request('collaborationMode/list', {}).catch(() => null);
      if (!codexItems(modes?.data).some((mode) => mode.mode === selection.mode)) {
        throw new CodexRejected('本机暂不支持所选工作模式，请刷新后重试');
      }
    }
    let modelChanged = selection.model !== before.model || selection.effort !== before.effort || this.legacyVariant;
    if (modelChanged) {
      const option = (this.models ?? []).find((option) => option.model === selection.model);
      if (!selection.model || !option) throw new CodexRejected('这个模型在本机不可用，请刷新模型列表后重新选择');
      if (selection.effort && !variantEfforts(option).includes(selection.effort)) throw new CodexRejected('这个模型不支持所选思考档位');
    }
    try {
      if (agent !== beforeAgent) {
        await this.switchAgent(agent);
        const afterAgent = await this.readSelection();
        modelChanged ||= afterAgent.model !== selection.model || afterAgent.effort !== selection.effort || this.legacyVariant;
      }
      if (modelChanged && selection.model) await this.switchModel(selection.model, selection.effort);
      const confirmed = await this.readSelection();
      if (confirmed.model !== selection.model || confirmed.effort !== selection.effort || this.agent !== agent || this.legacyVariant) {
        throw new CodexRejected('Mac 未保存所选会话设置，请刷新后重试');
      }
      return confirmed;
    } catch (error) {
      // A native endpoint may fail after persisting. Inspect before compensating;
      // never overwrite an unrelated native model selected concurrently.
      try {
        const actual = await this.readSelection();
        if (this.agent === agent && agent !== beforeAgent) await this.switchAgent(beforeAgent);
        const restored = await this.readSelection();
        if (modelChanged && before.model && actual.model === selection.model && actual.effort === selection.effort
          && (restored.model !== before.model || restored.effort !== before.effort)) {
          await this.switchModel(before.model, before.effort);
        }
        await this.readSelection();
      } catch { /* Controller will re-read actual state or report it unavailable. */ }
      throw error;
    }
  }

  async request(method: string, params: Frame): Promise<Frame> {
    const threadId = codexText(params.threadId);
    if (method === 'thread/start') {
      const service = await this.connect();
      const created = await openCodeRequest<{ data?: Frame }>(service, 'POST', '/api/session', { location: { directory: this.cwd } });
      const session = asObject(created.data);
      const id = codexText(session.id);
      if (!id) throw new CodexRejected('OpenCode 会话创建结果待核实');
      this.threadId = id;
      return this.threadResult(session);
    }
    if (method === 'thread/read') {
      const session = await this.session(threadId);
      return { thread: { id: threadId, cwd: this.cwd, status: { type: await openCodeSessionBusy(await this.connect(), threadId) ? 'active' : 'idle' },
        name: codexText(session.title), modelProvider: 'opencode' } };
    }
    if (method === 'thread/resume') {
      const session = await this.session(threadId);
      this.threadId = threadId;
      await this.adoptForeignTurn();
      return this.threadResult(session);
    }
    if (method === 'thread/turns/list') {
      const service = await this.connect();
      const page = await readOpenCodeTurns(service, threadId, codexText(params.cursor) || null,
        Number(params.limit) || 20, this.turn !== null);
      return { data: page.data, nextCursor: page.nextCursor };
    }
    if (method === 'model/list') {
      const service = await this.connect();
      const page = await openCodeRequest<{ data?: Frame[] }>(service, 'GET',
        `/api/model?location%5Bdirectory%5D=${encodeURIComponent(this.cwd)}`);
      if (!Array.isArray(page.data)) throw new Error('Invalid OpenCode model list');
      this.models = codexItems(page.data).filter((model) => codexText(model.id) && codexText(model.providerID) && model.enabled !== false)
        .map((model) => {
          const efforts = variantEfforts(model);
          return {
            model: `${codexText(model.providerID)}/${codexText(model.id)}`,
            displayName: codexText(model.name),
            ...(efforts.length ? { supportedReasoningEfforts: efforts.map((effort) => ({ reasoningEffort: effort })) } : {}),
          };
        });
      return { data: this.models };
    }
    if (method === 'collaborationMode/list') {
      const service = await this.connect();
      const page = await openCodeRequest<{ data?: Frame[] }>(service, 'GET',
        `/api/agent?location%5Bdirectory%5D=${encodeURIComponent(this.cwd)}`);
      if (!Array.isArray(page.data)) throw new Error('Invalid OpenCode agent list');
      const agents = codexItems(page.data).filter((agent) => agent.mode !== 'subagent');
      return { data: !['build', 'plan'].includes(this.agent) ? [] : agents.flatMap((agent) => (agent.id || agent.name) === 'build' ? [{ mode: 'default' }]
        : (agent.id || agent.name) === 'plan' ? [{ mode: 'plan' }] : []) };
    }
    if (method === 'turn/start') return this.send(params);
    if (method === 'turn/interrupt') {
      if (!this.turn || params.turnId !== this.turn) throw new CodexRejected('该轮已结束，请刷新会话');
      const service = await this.connect();
      await openCodeRequest(service, 'POST', `/api/session/${encodeURIComponent(this.threadId)}/interrupt`);
      return {};
    }
    throw new CodexRejected('本机不支持这个会话操作');
  }

  private async send(params: Frame) {
    if (this.turn || this.pendingEvents) throw new CodexRejected('当前轮仍在运行，请稍候再试');
    const model = codexText(params.model);
    const effort = codexText(params.effort) || null;
    const mode = asObject(params.collaborationMode).mode;
    // Never use a cached local model as proof that the native session still has it.
    const current = await this.readSelection();
    if (params.expectedNativeSelection) {
      const expected = asObject(params.expectedNativeSelection);
      if (current.model !== expected.model || current.effort !== expected.effort || current.mode !== expected.mode) {
        throw new CodexRejected('Mac 上的会话设置已变更，请刷新后重试');
      }
    }
    if (model || this.legacyVariant || mode === 'plan' || mode === 'default') {
      const desiredModel = model || current.model;
      const desiredEffort = model ? effort : current.effort;
      if (desiredModel) {
        await this.request('model/list', {}).catch(() => { throw new CodexRejected('暂时读不到 Mac 上的模型列表，请刷新后重试'); });
        const option = this.models?.find((item) => item.model === desiredModel);
        if (!option) throw new CodexRejected('这个模型在本机不可用，请刷新模型列表后重新选择');
        if (desiredEffort && !variantEfforts(option).includes(desiredEffort)) throw new CodexRejected('这个模型不支持所选思考档位');
      }
      await this.applySelection({ model: desiredModel, effort: desiredEffort,
        mode: mode === 'plan' || mode === 'default' ? mode : current.mode }, current);
    }
    const inputs = codexItems(params.input);
    const text = inputs.filter((part) => part.type === 'text').map((part) => codexText(part.text)).join('\n');
    const files = inputs.flatMap<Frame>((part) => {
      const uri = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(codexText(part.url));
      return uri ? [{ uri: uri[0], source: 'message', name: uri[1] === 'image/png' ? 'image.png' : 'image.jpg' }] : [];
    });
    const requested = codexText(params.clientUserMessageId);
    const id = requested || randomUUID();
    const service = await this.connect();
    if (this.turn || this.pendingEvents) throw new CodexRejected('当前轮仍在运行，请稍候再试');
    const events: Frame[] = this.pendingEvents = [];
    // The service requires user message ids to start with "msg_"; the prefix is stripped back when history is read.
    // Prompt ids are idempotent on the service, so a redelivered command never sends twice.
    try {
      await openCodeRequest(service, 'POST', `/api/session/${encodeURIComponent(this.threadId)}/prompt`,
        { id: 'msg_' + id, text, ...(files.length ? { files } : {}) });
      this.turn = id;
      const turn = { id, status: 'inProgress' };
      this.emit('turn/started', { turn });
      this.emit('item/completed', { turnId: id, item: { id, clientId: id, type: 'userMessage',
        content: inputs.filter((part) => part.type === 'text') } });
      return { turn };
    } catch (error) {
      if (error instanceof OpenCodeError && error.status === 404) throw new CodexRejected('找不到 OpenCode 原会话，无法恢复');
      if (error instanceof CodexRejected) throw new CodexRejected('OpenCode 拒绝发送，请检查本机模型和会话设置');
      this.disconnect();
      throw error;
    } finally { this.replay(events); }
  }

  private receive(event: Frame) {
    const type = codexText(event.type);
    const data = asObject(event.data);
    if (this.closing || !this.threadId || codexText(data.sessionID) !== this.threadId) return;
    if (this.pendingEvents) {
      this.pendingEvents.push(event);
      if (this.pendingEvents.length > HARNESS_EVENTS) this.pendingEvents.shift();
      return;
    }
    if (type === 'session.execution.started') {
      if (!this.turn) void this.adoptForeignTurn().catch(() => this.disconnect());
      return;
    }
    if (type === 'session.execution.succeeded' || type === 'session.execution.failed' || type === 'session.execution.interrupted') {
      const turn = this.turn;
      this.turn = null;
      if (!turn) return;
      const status = type === 'session.execution.succeeded' ? 'completed'
        : type === 'session.execution.interrupted' ? 'interrupted' : 'failed';
      const detail = asObject(data.error);
      const modelIssue = /model|variant/i.test([codexText(detail.message), codexText(detail._tag), codexText(detail.code)].join(' '));
      this.toolStarted.clear();
      this.emit('turn/completed', { turn: { id: turn, status, ...(status === 'failed' ? {
        error: modelIssue ? 'OpenCode 模型或思考档位不可用，请刷新会话设置并检查本机模型' : 'OpenCode 当前轮执行失败',
      } : {}) } });
      return;
    }
    const turn = this.turn;
    if (!turn) return;
    if (type === 'session.text.started' && typeof data.ordinal === 'number') {
      this.emit('item/started', { turnId: turn, item: { id: textItemId(data), type: 'agentMessage', text: '' } });
    } else if (type === 'session.text.delta' && typeof data.ordinal === 'number') {
      this.emit('item/agentMessage/delta', { turnId: turn, itemId: textItemId(data), delta: codexText(data.delta) });
    } else if (type === 'session.text.ended' && typeof data.ordinal === 'number') {
      this.emit('item/completed', { turnId: turn, item: { id: textItemId(data), type: 'agentMessage',
        text: codexText(data.text).slice(0, 24_000), phase: 'final_answer' } });
    } else if (type === 'session.tool.called') {
      const id = codexText(data.id);
      const kind = openCodeToolKind(codexText(data.name), asObject(data.input));
      if (id && kind) {
        this.toolStarted.set(id, { id, ...kind });
        this.emit('item/started', { turnId: turn, item: { id, ...kind } });
      }
    } else if (type === 'session.tool.success' || type === 'session.tool.error') {
      const id = codexText(data.id);
      const base = this.toolStarted.get(id);
      if (!id || !base) return;
      this.toolStarted.delete(id);
      const result = type === 'session.tool.success' ? openCodeToolResult({ content: data.content, metadata: data.metadata })
        : { aggregatedOutput: codexText(asObject(data.error).message).slice(0, 4_000) };
      this.emit('item/completed', { turnId: turn,
        item: { ...base, ...result, status: type === 'session.tool.success' ? 'completed' : 'failed' } });
    } else if (type === 'permission.asked') {
      this.approval(data, turn);
    } else if (type === 'permission.replied') {
      const id = codexText(data.requestID);
      if (id) this.emit('serverRequest/resolved', { requestId: id });
    }
  }

  private approval(data: Frame, turnId: string) {
    const id = codexText(data.id);
    if (!id) return;
    const action = codexText(data.action);
    const resources = Array.isArray(data.resources) ? data.resources.map(codexText) : [];
    const patterns = Array.isArray(data.save) ? data.save.map(codexText).filter(Boolean) : [];
    const method = action === 'shell' ? 'item/commandExecution/requestApproval'
      : ['edit', 'write', 'patch', 'multiedit'].includes(action) ? 'item/fileChange/requestApproval' : 'item/tool/requestApproval';
    this.emit(method, {
      turnId,
      command: method === 'item/commandExecution/requestApproval' ? resources.join(' ') : '',
      description: [action, ...(method === 'item/commandExecution/requestApproval' ? [] : resources), ...patterns].join('\n'),
      availableDecisions: ['accept', 'decline'],
      projectApproval: patterns.length > 0,
    }, id);
  }

  private toolStarted = new Map<string, Frame>();

  async reply(id: string | number, result: Frame) {
    const key = String(id);
    const decision = result.optionId ?? (result.decision === 'accept' ? 'once' : result.decision === 'decline' ? 'reject' : null);
    if (decision !== 'once' && decision !== 'always' && decision !== 'reject') throw new CodexRejected('这条权限请求已处理或决定无效');
    const service = await this.connect();
    await openCodeRequest(service, 'POST',
      `/api/session/${encodeURIComponent(this.threadId)}/permission/${encodeURIComponent(key)}/reply`, { decision })
      .catch((error: unknown) => {
        if (error instanceof OpenCodeError && error.status === 404) throw new CodexRejected('这条权限请求已处理');
        throw error;
      });
    this.emit('serverRequest/resolved', { requestId: key });
  }

  async unsupported(_id: string | number) { /* The shared service rejects unknown requests itself. */ }

  async close() {
    this.closing = true;
    this.stream.abort();
  }
}

function textItemId(data: Frame) {
  // OpenCode numbers text fragments independently of reasoning/tool parts; history must use the same ordinal.
  return `${codexText(data.assistantMessageID)}#${typeof data.ordinal === 'number' ? data.ordinal : 0}`;
}

/** Reasoning levels are variant ids: raw catalog entries carry "variants", mapped options carry codex-shaped efforts. */
function variantEfforts(option: Frame) {
  const mapped = codexItems(option.supportedReasoningEfforts).map((effort) => codexText(effort.reasoningEffort));
  const ids = mapped.length ? mapped : codexItems(option.variants).map((variant) => codexText(variant.id));
  return [...new Set(ids)].filter(Boolean);
}
