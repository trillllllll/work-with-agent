import express, { type NextFunction, type Request, type Response } from 'express';
import { Writable } from 'node:stream';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../domain/task.js';
import { relayBoundWorkspace, relayPathAllowed } from './workspace-relay.js';

const mocks = vi.hoisted(() => ({
  bind: vi.fn(), requireOwner: vi.fn(), sync: vi.fn(), pending: vi.fn(),
  upstream: vi.fn(), localStop: vi.fn(),
}));
vi.mock('./sync-replica.js', () => ({
  activeSyncBinding: mocks.bind,
  syncBoundReplicaNow: mocks.sync,
}));
vi.mock('./security.js', async (original) => ({
  ...await original<typeof import('./security.js')>(),
  requireOwner: mocks.requireOwner,
}));
vi.mock('../infrastructure/prisma.js', async (original) => {
  const actual = await original<typeof import('../infrastructure/prisma.js')>();
  // The shared Vitest cleanup still uses the actual Prisma client.
  return { ...actual, prisma: new Proxy(actual.prisma, {
    get(target, property, receiver) {
      return property === 'syncOutbox' ? { count: mocks.pending } : Reflect.get(target, property, receiver);
    },
  }) };
});
vi.mock('./workspace-cache-access.js', () => ({
  cacheAuthorization: vi.fn(async () => {}),
  cacheIsDenied: vi.fn(async () => false),
  workspaceCachePath: vi.fn(),
}));

const app = express();
app.use(express.json(), relayBoundWorkspace);
app.post('/api/agent/runs/:id/stop', (_req, res) => { mocks.localStop(); res.sendStatus(204); });
app.use((error: DomainError, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.status ?? 500).json({ code: error.code, message: error.message });
});
function request(path: string, body: object = {}, headers: Record<string, string> = {}, method = 'POST') {
  const req = new IncomingMessage(new Socket());
  const bytes = Buffer.from(JSON.stringify(body));
  req.url = path;
  req.method = method;
  req.headers = { host: '127.0.0.1', 'content-type': 'application/json', 'content-length': String(bytes.length), ...headers };
  req.push(bytes);
  req.push(null);
  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  return new Promise<{ status: number; body: any }>((resolve) => {
    res.write = ((chunk: Buffer) => { chunks.push(Buffer.from(chunk)); return true; }) as typeof res.write;
    res.end = ((chunk?: Buffer) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
      return res;
    }) as typeof res.end;
    app(req, res);
  });
}
const path = '/api/agent/runs/fake-run-42/stop';

it('allows the Harness owner routes through the replica relay by method', () => {
  const base = '/api/v1/harness-sessions';
  const allowed = {
    GET: ['', '/session-id', '/session-id/events', '/session-id/commands/command-id', '/session-id/commands/command%20id'],
    PATCH: ['/session-id'],
    POST: ['', '/directories/browse', '/directories/select', '/native', '/native/index', '/native/open',
      '/session-id/history', '/session-id/files', '/session-id/commands'],
  };
  for (const [method, paths] of Object.entries(allowed)) {
    for (const path of paths) expect(relayPathAllowed(base + path, method)).toBe(true);
  }
  expect(relayPathAllowed(base + '/session-id/events', 'POST')).toBe(false);
  expect(relayPathAllowed(base + '/session-id/commands', 'DELETE')).toBe(false);
  expect(relayPathAllowed(base + '/session-id/unknown', 'GET')).toBe(false);
  expect(relayPathAllowed('/api/v1/node/harness-sessions/session-id/sync', 'POST')).toBe(false);
});

