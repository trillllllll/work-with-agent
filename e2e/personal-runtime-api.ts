import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ModelAdapter, type ModelMessage } from '../server/src/agent.js';
import { SettingsService } from '../server/src/application/settings.js';
import { corsOptions, identityMiddleware, ownerActor, ownerMiddleware } from '../server/src/application/security.js';
import { legacyMutationMiddleware } from '../server/src/application/workspace-api.js';
import { DomainError } from '../server/src/domain/task.js';
import { personalStore as db } from '../server/src/infrastructure/prisma.js';
import { personalRouter } from '../server/src/routes/personal.js';
import { timelineFor } from '../server/src/personal/store.js';
import { enableV2 } from '../server/src/personal/runtime/authority.js';
import { PersonalRuntime } from '../server/src/personal/runtime/runtime.js';
import { runPersonalWork, workspaceExecutionRole } from '../server/src/personal/runtime/worker.js';
import type { AdvanceOutcome } from '../server/src/personal/runtime/contracts.js';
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
  const runtime = new PersonalRuntime(db, { role: workspaceExecutionRole, clock: { now: () => now }, leaseMs: 1_000 });
  await enableV2(db, scope, workspaceExecutionRole, now);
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
  const app = express();
  app.use(cors(corsOptions), express.json(), identityMiddleware, ownerMiddleware, legacyMutationMiddleware);
  app.use('/api/personal', personalRouter(model, runtime));
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    const status = error instanceof DomainError ? error.status : error instanceof z.ZodError ? 400 : 500;
    res.status(status).json({ data: null, code: error instanceof DomainError ? error.code : 'FIXTURE_ERROR', error: String(error.message) });
  };
  app.use(errors);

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
      id: z.number().int().positive(), action: z.enum(['tick', 'claim', 'run', 'clock', 'http']), now: instant.optional(),
      request: z.object({
        path: z.string().startsWith('/api/personal'), method: z.enum(['GET', 'POST']),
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
        case 'run': data = await runPersonalWork(runtime, scope, async (work, signal): Promise<AdvanceOutcome> => {
          const { taskId, revision } = work.checkpoint;
          const input = await runtime.inspectWork(scope, taskId, revision, work.run.leaseEpoch);
          if ('intent' in input && input.intent) {
            const output = input.intent.kind === 'remind'
              ? { kind: 'notify' as const, text: input.intent.text, sourceRefs: [] }
              : { kind: 'silent' as const, reasonCode: 'FIXTURE_NO_CHANGE' };
            return { state: 'completed', nextStage: 'settle', output };
          }
          if (!('turn' in input) || !input.turn) throw new Error('Missing turn');
          const messages: ModelMessage[] = [
            { role: 'system', content: 'Synthetic personal runtime test fixture.' },
            { role: 'user', content: input.turn.question },
          ];
          let text = '';
          for await (const delta of model.stream(messages, signal, false, [], 'personal')) {
            if (delta.text) text += delta.text;
          }
          return { state: 'completed', nextStage: 'settle', output: { kind: 'reply', text, sourceRefs: [] } };
        }, 5_000); break;
      }
      send({ id: command.id, data });
    } catch (error) {
      send({ id: command.id, error: error instanceof DomainError ? error.code : String(error) });
    }
  });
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
