import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

if (process.argv.includes('--version')) {
  console.log('codex-cli 0.166.0');
  process.exit();
}

let threadId = 'fixture-thread';
const historyPath = process.env.HARNESS_TEST_HISTORY;
const library = process.env.HARNESS_TEST_LIBRARY;
const turnsLog = process.env.HARNESS_TEST_TURNS;
const providerArg = process.argv.find((arg) => arg.startsWith('model_provider='));
const modelProvider = providerArg ? JSON.parse(providerArg.slice('model_provider='.length)) : 'fixture-codex';
const file = (id) => join(library, encodeURIComponent(id) + '.json');
const read = (path) => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
const get = (id) => library ? read(file(id)) : id === threadId ? { thread, turns: read(historyPath) ?? [] } : undefined;
let thread = { id: threadId, cwd: process.cwd(), updatedAt: 0 };
let history = read(historyPath) ?? [];
let active;
let requestId = 800;

const send = (data) => console.log(JSON.stringify(data));
const reply = (id, result) => send({ id, result });
const sessionInfo = () => ({ thread, modelProvider, ...(process.env.HARNESS_TEST_CODEX_NO_MODEL ? {} : { model: thread.model ?? 'fixture-default' }),
  reasoningEffort: thread.effort ?? 'medium', sandbox: { type: 'workspaceWrite' } });
const notify = (method, params) => send({ method, params: { threadId, ...params } });
const persist = () => library ? writeFileSync(file(threadId), JSON.stringify({ thread, turns: history }))
  : writeFileSync(historyPath, JSON.stringify(history));
