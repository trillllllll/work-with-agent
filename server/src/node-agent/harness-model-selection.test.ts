import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { HarnessController } from './harness-controller.js';
import {
  applyHarnessEvent, HARNESS_DSH_SETTINGS_FEATURE, HARNESS_FEATURE, HARNESS_SETTINGS_FEATURE, HARNESS_OPENCODE_SETTINGS_FEATURE, HARNESS_WORKSPACE_FEATURE, harnessCommandSchema, harnessEventForClient, harnessSnapshotForClient, harnessSyncSchema,
  type HarnessDelivery, type HarnessSettingsChange, type HarnessSnapshot, type HarnessSync,
} from './harness-protocol.js';
import { changeClaudeSelection, changeCodexSelection, codexTurnSettings, readClaudeSettings, readCodexSelection, readCodexSettings } from './harness-settings.js';
import { CodexAppServer, type HarnessRuntime } from './harness-codex.js';
import { ClaudeHarnessRuntime } from './harness-claude.js';
import { prisma } from '../infrastructure/prisma.js';
import { leaseHarness, queueHarnessCommand, readHarnessSession, subscribeHarness, syncHarness } from '../application/harness-sessions.js';

type Frame = Record<string, unknown>;
const nativeId = 'ses_model_less';
const readyModels = Array.from({ length: 85 }, (_, i) => ({ id: i === 84 ? 'deepseek-v4.1-flash' : 'fixture-' + i, providerID: 'fixture-provider', name: 'Fixture ' + i,
  ...(i === 84 ? { variants: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } : {}) }));
const modelId = 'fixture-provider/deepseek-v4.1-flash';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Simulate the native 2.x API at the fetch boundary. No network socket, actual Harness or production data. */
function nativeOpenCode(cwd: string, original: boolean) {
  vi.stubEnv('OPENCODE_SERVICE_URL', 'http://127.0.0.1:1');
  vi.stubEnv('OPENCODE_PASSWORD', '');
  vi.stubEnv('OPENCODE_DATA_DIR', cwd);
  const session: Frame = { id: nativeId, title: 'Synthetic conversation', location: { directory: cwd }, agent: 'build' };
  const history: Frame[] = original ? [
    { id: 'old-user', type: 'user', text: 'fixture history' },
    { id: 'old-answer', type: 'assistant', content: [{ type: 'text', text: 'fixture answer' }] },
    { id: 'old-idle', type: 'idle', outcome: 'succeeded' },
  ] : [];
  let running = false;
  let catalogue: 'empty' | 'failed' | 'ready' | 'replaced' = 'empty';
  let saveBehavior: 'accept' | 'reject' | 'ignore' = 'accept';
  let readFailure = false;
  let planAvailable = true;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let lastPrompt: string | undefined;
  const calls: Array<{ method: string; path: string; body?: Frame; modelAtPrompt?: unknown; agentAtPrompt?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    expect(url.origin).toBe('http://127.0.0.1:1');
    const method = init.method ?? 'GET', path = url.pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Frame : undefined;
    calls.push({ method, path, body, ...(path.endsWith('/prompt') ? { modelAtPrompt: session.model, agentAtPrompt: session.agent } : {}) });
    if (path === '/api/info') return Response.json({ version: '2.4.2' });
    if (path === '/api/event') return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        init.signal?.addEventListener('abort', () => { controller.close(); if (stream === controller) stream = undefined; }, { once: true });
      },
    }));
    if (path === '/api/model') {
      expect(url.searchParams.get('location[directory]')).toBe(cwd);
      if (catalogue === 'failed') return Response.json({ message: 'fixture offline' }, { status: 503 });
      return Response.json({ data: catalogue === 'empty' ? [] : catalogue === 'ready' ? readyModels
        : [{ id: 'new', providerID: 'new-provider', name: 'New model' }] });
    }
    if (path === '/api/session' && method === 'POST') {
      expect(body).toEqual({ location: { directory: cwd } });
      return Response.json({ data: session });
    }
    if (path === '/api/session/active') return Response.json({ data: running ? { [nativeId]: {} } : {} });
    if (path === '/api/session/' + nativeId) return readFailure
      ? Response.json({ message: 'raw private native details' }, { status: 503 }) : Response.json({ data: session });
    if (path === '/api/agent') return Response.json({ data: [{ id: 'build', mode: 'primary' }, ...(planAvailable ? [{ id: 'plan', mode: 'primary' }] : [])] });
    if (path.endsWith('/message')) return Response.json({ data: [...history].reverse() });
    if (path.endsWith('/permission')) return Response.json({ data: [] });
    if (method === 'POST' && path.endsWith('/model')) {
      const ref = body?.model as { id: string; providerID: string; variant?: string };
      expect(ref.id).not.toContain('#');
      if (saveBehavior === 'reject') return Response.json({ message: 'raw private native details' }, { status: 400 });
      if (saveBehavior === 'accept') session.model = ref;
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && path.endsWith('/agent')) {
      session.agent = body?.agent;
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && path.endsWith('/prompt')) {
      expect(running).toBe(false);
      running = true;
      lastPrompt = String(body?.id);
      history.push({ id: lastPrompt, type: 'user', text: body?.text });
      return Response.json({ data: { id: lastPrompt } });
    }
    throw new Error('Unexpected fixture call: ' + method + ' ' + path);
  }));
  return {
    calls, session, setSaveBehavior: (state: typeof saveBehavior) => { saveBehavior = state; },
    setReadFailure: (state: boolean) => { readFailure = state; }, setPlanAvailable: (state: boolean) => { planAvailable = state; }, sideEffects: () => calls.filter(({ method, path }) => method === 'POST' && /\/(model|prompt|agent)$/.test(path)),
    setCatalogue: (state: typeof catalogue) => { catalogue = state; },
    complete() {
      expect(running).toBe(true);
      running = false;
      history.push({ id: lastPrompt + '-answer', type: 'assistant', content: [{ type: 'text', text: 'fixture reply' }] },
        { id: lastPrompt + '-idle', type: 'idle', outcome: 'succeeded' });
      stream!.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ type: 'session.execution.succeeded', data: { sessionID: nativeId } }) + '\n\n'));
    },
  };
}

