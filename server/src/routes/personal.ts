import { browseDirectory } from '../application/harness-directories.js';
import { DomainError } from '../domain/task.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { ModelAdapter } from '../agent.js';
import { getActor } from '../application/security.js';
import { personalStore as db } from '../infrastructure/prisma.js';
import { findOriginals, missing, page, timelineFor, turnWithEvidence, visibleGrants } from '../personal/store.js';
import { chatContext, recover, sendChat } from '../personal/chat.js';
import { changeFact, factInput, factVersions, readFacts } from '../personal/facts.js';
import { projects, selectPersonalDirectory, deviceInput, expireReads, requestRead, revokeRead, chooseInput, chooseRead, decisionInput, decideRead } from '../personal/device.js';
import { resolvePersonalSource } from '../personal/sources.js';

import { contractVersion, runtimeConflict } from '../personal/runtime/authority.js';
import type { PersonalRuntime } from '../personal/runtime/runtime.js';
import type { Scope } from '../personal/runtime/contracts.js';

const number = z.coerce.number().int().positive();
const chat = z
  .object({
    requestKey: z.string().uuid(),
    question: z.string().trim().min(1).max(8000),
    quote: number.optional(),
  })
  .strict();
export function personalRouter(
  model: Pick<ModelAdapter, 'stream'> = new ModelAdapter(),
  // TODO(integration): inject the V2 runtime once all worker ports are wired.
  runtime?: PersonalRuntime,
) {
  const router = Router();
  const readTurn = (scope: Scope, seq: number, version: 1 | 2) => db.$transaction(async (tx) => {
    const row = await tx.personalTurn.findFirst({ where: { timelineId: scope.timelineId, seq } });
    if (!row) throw missing();
    const grants = await visibleGrants(scope.timelineId, [row], tx);
    return {
      ...await turnWithEvidence(scope.timelineId, row, tx), grant: grants.get(seq), contractVersion: version,
      ...(version === 2 && runtime ? await runtime.activityFor(scope, seq, tx) : undefined),
    };
  });
  const handler =
    (action: (id: string, req: Request, scope: Scope, version: 1 | 2) => Promise<unknown>, supportsV2 = false): import('express').RequestHandler =>
    async (req, res, next) => {
      try {
        const line = await timelineFor(getActor(req).id, req.get('x-dovun-workspace-id'));
        if (req.query.line !== undefined && req.query.line !== line.id)
          throw new DomainError('SCOPE_CHANGED', '工作区已变化', 409);
        const scope = { ownerId: line.ownerId, workspaceId: line.workspaceId, timelineId: line.id };
        const version = await contractVersion(db, line.workspaceId);
        const header = req.get('X-Dovun-Personal-Contract');
        if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && req.path === '/preview')) {
          if ((version === 2 && header !== '2') || (version === 1 && header !== undefined && header !== '1')) {
            throw runtimeConflict('PERSONAL_CONTRACT_MISMATCH');
          }
          if (version === 2 && (!runtime || !supportsV2)) throw runtimeConflict('PERSONAL_V2_PORT_UNAVAILABLE');
        }
        const data = await action(line.id, req, scope, version);
        res.set('Cache-Control', 'no-store').json({ data, error: null });
      } catch (error) {
        next(error);
      }
    };
  router.get(
    '/',
    handler(async (id, req, scope, version) => {
      if (version === 1) {
        await recover(id);
        await expireReads(id);
      }
      const before = number.optional().parse(req.query.before);
      const after = number.optional().parse(req.query.after);
      if (version === 1 || !runtime) return { ...await page(id, before, after), contractVersion: version };
      const activeBefore = number.optional().parse(req.query.activeBefore);
      return db.$transaction(async tx => {
        const turns = await page(id, before, after, tx);
        const activities = await runtime.activitiesFor(scope, turns.rows.map(row => row.seq), tx);
        return {
          ...turns, contractVersion: version, ...await runtime.activeTurns(scope, activeBefore, tx),
          rows: turns.rows.map(row => ({ ...row, ...activities.get(row.seq) })),
        };
      });
    }),
  );
  router.get(
    '/originals',
    handler((id, req) => {
      const { q, from, until, before } = z
        .object({
          q: z.string().trim().max(200).default(''),
          from: z.string().datetime().optional(),
          until: z.string().datetime().optional(),
          before: number.optional(),
        })
        .parse(req.query);
      return findOriginals(id, q, from, until, before);
    }),
  );
  router.get(
    '/originals/:seq',
    handler(async (id, req) => {
      const row = await db.personalTurn.findFirst({
        where: { timelineId: id, seq: number.parse(req.params.seq) },
      });
      if (!row) throw missing();
      return turnWithEvidence(id, row);
    }),
  );
  router.get(
    '/sources/:kind/:id',
    handler((id, req) => {
      const kind = z.enum(['memory', 'conversation', 'personal_read']).parse(req.params.kind);
      const sourceId = z.string().min(1).max(128).parse(req.params.id);
      const ref = kind === 'memory'
        ? { kind, id: sourceId, revision: number.parse(req.query.revision) }
        : { kind, id: String(number.parse(sourceId)) };
      return resolvePersonalSource(id, ref);
    }),
  );
  router.post(
    '/preview',
    handler(async (id, req, _scope, version) => {
      if (version === 2) throw runtimeConflict('PERSONAL_V2_PORT_UNAVAILABLE'); // TODO(integration): use the V2 context preview.
      const input = chat.omit({ requestKey: true }).parse(req.body);
      const { messages } = await chatContext(id, input.question, input.quote);
      return {
        messages: messages.length,
        characters: messages.reduce((n, m) => n + String(m.content).length, 0),
      };
    }),
  );
  router.post(
    '/send',
    handler(async (id, req, scope, version) => {
      const input = chat.parse(req.body);
      if (version === 1) return sendChat(id, input, model);
      const { quote, ...body } = input;
      const accepted = await runtime!.acceptInput(scope, { ...body, kind: 'chat', quoteSeq: quote });
      return readTurn(scope, accepted.turn.seq, version);
    }, true),
  );
  router.get(
    '/facts',
    handler((id, req) => readFacts(id, 'personal', '', number.optional().parse(req.query.before))),
  );
  router.get(
    '/facts/:id/versions',
    handler((id, req) => factVersions(id, String(req.params.id), number.optional().parse(req.query.before))),
  );
  router.post(
    '/facts',
    handler((id, req) => changeFact(id, factInput.parse(req.body))),
  );
  router.post(
    '/directories/browse',
    handler((_id, req) => browseDirectory(req.body)),
  );
  router.post(
    '/directories/select',
    handler((id, req) => selectPersonalDirectory(id, req.body)),
  );
  router.get(
    '/projects',
    handler((id) => projects(id)),
  );
  router.post(
    '/reads',
    handler(async (id, req, scope, version) => {
      const input = deviceInput.parse(req.body);
      if (version === 1) return requestRead(id, input);
      const accepted = await runtime!.acceptInput(scope, { ...input, kind: 'read' });
      return readTurn(scope, accepted.turn.seq, version);
    }, true),
  );
  router.post(
    '/reads/:seq/revoke',
    handler((id, req) => revokeRead(id, number.parse(req.params.seq))),
  );
  router.post('/reads/:seq/choose', handler((id, req) =>
    chooseRead(id, number.parse(req.params.seq), chooseInput.parse(req.body))));
  router.post('/reads/:seq/decision', handler((id, req) =>
    decideRead(id, number.parse(req.params.seq), decisionInput.parse(req.body))));
  router.get('/turns/:seq', handler((_id, req, scope, version) =>
    readTurn(scope, number.parse(req.params.seq), version),
  ));
  router.get('/schedules', handler(async (_id, _req, scope, version) => {
    if (version !== 2 || !runtime) throw runtimeConflict('PERSONAL_V2_PORT_UNAVAILABLE');
    return runtime.listSchedules(scope);
  }));
  router.post('/schedules', handler(async (_id, req, scope, version) => {
    if (version !== 2) throw runtimeConflict('PERSONAL_CONTRACT_MISMATCH');
    return runtime!.createSchedule(scope, req.body);
  }, true));
  router.post('/schedules/:id/cancel', handler(async (_id, req, scope, version) => {
    if (version !== 2) throw runtimeConflict('PERSONAL_CONTRACT_MISMATCH');
    const { expectedRevision } = z.object({ expectedRevision: z.number().int().positive() }).strict().parse(req.body);
    return runtime!.cancelSchedule(scope, String(req.params.id), expectedRevision);
  }, true));
  return router;
}
