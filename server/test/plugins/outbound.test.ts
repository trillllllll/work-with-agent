import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, afterAll, describe, it, expect, vi } from 'vitest';
import { app } from '../../src/app.js';
import { createOwnerBootstrapToken } from '../../src/application/security.js';
import { prisma } from '../../src/infrastructure/prisma.js';
import { AgentService, ModelAdapter } from '../../src/agent.js';
import { httpsEndpoint } from '../../src/plugins/catalog.js';
import { http } from './http.js';
import { definitions, ProjectFixtures } from './remote.js';

let remote: ProjectFixtures;
vi.mock('../../src/plugins/fetch.js', () => ({
  pluginFetch: (url: string, init?: RequestInit) => remote.fetch(url, init),
}));
let headers: Record<string, string>;
const request = (path: string, method = 'GET', data?: unknown) =>
  http(app, path.startsWith('/api/') ? path : '/api/plugins' + path, method, data, headers);
async function ok(path: string, method = 'GET', data?: unknown) {
  const r = await request(path, method, data);
  expect(r.status, r.text).toBe(200);
  return r.body.data;
}
const connect = async (provider = 'drive-synthetic', account = 'a') =>
  (await ok('/connections', 'POST', { provider, account })).id as string;
const discover = (id: string) => ok('/connections/' + id + '/discover', 'POST', {});
async function grant(
  connection: string,
  tool: string,
  args: Record<string, unknown>,
  subject = 'workbench',
  share = false,
  choices: Record<string, unknown>[] = [],
) {
  const selected = (await discover(connection)).tools.find((t: any) => t.name === tool);
  return (
    await ok('/connections/' + connection + '/grants', 'POST', {
      requestId: randomUUID(),
      tool,
      args,
      choices,
      subject,
      share,
      title: 'Reviewed ' + tool,
      fingerprint: selected.fingerprint,
      confirmCompute: tool === 'build',
    })
  ).id as string;
}
const run = (id: string, key = randomUUID()) => ok('/grants/' + id + '/calls', 'POST', { requestId: key });
beforeAll(async () => {
  vi.stubEnv('DOVUN_PLUGIN_CATALOG', JSON.stringify(definitions));
  vi.stubEnv('DOVUN_PLUGIN_TOKEN_GOOGLE_DRIVE', 'synthetic-A');
  vi.stubEnv('DOVUN_PLUGIN_TOKEN_CAD', 'synthetic-CAD');
  vi.stubEnv('DOVUN_PLUGIN_TOKEN_STOCK', 'synthetic-STOCK');
  vi.stubEnv('DOVUN_PLUGIN_TOKEN_A', 'synthetic-A');
  vi.stubEnv('DOVUN_PLUGIN_TOKEN_B', 'synthetic-B');
  const login = await http(app, '/api/v1/auth/session', 'POST', { bootstrapToken: createOwnerBootstrapToken() });
  expect(login.status, login.text).toBe(200);
  headers = { cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.body.data.csrfToken };
});
beforeEach(async () => {
  remote = new ProjectFixtures();
  // Only clear synthetic plugin accounts in this test database.
  const predicate = { connection: { provider: { in: definitions.map((d) => d.id) } } };
  await prisma.pluginInvocation.deleteMany({ where: { grant: predicate } });
  await prisma.pluginGrant.deleteMany({ where: predicate });
  await prisma.pluginConnection.deleteMany({ where: { provider: { in: definitions.map((d) => d.id) } } });
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
describe('owner API → outbound Streamable HTTP → independent projects', () => {
  it('requires owner authentication, CSRF and registered destinations', async () => {
    expect((await http(app, '/api/plugins')).status).toBe(401);
    expect((await http(app, '/api/plugins/connections', 'POST', {}, { cookie: headers.cookie })).status).toBe(403);
    expect(
      (
        await request('/connections', 'POST', {
          provider: 'drive-synthetic',
          account: 'a',
          endpoint: 'https://other.example/mcp',
        })
      ).status,
    ).toBe(400);
    expect((await request('/connections', 'POST', { provider: 'unregistered', account: 'a' })).status).toBe(403);
    for (const target of [
      'http://public.example/mcp',
      'https://localhost/x',
      'https://127.0.0.1/mcp',
      'https://name:secret@public.example/mcp',
      'https://public.example/mcp?token=x',
    ])
      expect(() => httpsEndpoint(target)).toThrow();
    expect(remote.calls).toHaveLength(0);
  });
  it('pages through discovery, keeps account credentials private, searches metadata and reads exact IDs', async () => {
    const a = await connect(),
      b = await connect('drive-synthetic', 'b');
    expect(await connect()).toBe(a);
    const discovery = await discover(a);
    expect(discovery.version).toBe('2025-11-25');
    expect(discovery.tools.map((t: any) => t.name)).toEqual(['search_files', 'read_file_content', 'trash_file']);
    expect(discovery.tools.at(-1).fingerprint).toBeNull();
    const readPolicy = discovery.tools.find((t: any) => t.name === 'read_file_content');
    expect(readPolicy.inputs.find((i: any) => i.name === 'fileId').required).toBe(true);
    const blank = await request('/connections/' + a + '/grants', 'POST', {
      requestId: randomUUID(),
      tool: 'read_file_content',
      args: {},
      subject: 'workbench',
      share: false,
      title: 'Missing ID',
      fingerprint: readPolicy.fingerprint,
    });
    expect(blank.status).toBe(400);
    const snapshot = await ok('/');
    expect(JSON.stringify(snapshot)).not.toMatch(/synthetic-A|synthetic-B|DOVUN_PLUGIN_TOKEN/);
    expect(snapshot.grants).toEqual([]);
    const search = await grant(a, 'search_files', { query: 'same' });
    const r = await run(search);
    expect(r.data.files.map((f: any) => [f.id, f.title])).toEqual([
      ['Ax', 'Same title'],
      ['Ay', 'Same title'],
    ]);
    expect(JSON.stringify(r)).not.toMatch(/PRIVATE|UNTRUSTED/);
    expect(remote.calls[0].args).toEqual({ query: 'same', excludeContentSnippets: true });
    const second = await run(await grant(a, 'search_files', { query: 'same', pageToken: r.data.nextPageToken }));
    expect(second.data.files.map((f: any) => f.id)).toEqual(['Az']);
    expect(second.data.nextPageToken).toBeUndefined();
    const body = await run(await grant(a, 'read_file_content', { fileId: 'Ay' }));
    expect(body.data.fileContent).toBe('TEXT-Ay');
    expect(JSON.stringify(body)).not.toContain('PRIVATE-COMMENT');
    expect(JSON.stringify(await ok('/calls/' + body.id))).not.toContain('TEXT-Ay');
    expect((await run(await grant(b, 'read_file_content', { fileId: 'Ay' }))).status).toBe('failed');
    expect(remote.calls.at(-1)?.token).toBe('Bearer synthetic-B');
    expect(remote.versions.has('2025-11-25')).toBe(true);
  });
  it('rejects a guessed personal grant and excludes a previously stored one from discovery and execution', async () => {
    const connectionId = await connect();
    const policy = (await discover(connectionId)).tools.find((tool: any) => tool.name === 'search_files');
    const requestId = randomUUID();
    const response = await request('/connections/' + connectionId + '/grants', 'POST', {
      requestId, fingerprint: policy.fingerprint, tool: 'search_files', args: { query: 'fixture' },
      title: 'Personal fixture', subject: 'personal', share: false,
    });
    expect(response.status).toBe(403);
    expect(await prisma.pluginGrant.findUnique({ where: { id: requestId } })).toBeNull();

    const id = await grant(connectionId, 'search_files', { query: 'fixture' });
    const receipt = await run(id);
    await prisma.pluginGrant.update({ where: { id }, data: { subject: 'personal' } });
    const conversation = await prisma.conversation.create({ data: { identityId: 'personal' } });
    const workspace = await prisma.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' } });
    const { assistantGrants, invoke } = await import('../../src/plugins/service.js');
    const callsBefore = remote.calls.length;
    expect(await assistantGrants('personal', conversation.id, workspace.workspaceId)).toEqual([]);
    await expect(invoke(id, 'personal', randomUUID())).rejects.toMatchObject({ code: 'PLUGIN_DENIED' });
    const catalog = await ok('/');
    expect(catalog.subjects).toEqual(['workbench', 'work', 'study']);
    expect(catalog.grants.map((g: { id: string }) => g.id)).not.toContain(id);
    expect(catalog.calls.map((c: { id: string }) => c.id)).not.toContain(receipt.id);
    expect((await ok('/connections/' + connectionId + '/calls')).items).toEqual([]);
    expect((await request('/calls/' + receipt.id)).status).toBe(403);
    expect(remote.calls).toHaveLength(callsBefore);
  });
  it('sends only literal filename searches to built-in Drive and requires a separate content grant', async () => {
    const id = await connect('google-drive', 'default');
    const approved = await grant(id, 'search_files', { query: 'Quarterly' });
    const result = await run(approved);
    expect(result.data.files).toEqual([{ id: 'Ax', title: 'Quarterly Plan' }]);
    expect(remote.calls.at(-1)?.args).toEqual({ query: "title contains 'Quarterly'", excludeContentSnippets: true });
    const queryLikeTitle = "other' or fullText contains 'body-only-word\\";
    const titleOnly = await grant(id, 'search_files', { query: 'body-only-word' }, 'work', true, [{ query: queryLikeTitle }]);
    const { invoke } = await import('../../src/plugins/service.js');
    expect((await invoke(titleOnly, 'work', randomUUID())).data).toEqual({ files: [] });
    expect(remote.calls.at(-1)?.args.query).toBe("title contains 'body-only-word'");
    const alternate = await invoke(titleOnly, 'work', randomUUID(), null, false, 1);
    expect(alternate.status).toBe('completed');
    expect(remote.calls.at(-1)?.args.query).toBe(
      String.raw`title contains 'other\' or fullText contains \'body-only-word\\'`,
    );
    expect(remote.calls.every((call) => call.name === 'search_files')).toBe(true);
    expect((await run(await grant(id, 'read_file_content', { fileId: 'Ay' }))).data.fileContent).toBe('TEXT-Ay');
  });
  it('revokes changed tool definitions, credentials and explicit grants while leaving new tools disabled', async () => {
    const id = await connect(),
      g = await grant(id, 'search_files', { query: 'safe' });
    remote.changed = true;
    remote.newTool = true;
    expect((await discover(id)).tools.at(-1).fingerprint).toBeNull();
    expect((await request('/grants/' + g + '/calls', 'POST', { requestId: randomUUID() })).status).toBe(403);
    const read = await grant(id, 'read_file_content', { fileId: 'Ax' });
    const r = await run(read);
    await ok('/grants/' + read, 'DELETE');
    expect((await request('/calls/' + r.id)).status).toBe(403);
    const next = await grant(id, 'read_file_content', { fileId: 'Ay' });
    vi.stubEnv('DOVUN_PLUGIN_TOKEN_A', 'synthetic-rotated');
    try {
      expect((await request('/grants/' + next + '/calls', 'POST', { requestId: randomUUID() })).status).toBe(409);
    } finally {
      vi.stubEnv('DOVUN_PLUGIN_TOKEN_A', 'synthetic-A');
    }
    expect((await request('/grants/' + next + '/calls', 'POST', { requestId: randomUUID() })).status).toBe(403);
  });
  it('binds access to server workspace identity and disables outstanding references', async () => {
    const c = await connect(),
      g = await grant(c, 'search_files', { query: 'one' }),
      r = await run(g);
    const workspace = await prisma.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' } });
    try {
      await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: randomUUID() } });
      expect((await ok('/')).accounts).toEqual([]);
      expect((await request('/calls/' + r.id)).status).toBe(403);
    } finally {
      await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: workspace.workspaceId } });
    }
    await ok('/connections/' + c, 'DELETE');
    expect((await request('/calls/' + r.id)).status).toBe(403);
  });
  it('resumes the same modelling job after reopening, returns versioned artifacts and only approved project links', async () => {
    const c = await connect('cad'),
      g = await grant(c, 'build', { shape: 'cube' });
    const calls = await Promise.all([run(g), run(g)]);
    expect(calls[0].id).toBe(calls[1].id);
    expect(remote.calls.filter((c) => c.name === 'build')).toHaveLength(1);
    const id = calls[0].id;
    expect((await ok('/')).calls.some((c: any) => c.id === id)).toBe(true);
    const reread = await ok('/calls/' + id);
    expect(reread.status).toBe('working');
    await ok('/calls/' + id + '/cancel', 'POST');
    expect((await ok('/calls/' + id + '/refresh', 'POST')).status).toBe('cancel_requested');
    remote.phase = 'ready';
    const done = await ok('/calls/' + id + '/refresh', 'POST');
    expect(done.artifacts).toEqual([
      {
        id: 'asset-7',
        name: 'Housing',
        mime: 'model/gltf-binary',
        version: 'r2',
        open: 'https://model.example/projects/view/asset-7',
      },
    ]);
    expect((await run(g)).id).toBe(id);
    expect(remote.calls.filter((c) => c.name === 'build')).toHaveLength(1);
    expect(
      remote.calls
        .filter((c) => ['inspect', 'assets', 'stop'].includes(c.name))
        .every((c) => c.args.ticket === 'remote-job-1'),
    ).toBe(true);
    expect(JSON.stringify(await ok('/calls/' + id))).not.toMatch(/PRIVATE|unregistered/);
  });
  it('preserves unknown outcomes across retries and handles an unfamiliar text-only server by configuration', async () => {
    const cad = await connect('cad'),
      g = await grant(cad, 'build', { shape: 'plane' });
    remote.loseResponse = true;
    const lost = await run(g);
    expect(lost.status).toBe('unknown');
    expect((await run(g)).id).toBe(lost.id);
    expect(remote.calls.filter((c) => c.name === 'build')).toHaveLength(1);
    const alien = await connect('alien', 'b');
    expect((await run(await grant(alien, 'lookup', { sku: 'P-9' }))).data).toBe('Stock P-9');
  });
  it('negotiates older MCP, rejects unsupported versions, and follows native SDK Tasks when advertised', async () => {
    remote.version = '2025-06-18';
    const c = await connect('cad');
    expect((await discover(c)).version).toBe('2025-06-18');
    remote.version = '2026-07-28';
    expect((await request('/connections/' + c + '/discover', 'POST', {})).status).toBe(502);
    remote.version = '2025-11-25';
    remote.native = true;
    const g = await grant(c, 'build', { shape: 'torus' });
    const r = await run(g);
    expect(r.status).toBe('working');
    const first = await ok('/calls/' + r.id + '/refresh', 'POST');
    expect(first.pollMs).toBe(5500);
    expect((await ok('/calls/' + r.id + '/cancel', 'POST')).status).toBe('cancel_requested');
    remote.phase = 'ready';
    expect((await ok('/calls/' + r.id + '/refresh', 'POST')).artifacts[0].id).toBe('mesh');
    expect(remote.calls.map((c) => c.name)).toEqual(['build']);
  });
  it('reads only an explicitly registered resource through its MCP account', async () => {
    const c = await connect('alien', 'b');
    const resources = (await discover(c)).tools.filter((t: any) => t.name.startsWith('resource:'));
    expect(resources.map((r: any) => r.label)).toEqual(['inventory://shelf/7']);
    const g = await grant(c, resources[0].name, {});
    expect((await run(g)).data.text).toBe('Seven widgets');
    remote.badResource = true;
    const invalid = await run(g);
    expect(invalid.status).toBe('unknown');
    expect(invalid.data).toBeUndefined();
  });
  it('suppresses results when permission is revoked while the project is working', async () => {
    const c = await connect(),
      g = await grant(c, 'read_file_content', { fileId: 'Ay' });
    let started!: () => void, release!: () => void;
    const start = new Promise<void>((r) => {
      started = r;
    });
    const finish = new Promise<void>((r) => {
      release = r;
    });
    remote.beforeResult = async () => {
      started();
      await finish;
    };
    const pending = request('/grants/' + g + '/calls', 'POST', { requestId: randomUUID() });
    await start;
    await ok('/grants/' + g, 'DELETE');
    release();
    const denied = await pending;
    expect(denied.status).toBe(403);
    expect(denied.text).not.toContain('TEXT-Ay');
    const stored = await prisma.pluginInvocation.findFirstOrThrow({ where: { grantId: g } });
    expect(stored.status).toBe('denied');
    expect(stored.receipt).toBe('{}');
  });
  it('blocks credential echoes even in explicitly selected fields', async () => {
    const c = await connect(),
      g = await grant(c, 'read_file_content', { fileId: 'Ax' });
    remote.echoCredential = true;
    const r = await run(g);
    expect(r.status).toBe('unknown');
    expect(JSON.stringify(r)).not.toContain('synthetic-A');
  });
  it('includes only approved fields in an explicitly shared model result', async () => {
    const c = await connect(),
      g = await grant(c, 'read_file_content', { fileId: 'Ax' }, 'study', true, [{ fileId: 'Ay' }]);
    const tool = 'ext_' + g.replaceAll('-', '');
    const inputs: string[] = [];
    const model = vi
      .spyOn(ModelAdapter.prototype, 'stream')
      .mockImplementation(async function* (messages, _signal, _include, tools) {
        inputs.push(JSON.stringify(messages));
        if (tools?.some((t) => t.function.name === tool))
          yield { toolCalls: [{ id: 'approved-content', name: tool, arguments: { choice: 1 } }] };
        else yield { text: 'Summary from the selected file.' };
      });
    try {
      const chat = await request('/api/chat', 'POST', {
        identityId: 'study',
        message: 'Read the second selected file',
        requestKey: randomUUID(),
      });
      expect(chat.text).toContain('"kind":"plugin"');
      expect(remote.calls.at(-1)?.args).toEqual({ fileId: 'Ay', includeComments: false });
      expect(inputs.at(-1)).toContain('TEXT-Ay');
      expect(inputs.join('')).not.toMatch(/PRIVATE-COMMENT|UNAPPROVED-FALLBACK|synthetic-A/);
    } finally {
      model.mockRestore();
    }
  });
  it('restores the same modelling job from a persisted chat source after the user returns', async () => {
    const c = await connect('cad');
    const g = await grant(c, 'build', { shape: 'pyramid' }, 'work');
    const name = 'ext_' + g.replaceAll('-', '');
    const model = vi
      .spyOn(ModelAdapter.prototype, 'stream')
      .mockImplementation(async function* (_messages, _signal, _include, tools) {
        if (tools?.some((t) => t.function.name === name))
          yield { toolCalls: [{ name, id: 'model-job', arguments: {} }] };
        else yield { text: 'Job submitted.' };
      });
    try {
      const chat = await request('/api/chat', 'POST', {
        identityId: 'work',
        message: 'Generate the approved model',
        requestKey: randomUUID(),
      });
      expect(chat.text).toContain('"kind":"plugin"');
      const call = await prisma.pluginInvocation.findFirstOrThrow({ where: { grantId: g } });
      const msg = await prisma.message.findUniqueOrThrow({ where: { id: call.messageId! } });
      const history = await ok('/api/conversations/' + msg.conversationId + '/snapshot');
      expect(JSON.stringify(history)).toContain(call.id);
      expect((await ok('/api/v1/assistant/sources/plugin/' + call.id)).content).toBe('working');
      remote.phase = 'ready';
      const completed = await ok('/calls/' + call.id + '/refresh', 'POST');
      expect(completed.messageId).toBe(msg.id);
      expect(completed.artifacts[0].open).toBe('https://model.example/projects/view/asset-7');
      expect((await ok('/api/v1/assistant/sources/plugin/' + call.id)).content).toBe('completed');
      expect(remote.calls.filter((t) => t.name === 'build')).toHaveLength(1);
    } finally {
      model.mockRestore();
    }
  });
  it('rejects model-provided destinations and mixed calls before executing either action', async () => {
    const c = await connect();
    const g = await grant(c, 'search_files', { query: 'approved' }, 'study', true);
    const name = 'ext_' + g.replaceAll('-', '');
    let first = true;
    const model = vi.spyOn(ModelAdapter.prototype, 'stream').mockImplementation(async function* () {
      if (!first) {
        yield { text: 'Denied.' };
        return;
      }
      first = false;
      yield {
        toolCalls: [
          { name, id: 'refused', arguments: { url: 'PRIVATE-UNAPPROVED-DESTINATION' } },
          { name: 'get_time', id: 'other', arguments: {} },
        ],
      };
    });
    try {
      const r = await request('/api/chat', 'POST', {
        identityId: 'study',
        message: 'Use a reviewed action',
        requestKey: randomUUID(),
      });
      expect(r.text).toContain('CAPABILITY_UNAVAILABLE');
      expect(r.text).not.toContain('PRIVATE-UNAPPROVED-DESTINATION');
      expect(remote.calls).toHaveLength(0);
      const run = await prisma.agentRun.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
      const messages = await prisma.message.findMany({ where: { conversationId: run.conversationId } });
      expect(JSON.stringify(messages)).not.toContain('PRIVATE-UNAPPROVED-DESTINATION');
    } finally {
      model.mockRestore();
    }
  });
  it('checks the approval fingerprint after a registered target changes and pages owner history without duplicates', async () => {
    const c = await connect(),
      g = await grant(c, 'search_files', { query: 'approved' });
    for (let i = 0; i < 26; i++) await run(g);
    const first = await ok('/connections/' + c + '/calls');
    const second = await ok('/connections/' + c + '/calls?cursor=' + first.nextCursor);
    expect(first.items).toHaveLength(25);
    expect(second.items).toHaveLength(1);
    expect(new Set([...first.items, ...second.items].map((t) => t.id)).size).toBe(26);
    const changed = definitions.map((d) =>
      d.id === 'drive-synthetic' ? { ...d, endpoint: 'https://changed.example/mcp' } : d,
    );
    vi.stubEnv('DOVUN_PLUGIN_CATALOG', JSON.stringify(changed));
    try {
      expect((await request('/grants/' + g + '/calls', 'POST', { requestId: randomUUID() })).status).toBe(409);
      expect(remote.calls).toHaveLength(26);
    } finally {
      vi.stubEnv('DOVUN_PLUGIN_CATALOG', JSON.stringify(definitions));
    }
  });
  it('drives the real chat entry, filters private results before events/history and links the originating message', async () => {
    const c = await connect(),
      g = await grant(c, 'read_file_content', { fileId: 'Ay' }, 'work', false);
    const tool = 'ext_' + g.replaceAll('-', '');
    const offered: Array<string[]> = [];
    const model = vi
      .spyOn(ModelAdapter.prototype, 'stream')
      .mockImplementation(async function* (_msgs, _signal, _include, tools) {
        const names = (tools ?? []).map((t) => t.function.name);
        offered.push(names);
        if (names.includes(tool)) yield { toolCalls: [{ id: 'fixture-call', name: tool, arguments: {} }] };
        else yield { text: 'Fixture finished.' };
      });
    try {
      const chat = (identityId?: string) =>
        request('/api/chat', 'POST', { identityId, message: 'Use the approved action', requestKey: randomUUID() });
      await new AgentService().chat({
        identityId: 'work',
        message: 'Internal caller with no authenticated owner',
        requestKey: randomUUID(),
      });
      expect(offered.flat()).not.toContain(tool);
      await chat();
      expect(offered.flat()).not.toContain(tool);
      await chat('study');
      expect(offered.flat()).not.toContain(tool);
      const reply = await chat('work');
      expect(reply.text).toContain('"kind":"plugin"');
      expect(reply.text).not.toMatch(/TEXT-Ay|PRIVATE-COMMENT|synthetic-A/);
      const call = await prisma.pluginInvocation.findFirstOrThrow({ where: { grantId: g } });
      const msg = await prisma.message.findUniqueOrThrow({ where: { id: call.messageId! } });
      expect(msg.partsJson).toContain(call.id);
      const rows = await prisma.message.findMany({ where: { conversationId: msg.conversationId } });
      expect(JSON.stringify(rows)).not.toMatch(/TEXT-Ay|PRIVATE-COMMENT|synthetic-A/);
      expect(await prisma.autoMemoryTurn.count({ where: { conversationId: msg.conversationId } })).toBe(0);
      expect((await ok('/api/v1/assistant/sources/plugin/' + call.id)).content).toBe('completed');
      expect((await ok('/calls/' + call.id + '/preview', 'POST', { requestId: randomUUID() })).data.fileContent).toBe(
        'TEXT-Ay',
      );
      expect(JSON.stringify(await ok('/calls/' + call.id))).not.toContain('TEXT-Ay');
      expect(
        (await request('/grants/' + g + '/calls', 'POST', { requestId: randomUUID(), subject: 'work' })).status,
      ).toBe(400);
    } finally {
      model.mockRestore();
    }
  }, 20000);
});
