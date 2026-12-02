import { browseDirectory } from '../application/harness-directories.js';
import { DomainError } from '../domain/task.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { getActor } from '../application/security.js';
import { personalStore as db } from '../infrastructure/prisma.js';
import { findOriginals, missing, page, timelineFor, turnWithEvidence, visibleGrants } from '../personal/store.js';
import { factInput, factVersions, readFacts } from '../personal/facts.js';
import { selectPersonalDirectory, deviceInput, revokeHistoricalRead, chooseInput } from '../personal/device.js';
import { previewPersonalContext } from '../personal/context/production.js';
import { PersonalContextError } from '../personal/context/index.js';
import { SettingsService } from '../application/settings.js';
import { choosePersonalRead, decidePersonalRead, projectsV2 } from '../personal/authorization/production.js';
import { deviceIntent } from '../personal/device-intent.js';
import { resolvePersonalSource } from '../personal/sources.js';

import { PERSONAL_CONTRACT, runtimeConflict } from '../personal/runtime/authority.js';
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
  runtime: PersonalRuntime,
  clock = () => new Date().toISOString(),
) {
  const router = Router();
  const readTurn = (scope: Scope, seq: number) => db.$transaction(async (tx) => {
    const row = await tx.personalTurn.findFirst({ where: { timelineId: scope.timelineId, seq } });
    if (!row) throw missing();
    const grants = await visibleGrants(scope.timelineId, [row], tx);
    return {
      ...await turnWithEvidence(scope.timelineId, row, tx), grant: grants.get(seq), contractVersion: PERSONAL_CONTRACT,
      ...await runtime.activityFor(scope, seq, tx),
    };
  });
  const handler =
    (action: (id: string, req: Request, scope: Scope) => Promise<unknown>): import('express').RequestHandler =>
    async (req, res, next) => {
      try {
        const line = await timelineFor(getActor(req).id, req.get('x-dovun-workspace-id'));
        if (req.query.line !== undefined && req.query.line !== line.id)
          throw new DomainError('SCOPE_CHANGED', '工作区已变化', 409);
        const scope = { ownerId: line.ownerId, workspaceId: line.workspaceId, timelineId: line.id };
        const header = req.get('X-Dovun-Personal-Contract');
        if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && req.path === '/preview')) {
          if (header !== String(PERSONAL_CONTRACT)) throw runtimeConflict('PERSONAL_CONTRACT_MISMATCH');
        }
        const data = await action(line.id, req, scope);
        res.set('Cache-Control', 'no-store').json({ data, error: null });
      } catch (error) {
        next(error);
      }
    };
  router.get(
    '/',
    handler(async (id, req, scope) => {
      const before = number.optional().parse(req.query.before);
      const after = number.optional().parse(req.query.after);
      const activeBefore = number.optional().parse(req.query.activeBefore);
      return db.$transaction(async tx => {
        const turns = await page(id, before, after, tx);
        const activities = await runtime.activitiesFor(scope, turns.rows.map(row => row.seq), tx);
        return {
          ...turns, contractVersion: PERSONAL_CONTRACT, ...await runtime.activeTurns(scope, activeBefore, tx),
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
    handler((_id, req, scope) => readTurn(scope, number.parse(req.params.seq))),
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
    handler(async (_id, req, scope) => {
      const input = chat.omit({ requestKey: true }).parse(req.body);
      const window = await new SettingsService().contextWindow('personal');
      const { messages } = await db.$transaction(tx => previewPersonalContext(tx, scope, input.question, clock(), input.quote, window))
        .catch(error => {
          if (error instanceof PersonalContextError) throw new DomainError(error.code, error.message, 409);
          throw error;
        });
      return {
        messages: messages.length,
        characters: messages.reduce((n, m) => n + String(m.content).length, 0),
      };
    }),
  );
  router.post(
    '/send',
    handler(async (_id, req, scope) => {
      const input = chat.parse(req.body);
      const { quote, ...body } = input;
      const remembered = !quote && body.question.match(/^(?:请)?(?:记住[：:]|remember:)[ \t]*(.{1,1500})$/is)?.[1].trim();
      const device = !quote && deviceIntent(body.question);
      const accepted = await runtime.acceptInput(scope, remembered
        ? { ...body, kind: 'fact', fact: { requestKey: body.requestKey, action: 'remember', content: remembered, audiences: [] } }
        : device ? { ...body, kind: 'device_intent', ...device }
          : { ...body, kind: 'chat', quoteSeq: quote });
      return readTurn(scope, accepted.turn.seq);
    }),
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
    handler(async (_id, req, scope) => {
      const fact = factInput.parse(req.body);
      const question = fact.action === 'retire' ? '移除记忆' : (fact.action === 'remember' ? '记住：' : '更正记忆：') + (fact.content ?? '');
      const accepted = await runtime.acceptInput(scope, { kind: 'fact', requestKey: fact.requestKey, question, fact });
      return readTurn(scope, accepted.turn.seq);
    }),
  );
  router.post(
    '/directories/browse',
    handler(async (_id, req, scope) => {
      await runtime.write(scope, async () => {});
      return browseDirectory(req.body);
    }),
  );
  router.post(
    '/directories/select',
    handler(async (_id, req, scope) => {
      await runtime.write(scope, async () => {});
      return selectPersonalDirectory(scope, req.body);
    }),
  );
  router.get(
    '/projects',
    handler((_id, _req, scope) => projectsV2(scope, clock())),
  );
  router.post(
    '/reads',
    handler(async (_id, req, scope) => {
      const input = deviceInput.parse(req.body);
      const accepted = await runtime.acceptInput(scope, { ...input, kind: 'read' });
      return readTurn(scope, accepted.turn.seq);
    }),
  );
  const v2Grant = z.object({ approvalId: z.string().min(1), grantRevision: z.number().int().positive() });
  router.post('/reads/:seq/revoke', handler(async (id, req, scope) => {
    const seq = number.parse(req.params.seq);
    // Historical V1 reads retain the original revoke action in a V2 timeline.
    const legacy = await db.personalDeviceRead.findFirst({ where: { timelineId: id, seq, runtimeTaskId: null } });
    if (legacy) await revokeHistoricalRead(scope, seq);
    else await decidePersonalRead(runtime, scope, seq, { ...v2Grant.strict().parse(req.body), decision: 'revoke' }, clock());
    return readTurn(scope, seq);
  }));
  router.post('/reads/:seq/choose', handler(async (_id, req, scope) => {
    const seq = number.parse(req.params.seq);
    const { waitId, ...choice } = z.object({ waitId: z.string().min(1) }).passthrough().parse(req.body);
    await choosePersonalRead(runtime, scope, seq, waitId, chooseInput.parse(choice));
    return readTurn(scope, seq);
  }));
  router.post('/reads/:seq/decision', handler(async (_id, req, scope) => {
    const seq = number.parse(req.params.seq);
    const { approve, ...grant } = v2Grant.extend({ approve: z.boolean() }).strict().parse(req.body);
    await decidePersonalRead(runtime, scope, seq, { ...grant, decision: approve ? 'approve' : 'deny' }, clock());
    return readTurn(scope, seq);
  }));
  router.post('/reads/:seq/finish', handler(async (_id, req, scope) => {
    const seq = number.parse(req.params.seq);
    const { expectedRevision } = z.object({ expectedRevision: z.number().int().positive() }).strict().parse(req.body);
    await runtime.closeReconciliation(scope, seq, expectedRevision);
    return readTurn(scope, seq);
  }));
  router.get('/turns/:seq', handler((_id, req, scope) =>
    readTurn(scope, number.parse(req.params.seq)),
  ));
  router.get('/schedules', handler(async (_id, _req, scope) => {
    return runtime.listSchedules(scope);
  }));
  router.post('/schedules', handler(async (_id, req, scope) => {
    return runtime.createSchedule(scope, req.body);
  }));
  router.post('/schedules/:id/cancel', handler(async (_id, req, scope) => {
    const { expectedRevision } = z.object({ expectedRevision: z.number().int().positive() }).strict().parse(req.body);
    return runtime.cancelSchedule(scope, String(req.params.id), expectedRevision);
  }));
  return router;
}