function log(kind) { appendFileSync(process.env.HARNESS_TEST_CALLS, kind + '\n'); }
function pushUser(params) {
  const item = { type: 'userMessage', id: params.clientUserMessageId, clientId: params.clientUserMessageId, content: params.input };
  active.items.push(item);
  persist();
  notify('item/completed', { turnId: active.id, item });
}
function finish(status) {
  active.status = status;
  persist();
  notify('turn/completed', { turn: active });
  active = undefined;
}
async function diagramTurn(current) {
  const directory = dirname(historyPath);
  const command = { type: 'commandExecution', id: 'draw-' + current.id, status: 'inProgress', command: 'draw fixture' };
  const commentary = { type: 'agentMessage', id: 'intro-' + current.id, phase: 'commentary', text: '我先生成架构图。' };
  const append = (item) => { current.items.push(item); persist(); notify('item/completed', { turnId: current.id, item }); };
  const output = (delta) => notify('item/commandExecution/outputDelta', { turnId: current.id, itemId: command.id, delta });
  async function gate(name) {
    while (active === current && !existsSync(join(directory, name))) await new Promise((resolve) => setTimeout(resolve, 35));
    return active === current;
  }
  append(commentary);
  notify('item/started', { turnId: current.id, item: command });
  output('正在画框\n');
  if (!await gate('diagram-next')) return;
  output('连线已写入\n');
  if (!await gate('diagram-finish')) return;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60">'
    + '<defs><style>rect{fill:#416d5a} .label{fill:#fff;font-size:17px}</style></defs>'
    + '<rect x="1" y="1" width="118" height="58"/><text class="label" x="12" y="34">Dovun</text></svg>';
  writeFileSync(join(process.cwd(), 'architecture.svg'), svg);
  append({ ...command, status: 'completed', exitCode: 0, aggregatedOutput: '正在画框\n连线已写入\n' });
  append({ type: 'fileChange', id: 'file-' + current.id, status: 'completed', changes: [{ path: 'architecture.svg' }] });
  const final = { type: 'agentMessage', id: 'final-' + current.id, phase: 'final_answer' };
  const prose = '画好了。[查看架构图](architecture.svg)';
  const directive = '\uE200visualize\uE202{"path":"/private/tmp/architecture.html","title":"Dovun"}\uE201';
  notify('item/started', { turnId: current.id, item: { ...final, text: '' } });
  notify('item/agentMessage/delta', { turnId: current.id, itemId: final.id, delta: prose + '\n\n' + directive.slice(0, -1) });
  if (!await gate('diagram-reply')) return;
  append({ ...final, text: prose + '\n\n' + directive + '\n\n```svg\n' + svg + '\n```' });
  finish('completed');
}
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const { id, method, params } = request;
  switch (method) {
    case 'initialize': reply(id, { userAgent: 'fixture' }); break;
    case 'initialized': break;
    case 'model/list':
      reply(id, { data: [
        { model: 'fixture-default', displayName: '常规模型', defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
        { model: 'fixture-precise', displayName: '精细模型', defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
      ] });
      break;
    case 'collaborationMode/list': reply(id, { data: [{ mode: 'default' }, { mode: 'plan' }] }); break;
    case 'configRequirements/read': reply(id, { requirements: null }); break;
    case 'thread/start':
      log('thread/start'); log('cwd ' + params.cwd);
      if (library) {
        threadId = randomUUID();
        thread = { id: threadId, cwd: params.cwd, updatedAt: Math.floor(Date.now() / 1000) };
        history = [];
      }
      reply(id, sessionInfo());
      break;
    case 'thread/name/set':
      thread.name = params.name;
      persist();
      reply(id, {});
      break;
    case 'thread/resume': {
      const stored = get(params.threadId);
      if (!stored) { send({ id, error: { code: -32602, message: 'fixture thread missing' } }); break; }
      if (stored.thread.modelProvider && stored.thread.modelProvider !== modelProvider) {
        send({ id, error: { code: -32600, message: 'original provider is required to resume' } }); break;
      }
      log('thread/resume'); log('resume ' + params.threadId);
      thread = stored.thread;
      threadId = thread.id;
      history = stored.turns;
      reply(id, sessionInfo());
      break;
    }
    case 'thread/read': {
      const stored = get(params.threadId);
      if (stored) reply(id, { thread: stored.thread });
      else send({ id, error: { code: -32602, message: 'fixture thread missing' } });
      break;
    }
    case 'thread/fork': {
      const stored = get(params.threadId);
      const index = params.lastTurnId ? stored?.turns.findIndex((turn) => turn.id === params.lastTurnId) : undefined;
      if (!library || !stored || index === -1) { send({ id, error: { code: -32602 } }); break; }
      const branch = { ...stored.thread, id: randomUUID(), modelProvider: params.modelProvider ?? modelProvider };
      writeFileSync(file(branch.id), JSON.stringify({ thread: branch, turns: index === undefined ? stored.turns : stored.turns.slice(0, index + 1) }));
      reply(id, { thread: branch, modelProvider: branch.modelProvider });
      break;
    }
    case 'thread/revert': {
      const index = history.findIndex((turn) => turn.id === params.beforeTurnId);
      if (index < 0 || active) { send({ id, error: { code: -32602 } }); break; }
      history = history.slice(0, index);
      persist();
      reply(id, sessionInfo());
      break;
    }
    case 'thread/list': {
      const all = library ? readdirSync(library).map((name) => read(join(library, name)).thread)
        .filter((thread) => Boolean(thread.archived) === (params.archived === true) &&
          (!params.includedThreadIds || params.includedThreadIds.includes(thread.id)))
        .sort((a, b) => b.updatedAt - a.updatedAt) : [];
      const offset = Number(params.cursor ?? 0);
      const data = all.slice(offset, offset + params.limit);
      reply(id, { data, nextCursor: offset + data.length < all.length ? String(offset + data.length) : null });
      break;
    }
    case 'project/list': {
      const projects = new Map();
      for (const name of library ? readdirSync(library) : []) {
        const { thread } = read(join(library, name));
        if (thread.projectId) projects.set(thread.projectId, { id: thread.projectId, roots: [{ path: thread.cwd }] });
      }
      reply(id, { data: [...projects.values()], nextCursor: null });
      break;
    }
    case 'thread/turns/list': {
      const rows = [...(params.threadId === threadId ? history : get(params.threadId)?.turns ?? [])].reverse();
      const offset = params.cursor ? rows.findIndex((row) => row.id === params.cursor) + 1 : 0;
      const data = rows.slice(offset, offset + params.limit);
      reply(id, { data, nextCursor: offset + data.length < rows.length ? data.at(-1).id : null });
      break;
    }
    case 'turn/start': {
      log('turn/start');
      if (turnsLog) appendFileSync(turnsLog, JSON.stringify({ ...params, provider: modelProvider }) + '\n');
      active = { id: 'turn-' + (history.length + 1), status: 'inProgress', items: [] };
      history.push(active);
      reply(id, { turn: active });
      notify('turn/started', { turn: active });
      pushUser(params);
      if (params.input[0].text === '画一张 SVG 测试图') {
        void diagramTurn(active);
      } else if (library && params.input[0].text.startsWith('完成测试：')) {
        const item = { type: 'agentMessage', id: 'reply-' + active.id, text: params.input[0].text + ' 已回复', phase: 'final_answer' };
        active.items.push(item);
        notify('item/completed', { turnId: active.id, item });
        finish('completed');
      } else if (params.input[0].text === 'permission') {
        send({ id: ++requestId, method: 'item/commandExecution/requestApproval', params: {
          itemId: 'command-item', threadId, turnId: active.id, command: 'printf fixture', availableDecisions: ['accept', 'decline'],
        } });
      } else {
        notify('item/agentMessage/delta', { itemId: 'response-' + active.id, turnId: active.id, delta: 'streamed ' });
      }
      break;
    }
    case 'turn/steer':
      log('turn/steer');
      reply(id, { turnId: active.id });
      pushUser(params);
      if (params.input[0].text === 'fill event cache') {
        for (let i = 0; i < 140; i++) {
          notify('item/agentMessage/delta', { itemId: 'response-' + active.id, turnId: active.id, delta: 'x' });
        }
      } else if (params.input[0].text === 'stream another chunk') {
        notify('item/agentMessage/delta', { itemId: 'response-' + active.id, turnId: active.id, delta: '新增正文' });
      }
      break;
    case 'turn/interrupt':
      log('turn/interrupt');
      reply(id, {});
      finish('interrupted');
      break;
    default:
      if (typeof request.result?.decision === 'string') {
        log('approval:' + request.result.decision);
        notify('serverRequest/resolved', { requestId: id });
        finish('completed');
      } else send({ id, error: { code: -32601, message: 'unsupported' } });
  }
}
