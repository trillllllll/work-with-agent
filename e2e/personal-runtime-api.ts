import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ModelAdapter } from '../server/src/agent.js';
import { SettingsService } from '../server/src/application/settings.js';
import { corsOptions, identityMiddleware, ownerActor, ownerMiddleware } from '../server/src/application/security.js';
import { legacyMutationMiddleware } from '../server/src/application/workspace-api.js';
import { DomainError } from '../server/src/domain/task.js';
import { personalStore as db } from '../server/src/infrastructure/prisma.js';
import { createNodeRouter } from '../server/src/routes/orchestration.js';
import { personalRouter } from '../server/src/routes/personal.js';
import { timelineFor } from '../server/src/personal/store.js';
import { enableV2 } from '../server/src/personal/runtime/authority.js';
import { createPersonalIntegration } from '../server/src/personal/runtime/integration.js';
import { runPersonalWork, startPersonalWorker, workspaceExecutionRole } from '../server/src/personal/runtime/worker.js';
import { invokeHttp } from './personal-runtime-transport.mjs';
import { instant } from '../server/src/personal/runtime/encoding.js';

async function start() {
  if (process.env.NODE_ENV !== 'test' || process.env.PERSONAL_RUNTIME_FIXTURE !== '1' || !process.send ||
    !process.env.DOVUN_DATA_DIR || !process.env.DATABASE_URL?.startsWith(`file:${process.env.DOVUN_DATA_DIR}/`)) {
    throw new Error('Personal API fixture requires an isolated directory and a test parent');
  }
  const send = process.send.bind(process);
  const provider = new URL(process.env.PERSONAL_FIXTURE_PROVIDER!);
  if (provider.origin !== provider.href.slice(0, -1) || provider.protocol !== 'http:' || provider.hostname !== '127.0.0.1' || !provider.port) {
    throw new Error('Expected a loopback fixture provider');
  }
  const session = z.string().uuid().parse(process.env.PERSONAL_FIXTURE_SESSION);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const csrf = hash('csrf:' + session);
  const line = await timelineFor(ownerActor.id);
  const scope = { ownerId: line.ownerId, workspaceId: line.workspaceId, timelineId: line.id };
  let now = instant.parse(process.env.PERSONAL_FIXTURE_CLOCK);
  if (process.env.PERSONAL_FIXTURE_CONTRACT === '2') await enableV2(db, scope, workspaceExecutionRole, now);
  await db.localSession.upsert({
    where: { id: session }, update: {}, create: {
      id: session, tokenHash: hash(session), csrfHash: hash(csrf),
      expiresAt: '2099-01-01T00:00:00.000Z', createdAt: now,
    },
  });
  class FixtureSettings extends SettingsService {
    override async credentials() {
      return { baseUrl: provider.origin + '/v1', model: 'personal-runtime-fixture', apiKey: 'synthetic-fixture' };
    }
  }

  const model = new ModelAdapter(new FixtureSettings());
  const { runtime, process: processWork, node, clock } = createPersonalIntegration(model, { clock: { now: () => now }, leaseMs: 1_000 });
  const app = express();
  app.use(cors(corsOptions), express.json());
  app.use('/api/v1/node', createNodeRouter(node));
  app.use(identityMiddleware, ownerMiddleware, legacyMutationMiddleware);
  app.use('/api/personal', personalRouter(model, runtime, clock));
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    const status = error instanceof DomainError ? error.status : error instanceof z.ZodError ? 400 : 500;
    res.status(status).json({ data: null, code: error instanceof DomainError ? error.code : 'FIXTURE_ERROR', error: String(error.message) });
  };
  app.use(errors);

  let stopWorker: (() => void) | undefined;
  const socketless = process.env.PERSONAL_FIXTURE_TRANSPORT === 'ipc';
  if (socketless) {
    let nextFetch = 0;
    const replies = new Map<number, (data: { body: string; status: number; headers: Record<string, string> }) => void>();
    process.on('message', (message: any) => {
      if (message?.fetchResult !== undefined) {
        replies.get(message.fetchResult)?.(message.data);
        replies.delete(message.fetchResult);
      }
    });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== provider.origin || url.pathname !== '/v1/chat/completions') throw new Error('Unexpected fixture provider URL');
      const fetchId = ++nextFetch;
      const data = await new Promise<{ body: string; status: number; headers: Record<string, string> }>(
        resolve => {
          replies.set(fetchId, resolve);
          send({ fetchId, request: { path: url.pathname, method: init?.method, body: init?.body } });
        },
      );
      return new Response(data.body, { status: data.status, headers: data.headers });
    };
  }
  process.on('message', async (raw: any) => {
    if (raw?.fetchResult !== undefined) return;
    const command = z.object({
      id: z.number().int().positive(), action: z.enum(['tick', 'claim', 'run', 'clock', 'http', 'worker']), now: instant.optional(),
      request: z.object({
        path: z.string().regex(/^\/api\/(?:personal|v1\/node)(?:\/|\?|$)/), method: z.enum(['GET', 'POST']),
        headers: z.record(z.string()), body: z.string().optional(),
      }).optional(),
    }).parse(raw);
    try {
      let data: unknown;
      switch (command.action) {
        case 'http':
          if (!socketless || !command.request) throw new Error('IPC transport is disabled');
          data = await invokeHttp(app, command.request);
          break;
        case 'clock': now = instant.parse(command.now); break;
        case 'claim': data = await runtime.claimNext(scope); break;
        case 'tick': data = await runtime.tick(scope); break;
        case 'worker':
          stopWorker ??= startPersonalWorker({ runtime, scopes: async () => [scope], process: processWork,
            intervalMs: 50, onError: code => console.error('Personal fixture worker:', code) });
          break;
        case 'run': data = await runPersonalWork(runtime, scope, processWork, 5_000); break;
      }
      send({ id: command.id, data });
    } catch (error) {
      send({ id: command.id, error: error instanceof DomainError ? error.code : String(error) });
    }
  });
  process.on('disconnect', () => stopWorker?.());
  if (socketless) {
    process.on('disconnect', () => { void db.$disconnect(); });
    send({ port: null, line: line.id, csrf });
    return;
  }
  const port = z.coerce.number().int().min(0).max(65_535).parse(process.env.PERSONAL_FIXTURE_PORT ?? '0');
  const server = app.listen(port, '127.0.0.1', () => {
    const address = server.address();
    if (address && typeof address !== 'string') send({ port: address.port, line: line.id, csrf });
  });
  process.on('disconnect', () => server.close(() => { void db.$disconnect(); }));
}

void start().catch(error => {
  console.error(error);
  process.exitCode = 1;
  process.disconnect?.();
});