it('streams the workspace Harness replay with its original cursor and without task synchronization', async () => {
  const url = '/api/v1/harness-sessions/session-id/events?timeline=1&after=7:1';
  const frame = 'id: 7:3\ndata: {"type":"event","seq":3}\n\n';
  mocks.bind.mockReturnValue({ url: 'https://hub.example.test', token: 'fake-device-token', workspaceId: 'fake-workspace' });
  mocks.requireOwner.mockResolvedValue(undefined);
  mocks.upstream.mockImplementation(async () => new Response(frame, { headers: { 'content-type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', mocks.upstream);
  try {
    const headers = new Headers();
    let body = '';
    const result = new Writable({ write(chunk, _encoding, done) { body += chunk.toString(); done(); } });
    const res = Object.assign(result, {
      status: vi.fn(() => result), setHeader: (key: string, value: string) => headers.set(key, value), flushHeaders: vi.fn(),
    });
    const req = { url, method: 'GET', headers: { 'last-event-id': '7:2' } } as unknown as Request;
    const next = vi.fn();
    await relayBoundWorkspace(req, res as unknown as Response, next);
    const [target, options] = mocks.upstream.mock.calls.at(-1)!;
    expect(target.href).toBe('https://hub.example.test/api/v1/sync/relay' + url);
    expect(options.headers.get('last-event-id')).toBe('7:2');
    expect(options.headers.get('x-dovun-workspace-id')).toBe('fake-workspace');
    expect(headers.get('x-accel-buffering')).toBe('no');
    expect(body).toBe(frame);
    expect(mocks.requireOwner).toHaveBeenCalledWith(req);
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  }
});

describe('stopping a cloud chat run from a bound desktop', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.bind.mockReturnValue({ url: 'https://hub.example.test', token: 'fake-device-token', workspaceId: 'fake-workspace' });
    mocks.requireOwner.mockResolvedValue(undefined);
    mocks.sync.mockRejectedValue(new DomainError('SCHEMA_MISMATCH', 'test mismatch', 409));
    mocks.pending.mockResolvedValue(3);
    mocks.upstream.mockImplementation(async () => Response.json({ data: { state: 'paused', pauseReason: 'user_stopped' } }));
    vi.stubGlobal('fetch', mocks.upstream);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('routes stop directly to the hub with neither a pre- nor post-task sync', async () => {
    const res = await request(path);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ state: 'paused', pauseReason: 'user_stopped' });
    expect(mocks.upstream).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.upstream.mock.calls[0];
    expect(url.href).toBe(`https://hub.example.test/api/v1/sync/relay${path}`);
    expect(init.method).toBe('POST');
    expect(init.headers.get('authorization')).toBe('Bearer fake-device-token');
    expect(init.headers.get('x-dovun-workspace-id')).toBe('fake-workspace');
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.pending).not.toHaveBeenCalled();
    expect(mocks.localStop).not.toHaveBeenCalled();
  });

  it('keeps the task check for sending, resuming, and approving when sync fails', async () => {
    for (const dependent of ['/api/chat', '/api/agent/runs/fake-run-42/resume', '/api/agent/approvals/fake-appr/approve']) {
      const res = await request(dependent);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SCHEMA_MISMATCH');
    }
    expect(mocks.sync).toHaveBeenCalledTimes(3);
    expect(mocks.pending).not.toHaveBeenCalled();
    expect(mocks.upstream).not.toHaveBeenCalled();
  });

  it('keeps the task check for sending, resuming, and approving when local work is pending', async () => {
    mocks.sync.mockResolvedValue({ appliedHubSeq: 0 });
    for (const dependent of ['/api/chat', '/api/agent/runs/fake-run-42/resume', '/api/agent/approvals/fake-appr/approve']) {
      const res = await request(dependent);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SYNC_PENDING');
    }
    expect(mocks.sync).toHaveBeenCalledTimes(3);
    expect(mocks.pending).toHaveBeenCalledTimes(3);
    expect(mocks.upstream).not.toHaveBeenCalled();
  });

  it('does not exempt look-alike paths or other methods', async () => {
    for (const dependent of ['/api/agent/runs/fake-run-42/stop/extra', '/api/agent/runs/fake-run-42/stops', '/api/agent/runs/fake-run-42/stop%2Fextra']) {
      expect((await request(dependent)).body.code).toBe('SCHEMA_MISMATCH');
    }
    expect((await request(path, {}, {}, 'PATCH')).body.code).toBe('SCHEMA_MISMATCH');
    expect(mocks.sync).toHaveBeenCalledTimes(4);
    expect(mocks.upstream).not.toHaveBeenCalled();
  });

  it('passes through a hub refusal without a local fallback', async () => {
    mocks.upstream.mockResolvedValueOnce(Response.json({ data: null, error: 'already stopped', code: 'RUN_NOT_STOPPABLE' }, { status: 409 }));
    const res = await request(path);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('RUN_NOT_STOPPABLE');
    expect(mocks.localStop).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it('does not claim success or fall back locally if the hub is unreachable', async () => {
    mocks.upstream.mockRejectedValueOnce(new Error('fake connection failure'));
    const res = await request(path);
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('SYNC_UNAVAILABLE');
    expect(mocks.localStop).not.toHaveBeenCalled();
  });

  it('keeps the owner check and leaves unbound instances on the local handler', async () => {
    mocks.requireOwner.mockRejectedValueOnce(new DomainError('AUTH_REQUIRED', 'test unauthorized', 401));
    expect((await request(path)).status).toBe(401);
    expect(mocks.upstream).not.toHaveBeenCalled();
    expect(mocks.localStop).not.toHaveBeenCalled();
    mocks.bind.mockReturnValue(null);
    expect((await request(path)).status).toBe(204);
    expect(mocks.localStop).toHaveBeenCalledTimes(1);
  });
});

it('passes the personal protocol on authenticated personal requests only, with the binding workspace', async () => {
  vi.resetAllMocks();
  mocks.bind.mockReturnValue({ url: 'https://hub.example.test', token: 'fake-device-token', workspaceId: 'fake-workspace' });
  mocks.requireOwner.mockResolvedValue(undefined);
  mocks.upstream.mockImplementation(async () => Response.json({ data: { seq: 17 } }));
  vi.stubGlobal('fetch', mocks.upstream);
  try {
    const route = '/api/PeRsOnAl/send?line=fixture-line';
    const input = { requestKey: 'synthetic-request', question: 'synthetic question' };
    const headers = { 'x-dovun-personal-contract': '2', 'x-dovun-workspace-id': 'untrusted-workspace' };
    expect(await request(route, input, headers)).toEqual({ status: 200, body: { data: { seq: 17 } } });
    const [target, init] = mocks.upstream.mock.calls[0];
    expect(target.href).toBe('https://hub.example.test/api/v1/sync/relay' + route);
    expect(init.headers.get('x-dovun-personal-contract')).toBe('2');
    expect(init.headers.get('x-dovun-workspace-id')).toBe('fake-workspace');
    expect(init.headers.get('authorization')).toBe('Bearer fake-device-token');
    expect(JSON.parse(init.body)).toEqual(input);
    expect((await request(path, {}, headers)).status).toBe(200);
    expect(mocks.upstream.mock.calls[1][1].headers.has('x-dovun-personal-contract')).toBe(false);
    expect(mocks.sync).not.toHaveBeenCalled();

    mocks.requireOwner.mockRejectedValueOnce(new DomainError('AUTH_REQUIRED', 'test unauthorized', 401));
    expect((await request(route, input, headers)).status).toBe(401);
    expect(mocks.upstream).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  }
});