it.each(['new', 'original', 'new-first-choice'] as const)('configures a %s model-less OpenCode conversation through native API, revision and queue snapshots', async (source) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'dovun-model-picker-')));
  const native = nativeOpenCode(directory, source === 'original');
  let snapshot: HarnessSnapshot | undefined;
  const receipts = new Map<string, string>();
  const receiptErrors = new Map<string, string | undefined>();
  const sync = async (_id: string, frame: HarnessSync) => {
    expect(harnessSyncSchema.safeParse(frame).success).toBe(true);
    if (frame.type === 'snapshot') snapshot = frame;
    if (frame.type === 'events' && snapshot) {
      snapshot = { ...snapshot, seq: frame.events.at(-1)!.seq,
        view: frame.events.reduce((view, entry) => applyHarnessEvent(view, entry.event), snapshot.view) };
    }
    if (frame.type === 'receipt') { receipts.set(frame.commandId, frame.status); receiptErrors.set(frame.commandId, frame.error); }
    return {};
  };
  const controller = () => new HarnessController(directory, 'picker-node', [directory], sync, true, 'opencode');
  let app = controller();
  const sessionId = 'picker';
  const consume = (commands: HarnessDelivery['command'][] = []) => app.consume({
    sessionId, threadId: snapshot?.threadId ?? (source === 'original' ? nativeId : null),
    epoch: snapshot?.epoch ?? 0, snapshotRequested: true,
    ...(source === 'original' ? { nativeCwd: directory } : {}),
    commands: commands.map(command => ({ sessionId, command, expiresAt: new Date(Date.now() + 30_000).toISOString() })),
  }, true, true, true, true, true, true, true);
  const settings = () => snapshot!.view.settings!;
  const configure = async (commandId: string, changes: HarnessSettingsChange, revision = settings().revision) => {
    await consume([{ commandId, operation: 'configure', expectedEpoch: snapshot!.epoch, expectedSettingsRevision: revision, changes, nativeConfirmed: true }]);
    return receipts.get(commandId);
  };
  const send = async (commandId: string, operation: 'send' | 'enqueue' = 'send') => {
    await consume([{ commandId, operation, text: 'synthetic prompt', expectedEpoch: snapshot!.epoch, expectedSettingsRevision: settings().revision }]);
    expect(receipts.get(commandId)).toBe('accepted');
  };
  const finished = (id: string) => vi.waitFor(() => expect(snapshot?.view.turn).toMatchObject({ id, status: 'completed' }), { timeout: 3000 });
  try {
    await consume(source !== 'original' ? [{ operation: 'start', commandId: 'create', cwd: directory }] : []);
    expect(settings()).toMatchObject({ model: null, revision: 0, models: [], catalogAvailable: true });
    if (source === 'original') expect(snapshot!.view.messages.map((message) => message.text)).toEqual(['fixture history', 'fixture answer']);
    expect(native.sideEffects()).toEqual([]);
    native.setCatalogue('failed');
    expect(await configure('catalog-error', {})).toBe('rejected');
    expect(settings()).toMatchObject({ model: null, revision: 0, models: [], catalogAvailable: false });
    native.setCatalogue('ready');
    expect(await configure('catalog-ready', {})).toBe('accepted');
    expect(settings()).toMatchObject({ model: null, revision: 0, catalogAvailable: true });
    expect(settings().models).toHaveLength(85);
    expect(native.sideEffects()).toEqual([]);

    if (source === 'new-first-choice') {
      expect(snapshot?.view.messages).toEqual([]);
      expect(await configure('first-choice', { model: modelId, effort: 'high', mode: 'plan' })).toBe('accepted');
      // A save must be native and confirmed before any prompt.
      expect(native.sideEffects().map(({ path }) => path.split('/').at(-1))).toEqual(['agent', 'model']);
      expect(native.session.model).toEqual({ providerID: 'fixture-provider', id: 'deepseek-v4.1-flash', variant: 'high' });
      expect(native.session.agent).toBe('plan');
      await send('first-prompt');
      expect(native.sideEffects().at(-1)).toMatchObject({ modelAtPrompt: native.session.model, agentAtPrompt: 'plan' });
      native.complete();
      await finished('first-prompt');
      return;
    }
    // A model-less queue cannot be replayed with a different explicit model.
    await send('use-native-default');
    await send('queued-default', 'enqueue');
    expect(snapshot!.view.queue?.items[0].settings).toMatchObject({ model: null, revision: 0 });
    expect(await configure('select-too-early', { model: modelId })).toBe('rejected');
    expect(native.sideEffects().map(({ path }) => path.split('/').at(-1))).toEqual(['prompt']);
    native.complete();
    await vi.waitFor(() => expect(native.sideEffects()).toHaveLength(2), { timeout: 3000 });
    native.complete();
    await finished('queued-default');
    await vi.waitFor(() => expect(snapshot?.view.queue?.items).toEqual([]));
    expect(native.sideEffects().map(({ path }) => path.split('/').at(-1))).toEqual(['prompt', 'prompt']);

    expect(await configure('select', { model: modelId, effort: 'high', mode: 'plan' })).toBe('accepted');
    expect(settings()).toMatchObject({ model: modelId, effort: 'high', mode: 'plan', revision: 1 });
    expect(native.session.model).toEqual({ providerID: 'fixture-provider', id: 'deepseek-v4.1-flash', variant: 'high' });
    expect(native.session.agent).toBe('plan');
    const afterSave = native.sideEffects().length;
    expect(await configure('same-model', { model: modelId })).toBe('accepted');
    expect(settings().revision).toBe(1);
    expect(await configure('stale-model', { model: 'fixture-provider/fixture-0' }, 0)).toBe('rejected');
    expect(await configure('bad-effort', { model: 'fixture-provider/fixture-0', effort: 'high' })).toBe('rejected');
    expect(native.sideEffects()).toHaveLength(afterSave);

    // Native rejection and a false 204 cannot create a committed Dovun selection;
    // changing both model and mode must compensate the already-applied agent.
    for (const behavior of ['reject', 'ignore'] as const) {
      native.setSaveBehavior(behavior);
      expect(await configure('failed-' + behavior, { model: 'fixture-provider/fixture-0', effort: null, mode: 'default' })).toBe('rejected');
      expect(settings()).toMatchObject({ model: modelId, effort: 'high', mode: 'plan', revision: 1 });
      expect(native.session.agent).toBe('plan');
      expect(receiptErrors.get('failed-' + behavior)).not.toContain('raw private native details');
    }
    native.setSaveBehavior('accept');
    await app.close(true);
    app = controller();
    await consume();
    expect(settings()).toMatchObject({ model: modelId, effort: 'high', mode: 'plan', revision: 1 });

    // Captured queue selection remains high/plan after a subsequently confirmed save.
    await send('running');
    await send('queued-high', 'enqueue');
    expect(snapshot!.view.queue?.items[0].settings).toMatchObject({ model: modelId, effort: 'high', mode: 'plan', revision: 1 });
    expect(await configure('new-config', { model: 'fixture-provider/fixture-0', effort: null, mode: 'default' })).toBe('accepted');
    expect(native.session.model).toEqual({ providerID: 'fixture-provider', id: 'fixture-0' });
    native.complete();
    await vi.waitFor(() => expect(native.sideEffects().at(-1)).toMatchObject({ path: expect.stringMatching(/prompt$/),
      modelAtPrompt: { providerID: 'fixture-provider', id: 'deepseek-v4.1-flash', variant: 'high' }, agentAtPrompt: 'plan' }));
    await configure('refresh-during-queue', {});
    expect(settings()).toMatchObject({ model: 'fixture-provider/fixture-0', effort: null, mode: 'default', revision: 2 });
    await app.close(true);
    app = controller();
    await consume();
    expect(settings()).toMatchObject({ model: 'fixture-provider/fixture-0', effort: null, mode: 'default', revision: 2 });
    native.complete();
    await finished('queued-high');
    await vi.waitFor(() => expect(native.session.model).toEqual({ providerID: 'fixture-provider', id: 'fixture-0' }));
    expect(native.session.agent).toBe('build');
    await vi.waitFor(() => expect(snapshot?.view.queue?.items).toEqual([]));
    // Wait until the restoration work releases the command gate.
    await vi.waitFor(async () => { await consume(); expect(settings().revision).toBe(2); });
    await send('new-prompt');
    expect(native.sideEffects().at(-1)).toMatchObject({ modelAtPrompt: { providerID: 'fixture-provider', id: 'fixture-0' }, agentAtPrompt: 'build' });
    native.complete();
    await finished('new-prompt');

    // Mac changes outside Dovun; stale saves cannot silently overwrite it.
    native.session.model = { providerID: 'fixture-provider', id: 'deepseek-v4.1-flash', variant: 'max' };
    expect(await configure('stale-external', { model: 'fixture-provider/fixture-0' })).toBe('rejected');
    expect(settings()).toMatchObject({ model: modelId, effort: 'max', revision: 3 });
    native.setReadFailure(true);
    expect(await configure('read-failure', {})).toBe('rejected');
    native.setReadFailure(false);
    expect(await configure('read-retry', {})).toBe('accepted');
    expect(settings()).toMatchObject({ model: modelId, effort: 'max', revision: 3 });

    // Legacy native id: refresh is read-only, a coherent save repairs the exact same model.
    native.session.model = { providerID: 'fixture-provider', id: 'deepseek-v4.1-flash#high' };
    expect(await configure('legacy-refresh', {})).toBe('accepted');
    expect(settings()).toMatchObject({ model: modelId, effort: 'high', revision: 4 });
    expect(native.session.model).toEqual({ providerID: 'fixture-provider', id: 'deepseek-v4.1-flash#high' });
    if (source === 'original') {
      await send('repair-on-send');
      expect(native.sideEffects().at(-1)).toMatchObject({ modelAtPrompt: { providerID: 'fixture-provider', id: 'deepseek-v4.1-flash', variant: 'high' } });
      native.complete();
      await finished('repair-on-send');
    } else expect(await configure('legacy-repair', { model: modelId, effort: 'high', mode: 'default' })).toBe('accepted');
    expect(native.session.model).toEqual({ providerID: 'fixture-provider', id: 'deepseek-v4.1-flash', variant: 'high' });
    expect(await configure('reset-effort', { model: modelId, effort: null, mode: 'default' })).toBe('accepted');
    expect(native.session.model).toEqual({ providerID: 'fixture-provider', id: 'deepseek-v4.1-flash' });
    native.setCatalogue('failed');
    await configure('failed-after-choice', {});
    expect(settings()).toMatchObject({ model: modelId, revision: 5, catalogAvailable: false });
    native.setCatalogue('replaced');
    await configure('catalog-replaced', {});
    expect(settings()).toMatchObject({ model: modelId, revision: 5, models: [{ id: 'new-provider/new' }] });
    expect(await configure('unavailable', { model: 'fixture-provider/fixture-0' })).toBe('rejected');
    expect(await configure('replace', { model: 'new-provider/new' })).toBe('accepted');
    expect(settings()).toMatchObject({ model: 'new-provider/new', revision: 6 });
    native.setPlanAvailable(false);
    expect(await configure('refresh-native-capabilities', {})).toBe('accepted');
    expect(settings().planAvailable).toBe(false);
    const beforeUnsupportedMode = native.sideEffects().length;
    expect(await configure('unsupported-native-mode', { mode: 'plan' })).toBe('rejected');
    expect(native.sideEffects()).toHaveLength(beforeUnsupportedMode);
    expect(native.calls.filter((call) => call.method === 'POST' && call.path === '/api/session')).toHaveLength(source === 'original' ? 0 : 1);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it('keeps the known model separately, adopts no fallback, and projects legacy snapshots without invalid ids', async () => {
  const native = readCodexSelection({ sandbox: { type: 'readOnly' }, collaborationMode: { mode: 'plan' } });
  expect(native).toEqual({ model: null, effort: null, revision: 0, mode: 'plan', permission: 'readOnly' });
  const request = vi.fn(async (name: string) => name === 'model/list'
    ? { data: [{ model: 'native-model', displayName: 'Native model' }] } : { data: [{ mode: 'plan' }] });
  const app = { request } as unknown as HarnessRuntime;
  const view = await readCodexSettings(app, native);
  expect(view).toMatchObject({ model: null, models: [{ id: 'native-model' }], planAvailable: true, catalogAvailable: true });
  const override = codexTurnSettings(native, '/fixture', {}, true);
  expect(override).not.toHaveProperty('model');
  expect(override).not.toHaveProperty('effort');
  expect(override).not.toHaveProperty('collaborationMode');
  expect(override).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'never' });
  const known = changeCodexSelection(view, { model: 'native-model' });
  expect(known.revision).toBe(1);
  expect(codexTurnSettings(known, '/fixture', {}, true)).toMatchObject({ model: 'native-model', collaborationMode: { mode: 'plan', settings: { model: 'native-model' } } });
  const snapshot: HarnessSnapshot = { type: 'snapshot', threadId: 'thread', epoch: 1, seq: 1, view: {
    messages: [], approvals: [], turn: null, error: null, settings: view,
    queue: { revision: 1, items: [{ id: 'item', text: 'fixture', status: 'queued', settings: native }] },
  } };
  const modern = harnessSnapshotForClient(snapshot, true, true, true, true, true, true);
  expect(modern.view.settings?.model).toBeNull();
  expect(modern.view.queue?.items[0].settings?.model).toBeNull();
  expect(harnessSyncSchema.safeParse(modern).success).toBe(true);
  const legacy = harnessSnapshotForClient(snapshot, true, true, true, true, true);
  expect(legacy.view.settings).toBeUndefined();
  expect(legacy.view.queue?.items[0].settings).toBeUndefined();
  expect(harnessEventForClient({ kind: 'settings', settings: view }, true, true, true, true, true)).toBeNull();
  expect(harnessSnapshotForClient({ ...snapshot, view: { ...snapshot.view, settings: { ...view, ...known } } }, true, true, true).view.settings?.model).toBe('native-model');
  expect(harnessCommandSchema.safeParse({ commandId: 'clear', expectedEpoch: 1, operation: 'configure', expectedSettingsRevision: 0, changes: { model: null } }).success).toBe(false);
});

