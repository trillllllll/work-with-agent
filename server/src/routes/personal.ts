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
import { previewPersonalContext } from '../personal/context/production.js';
import { PersonalContextError } from '../personal/context/index.js';
import { SettingsService } from '../application/settings.js';
import { choosePersonalRead, decidePersonalRead, projectsV2 } from '../personal/authorization/production.js';
import { deviceIntent } from '../personal/device-intent.js';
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
  runtime?: PersonalRuntime,
  clock = () => new Date().toISOString(),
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
    handler((id, req, _scope, version) => {
      const { q, from, until, before } = z
        .object({
          q: z.string().trim().max(200).default(''),
          from: z.string().datetime().optional(),
          until: z.string().datetime().optional(),
          before: number.optional(),
        })
        .parse(req.query);
      return findOriginals(id, q, from, until, before, version === 2);
    }),
  );
  router.get(
    '/originals/:seq',
    handler((_id, req, scope, version) => readTurn(scope, number.parse(req.params.seq), version)),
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
    handler(async (id, req, scope, version) => {
      const input = chat.omit({ requestKey: true }).parse(req.body);
      const window = version === 2 ? await new SettingsService().contextWindow('personal') : null;
      const { messages } = await (version === 1 ? chatContext(id, input.question, input.quote)
        : db.$transaction(tx => previewPersonalContext(tx, scope, input.question, clock(), input.quote, window))
          .catch(error => {
            if (error instanceof PersonalContextError) throw new DomainError(error.code, error.message, 409);
            throw error;
          }));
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
      const remembered = !quote && body.question.match(/^(?:请)?(?:记住[：:]|remember:)[ \t]*(.{1,1500})$/is)?.[1].trim();
      const device = !quote && deviceIntent(body.question);
      const accepted = await runtime!.acceptInput(scope, remembered
        ? { ...body, kind: 'fact', fact: { requestKey: body.requestKey, action: 'remember', content: remembered, audiences: [] } }
        : device ? { ...body, kind: 'device_intent', ...device }
          : { ...body, kind: 'chat', quoteSeq: quote });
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
    handler(async (id, req, scope, version) => {
      const fact = factInput.parse(req.body);
      if (version === 1) return changeFact(id, fact);
      const question = fact.action === 'retire' ? '移除记忆' : (fact.action === 'remember' ? '记住：' : '更正记忆：') + (fact.content ?? '');
      const accepted = await runtime!.acceptInput(scope, { kind: 'fact', requestKey: fact.requestKey, question, fact });
      return readTurn(scope, accepted.turn.seq, version);
    }, true),
  );
  router.post(
    '/directories/browse',
    handler(async (_id, req, scope, version) => {
      if (version === 2) await runtime!.write(scope, async () => {});
      return browseDirectory(req.body);
    }, true),
  );
  router.post(
    '/directories/select',
    handler((id, req, scope, version) => selectPersonalDirectory(id, req.body, version === 2 ? scope : undefined), true),
  );
  router.get(
    '/projects',
    handler((id, _req, scope, version) => version === 1 ? projects(id) : projectsV2(scope, clock())),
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
  const v2Grant = z.object({ approvalId: z.string().min(1), grantRevision: z.number().int().positive() });
  router.post('/reads/:seq/revoke', handler(async (id, req, scope, version) => {
    const seq = number.parse(req.params.seq);
    if (version === 1) return revokeRead(id, seq);
    // Historical V1 reads retain the original revoke action in a V2 timeline.
    const legacy = await db.personalDeviceRead.findFirst({ where: { timelineId: id, seq, runtimeTaskId: null } });
    if (legacy) return revokeRead(id, seq, scope);
    await decidePersonalRead(runtime!, scope, seq, { ...v2Grant.strict().parse(req.body), decision: 'revoke' }, clock());
    return readTurn(scope, seq, version);
  }, true));
  router.post('/reads/:seq/choose', handler(async (id, req, scope, version) => {
    const seq = number.parse(req.params.seq);
    if (version === 1) return chooseRead(id, seq, chooseInput.parse(req.body));
    const { waitId, ...choice } = z.object({ waitId: z.string().min(1) }).passthrough().parse(req.body);
    await choosePersonalRead(runtime!, scope, seq, waitId, chooseInput.parse(choice));
    return readTurn(scope, seq, version);
  }, true));
  router.post('/reads/:seq/decision', handler(async (id, req, scope, version) => {
    const seq = number.parse(req.params.seq);
    if (version === 1) return decideRead(id, seq, decisionInput.parse(req.body));
    const { approve, ...grant } = v2Grant.extend({ approve: z.boolean() }).strict().parse(req.body);
    await decidePersonalRead(runtime!, scope, seq, { ...grant, decision: approve ? 'approve' : 'deny' }, clock());
    return readTurn(scope, seq, version);
  }, true));
  router.post('/reads/:seq/finish', handler(async (_id, req, scope, version) => {
    if (version !== 2) throw runtimeConflict('PERSONAL_CONTRACT_MISMATCH');
    const seq = number.parse(req.params.seq);
    const { expectedRevision } = z.object({ expectedRevision: z.number().int().positive() }).strict().parse(req.body);
    await runtime!.closeReconciliation(scope, seq, expectedRevision);
    return readTurn(scope, seq, version);
  }, true));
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
