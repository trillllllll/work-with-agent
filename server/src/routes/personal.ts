import { browseDirectory } from '../application/harness-directories.js';
import { DomainError } from '../domain/task.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { ModelAdapter } from '../agent.js';
import { getActor } from '../application/security.js';
import { personalStore as db } from '../infrastructure/prisma.js';
import { findOriginals, missing, page, publicTurn, timelineFor } from '../personal/store.js';
import { chatContext, recover, sendChat } from '../personal/chat.js';
import { changeFact, factInput, factVersions, readFacts } from '../personal/facts.js';
import { projects, selectPersonalDirectory, deviceInput, expireReads, requestRead, revokeRead } from '../personal/device.js';

const number = z.coerce.number().int().positive();
const chat = z
  .object({
    requestKey: z.string().uuid(),
    question: z.string().trim().min(1).max(8000),
    quote: number.optional(),
  })
  .strict();
export function personalRouter(model: Pick<ModelAdapter, 'stream'> = new ModelAdapter()) {
  const router = Router();
  const handler =
    (action: (id: string, req: Request) => Promise<unknown>): import('express').RequestHandler =>
    async (req, res, next) => {
      try {
        const line = await timelineFor(getActor(req).id, req.get('x-dovun-workspace-id'));
        if (req.query.line !== undefined && req.query.line !== line.id)
          throw new DomainError('SCOPE_CHANGED', '工作区已变化', 409);
        const data = await action(line.id, req);
        res.set('Cache-Control', 'no-store').json({ data, error: null });
      } catch (error) {
        next(error);
      }
    };
  router.get(
    '/',
    handler(async (id, req) => {
      await recover(id);
      await expireReads(id);
      return page(id, number.optional().parse(req.query.before), number.optional().parse(req.query.after));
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
      return publicTurn(row);
    }),
  );
  router.post(
    '/preview',
    handler(async (id, req) => {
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
    handler((id, req) => sendChat(id, chat.parse(req.body), model)),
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
    handler((id, req) => requestRead(id, deviceInput.parse(req.body))),
  );
  router.post(
    '/reads/:seq/revoke',
    handler((id, req) => revokeRead(id, number.parse(req.params.seq))),
  );
  return router;
}