it.each([false, true])('uses Codex’s concrete model contract (missing native model: %s)', async (missing) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-codex-model-')));
  const stub = fileURLToPath(new URL('../../test/stub-harness-codex.mjs', import.meta.url));
  const nativeCalls = join(root, 'turns.jsonl');
  vi.stubEnv('DOVUN_CODEX_BIN', stub);
  vi.stubEnv('CODEX_HOME', root);
  vi.stubEnv('HARNESS_TEST_CALLS', join(root, 'calls'));
  vi.stubEnv('HARNESS_TEST_HISTORY', join(root, 'history'));
  vi.stubEnv('HARNESS_TEST_TURNS', nativeCalls);
  vi.stubEnv('HARNESS_TEST_CODEX_NO_MODEL', missing ? '1' : '');
  const app = await CodexAppServer.open(root, () => undefined, () => undefined);
  try {
    const started = await app.request('thread/start', { cwd: root });
    const selection = readCodexSelection(started);
    expect(selection.model).toBe(missing ? null : 'fixture-default');
    const view = await readCodexSettings(app, selection, undefined, true);
    expect(view.models.map(({ id }) => id)).toEqual(['fixture-default', 'fixture-precise']);
    expect(view.planAvailable).toBe(true);
    const changes = missing ? selection : changeCodexSelection(view, { model: 'fixture-precise', effort: 'high' });
    const result = await app.request('turn/start', { threadId: 'fixture-thread', input: [{ type: 'text', text: 'synthetic' }],
      ...codexTurnSettings(changes, root, { type: 'workspaceWrite', writableRoots: [root] }, true) });
    expect(result.turn).toMatchObject({ status: 'inProgress' });
    const params = JSON.parse((await readFile(nativeCalls, 'utf8')).trim());
    if (missing) {
      expect(params).not.toHaveProperty('model');
      expect(params).not.toHaveProperty('collaborationMode');
    } else expect(params).toMatchObject({ model: 'fixture-precise', effort: 'high', collaborationMode: { mode: 'default',
      settings: { model: 'fixture-precise' } } });
    expect(params).toMatchObject({ approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [root] } });
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

it('refreshes Claude’s native initializer catalogue without sending or changing the original session', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-claude-model-')));
  const stub = fileURLToPath(new URL('../../test/stub-harness-claude.mjs', import.meta.url));
  const calls = join(root, 'calls.jsonl'), catalogue = join(root, 'catalogue.json');
  vi.stubEnv('DOVUN_CLAUDE_BIN', stub);
  vi.stubEnv('CLAUDE_CONFIG_DIR', root);
  vi.stubEnv('HARNESS_TEST_CLAUDE_CALLS', calls);
  vi.stubEnv('HARNESS_TEST_CLAUDE_CATALOG', catalogue);
  await writeFile(catalogue, '[]');
  const notifications: Array<{ method: string; params: Frame }> = [];
  const app = new ClaudeHarnessRuntime(root, (method, params) => notifications.push({ method, params }), () => undefined);
  const readCalls = async () => (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  try {
    const started = await app.request('thread/start', { cwd: root });
    const selection = readCodexSelection(started);
    expect(selection.model).toBe('default');
    expect(await readClaudeSettings(app, selection, true)).toMatchObject({ model: 'default', models: [], catalogAvailable: true });
    await writeFile(catalogue, JSON.stringify([{ value: 'default', displayName: 'Default' }, { value: 'legacy', displayName: 'Legacy' }]));
    const view = await readClaudeSettings(app, selection, true, false, true);
    expect(view).toMatchObject({ model: 'default', revision: 0, catalogAvailable: true, models: [{ id: 'default' }, { id: 'legacy' }] });
    expect((await readCalls()).map(({ subtype }) => subtype)).toEqual(['initialize', 'initialize']);
    const selected = changeClaudeSelection(view, { model: 'legacy' });
    await app.request('turn/start', { threadId: (started.thread as Frame).id, input: [{ type: 'text', text: 'synthetic' }],
      ...codexTurnSettings(selected, root, {}, true, false), permissionMode: selected.permissionMode });
    await vi.waitFor(() => expect(notifications.some(({ method }) => method === 'turn/completed')).toBe(true));
    const native = await readCalls();
    expect(native.filter(({ subtype }) => subtype === 'set_model')).toEqual([{ type: 'control_request', subtype: 'set_model', model: 'legacy' }]);
    expect(native.find(({ type }) => type === 'user')).toMatchObject({ model: 'legacy', permissionMode: 'default' });
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

it('relays model-less settings to negotiated clients, hides them from v1 clients, and rejects stale revisions', async () => {
  const now = new Date().toISOString();
  const node = await prisma.agentNode.create({ data: {
    name: 'Synthetic model picker', tokenHash: randomUUID(), createdAt: now, updatedAt: now, lastSeenAt: now,
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE, harnessSettings: HARNESS_SETTINGS_FEATURE,
      harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: ['codex'] }),
  } });
  const row = await prisma.harnessSession.create({ data: {
    nodeId: node.id, activeNodeId: node.id, startCommandId: randomUUID(), locationId: 'fixture-location',
    projectName: 'Fixture project', title: 'Fixture session', createdAt: now, updatedAt: now,
  } });
  const model = { id: 'fixture', label: 'Fixture', efforts: [], defaultEffort: null };
  const settings = { ...readCodexSelection({}), models: [model], catalogAvailable: true, planAvailable: false };
  const initial: HarnessSnapshot = { type: 'snapshot', threadId: 'fixture-thread', epoch: 1, seq: 0,
    view: { messages: [], turn: null, approvals: [], error: null, settings } };
  const modern: unknown[] = [], legacy: unknown[] = [];
  const unmodern = subscribeHarness(row.id, null, event => modern.push(event), true, false, true, true, false, false, true);
  const unlegacy = subscribeHarness(row.id, null, event => legacy.push(event), true, false, true, true);
  try {
    await syncHarness(node, row.id, initial);
    expect(modern.at(-1)).toMatchObject({ type: 'snapshot', view: { settings: { model: null, revision: 0 } } });
    expect(legacy.at(-1)).toMatchObject({ type: 'snapshot', view: { messages: [] } });
    expect(legacy.at(-1)).not.toHaveProperty('view.settings');
    expect((await readHarnessSession(row.id, true, true, true, false, false, true)).snapshot?.view.settings?.model).toBeNull();
    expect((await readHarnessSession(row.id, true, true, true)).snapshot?.view.settings).toBeUndefined();
    const command = { commandId: 'choose', operation: 'configure', expectedEpoch: 1, expectedSettingsRevision: 0, changes: { model: model.id } };
    expect(await queueHarnessCommand(row.id, command)).toMatchObject({ status: 'queued' });
    const chosen = { ...settings, ...changeCodexSelection(settings, command.changes) };
    await syncHarness(node, row.id, { type: 'events', epoch: 1, events: [{ seq: 1, event: { kind: 'settings', settings: chosen } }] });
    expect(modern.at(-1)).toMatchObject({ type: 'event', event: { settings: { model: model.id, revision: 1 } } });
    expect(legacy.at(-1)).toMatchObject({ type: 'event', event: { settings: { model: model.id, revision: 1 } } });
    await expect(queueHarnessCommand(row.id, { ...command, commandId: 'stale' })).rejects.toMatchObject({ code: 'HARNESS_SETTINGS_STALE' });
    // If the native session stops reporting model metadata, v1 subscribers must lose the old view.
    await syncHarness(node, row.id, { type: 'events', epoch: 1, events: [{ seq: 2, event: { kind: 'settings', settings: { ...settings, revision: 2 } } }] });
    expect(modern.at(-1)).toMatchObject({ type: 'event', event: { settings: { model: null, revision: 2 } } });
    expect(legacy.at(-1)).toMatchObject({ type: 'snapshot', seq: 2 });
    expect(legacy.at(-1)).not.toHaveProperty('view.settings');
    // Disconnect protections still apply when the model is unknown.
    await syncHarness(node, row.id, { type: 'unavailable', epoch: 1, error: 'fixture offline' });
    await expect(queueHarnessCommand(row.id, { ...command, commandId: 'offline', expectedSettingsRevision: 2 })).rejects.toMatchObject({ code: 'HARNESS_SESSION_STALE' });
  } finally {
    unmodern(); unlegacy();
    await prisma.harnessCommand.deleteMany({ where: { sessionId: row.id } });
    await prisma.harnessSession.delete({ where: { id: row.id } });
    await prisma.agentNode.delete({ where: { id: node.id } });
  }
});

it.each([
  ['opencode', 'openCodeSettingsConfirmed', { harnessOpenCodeSettings: HARNESS_OPENCODE_SETTINGS_FEATURE }],
  ['dsh', 'dshSettingsConfirmed', { harnessDshSettings: HARNESS_DSH_SETTINGS_FEATURE }],
] as const)('advertises native-confirmed %s settings and dispatches saves only to a capable executor', async (harness, capability, upgradeCapability) => {
  const now = new Date().toISOString();
  const legacy = { harnessSessions: HARNESS_FEATURE, harnessSettings: HARNESS_SETTINGS_FEATURE,
    harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: [harness] };
  const node = await prisma.agentNode.create({ data: { name: 'Synthetic Mac', tokenHash: randomUUID(),
    capabilitiesJson: JSON.stringify(legacy), createdAt: now, updatedAt: now, lastSeenAt: now } });
  const row = await prisma.harnessSession.create({ data: {
    harness, nodeId: node.id, activeNodeId: node.id, startCommandId: randomUUID(),
    locationId: 'fixture-location', projectName: 'Fixture project', title: 'Fixture', createdAt: now, updatedAt: now,
  } });
  const model = harness === 'dsh' ? '["stub","stub-model"]' : 'opencode/stub-model';
  const settings = { ...readCodexSelection({ model }), models: [
    { id: model, label: 'Fixture', defaultEffort: null, efforts: ['high'] },
  ], catalogAvailable: true, planAvailable: false };
  const command = { commandId: 'native-save', operation: 'configure', expectedEpoch: 1, expectedSettingsRevision: 0,
    nativeConfirmed: true, changes: { model, effort: 'high', ...(harness === 'opencode' ? { mode: 'default' } : {}) } };
  try {
    await syncHarness(node, row.id, { type: 'snapshot', threadId: nativeId, epoch: 1, seq: 0,
      view: { messages: [], turn: null, approvals: [], error: null, settings } });
    expect(await readHarnessSession(row.id)).toMatchObject({ [capability]: false, settingsAvailable: true });
    await expect(queueHarnessCommand(row.id, command)).rejects.toMatchObject({ code: 'HARNESS_SETTINGS_UNSUPPORTED' });
    const upgrade = () => prisma.agentNode.update({ where: { id: node.id }, data: {
      capabilitiesJson: JSON.stringify({ ...legacy, ...upgradeCapability }),
    } });
    await upgrade();
    expect(await readHarnessSession(row.id)).toMatchObject({ [capability]: true });
    expect(await queueHarnessCommand(row.id, command)).toMatchObject({ status: 'queued' });
    const refresh = { ...command, commandId: 'native-read', expectedSettingsRevision: 99, changes: {} };
    expect(await queueHarnessCommand(row.id, refresh)).toMatchObject({ status: 'queued' });
    await expect(queueHarnessCommand(row.id, { ...command, commandId: 'stale-save', expectedSettingsRevision: 99 }))
      .rejects.toMatchObject({ code: 'HARNESS_SETTINGS_STALE' });
    await prisma.agentNode.update({ where: { id: node.id }, data: { capabilitiesJson: JSON.stringify(legacy) } });
    expect((await leaseHarness(node.id, node.tokenHash))?.commands).toEqual([]);
    await upgrade();
    const delivered = (await leaseHarness(node.id, node.tokenHash))?.commands.map((delivery) => delivery.command);
    expect(delivered).toHaveLength(2);
    expect(delivered).toEqual(expect.arrayContaining([command, refresh]));
  } finally {
    await prisma.harnessCommand.deleteMany({ where: { sessionId: row.id } });
    await prisma.harnessSession.delete({ where: { id: row.id } });
    await prisma.agentNode.delete({ where: { id: node.id } });
  }
});

it('does not turn a model-less Codex settings view into new model or permission overrides', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-codex-model-controller-')));
  vi.stubEnv('DOVUN_CODEX_BIN', fileURLToPath(new URL('../../test/stub-harness-codex.mjs', import.meta.url)));
  vi.stubEnv('CODEX_HOME', root);
  vi.stubEnv('HARNESS_TEST_CALLS', join(root, 'calls'));
  vi.stubEnv('HARNESS_TEST_HISTORY', join(root, 'history'));
  vi.stubEnv('HARNESS_TEST_TURNS', join(root, 'turns'));
  vi.stubEnv('HARNESS_TEST_CODEX_NO_MODEL', '1');
  let snapshot: HarnessSnapshot | undefined;
  const receipts = new Map<string, string>();
  const app = new HarnessController(root, 'codex-fixture', [root], async (_, frame) => {
    if (frame.type === 'snapshot') snapshot = frame;
    if (frame.type === 'events' && snapshot) snapshot = {
      ...snapshot, seq: frame.events.at(-1)!.seq, view: frame.events.reduce((view, entry) => applyHarnessEvent(view, entry.event), snapshot.view),
    };
    if (frame.type === 'receipt') receipts.set(frame.commandId, frame.status);
    return {};
  });
  const consume = (command: HarnessDelivery['command']) => app.consume({
    sessionId: 'codex-fixture', threadId: snapshot?.threadId ?? null, epoch: snapshot?.epoch ?? 0, snapshotRequested: true,
    commands: [{ sessionId: 'codex-fixture', command, expiresAt: new Date(Date.now() + 30_000).toISOString() }],
  }, true, true, true, true, false, false, true);
  try {
    await consume({ operation: 'start', commandId: 'start', cwd: root });
    expect(snapshot?.view.settings).toMatchObject({ model: null, revision: 0, planAvailable: true });
    const expectedEpoch = snapshot!.epoch;
    await consume({ operation: 'configure', commandId: 'plan-with-no-model', expectedEpoch, expectedSettingsRevision: 0, changes: { mode: 'plan' } });
    expect(receipts.get('plan-with-no-model')).toBe('rejected');
    await consume({ operation: 'send', commandId: 'default-model', expectedEpoch, expectedSettingsRevision: 0, text: 'synthetic prompt' });
    expect(receipts.get('default-model')).toBe('accepted');
    const sent = JSON.parse((await readFile(join(root, 'turns'), 'utf8')).trim());
    for (const key of ['model', 'effort', 'collaborationMode', 'sandboxPolicy', 'approvalPolicy']) expect(sent).not.toHaveProperty(key);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});
