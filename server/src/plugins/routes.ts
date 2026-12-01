import { Router } from 'express';
import { z } from 'zod';
import { assistantIdentityIds } from '../agent/identities.js';
import {
  callHistory,
  dashboard,
  disableConnection,
  discover,
  grantAction,
  invoke,
  previewContent,
  readReceipt,
  register,
  revokeGrant,
  track,
} from './service.js';

// Mounted after owner session / CSRF middleware. Never accept a caller-supplied workspace or principal.
export const pluginRouter = Router();
pluginRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
pluginRouter.get('/', async (_req, res) =>
  res.json({ data: { ...(await dashboard()), subjects: ['workbench', ...assistantIdentityIds] } }),
);
pluginRouter.post('/connections', async (req, res) => {
  const { provider, account } = z.object({ provider: z.string(), account: z.string() }).strict().parse(req.body);
  res.json({ data: await register(provider, account) });
});
pluginRouter.delete('/connections/:id', async (req, res) => {
  await disableConnection(req.params.id);
  res.json({ data: true });
});
pluginRouter.get('/connections/:id/calls', async (req, res) => {
  const { cursor } = z.object({ cursor: z.string().uuid().optional() }).strict().parse(req.query);
  res.json({ data: await callHistory(req.params.id, cursor) });
});
pluginRouter.post('/connections/:id/discover', async (req, res) => res.json({ data: await discover(req.params.id) }));
pluginRouter.post('/connections/:id/grants', async (req, res) =>
  res.json({ data: await grantAction(req.params.id, req.body) }),
);
pluginRouter.delete('/grants/:id', async (req, res) => {
  await revokeGrant(req.params.id);
  res.json({ data: true });
});
pluginRouter.post('/grants/:id/calls', async (req, res) => {
  const { requestId } = z.object({ requestId: z.string().uuid() }).strict().parse(req.body);
  res.json({ data: await invoke(req.params.id, 'workbench', requestId) });
});
pluginRouter.get('/calls/:id', async (req, res) => res.json({ data: await readReceipt(req.params.id) }));
pluginRouter.post('/calls/:id/preview', async (req, res) => {
  const { requestId } = z.object({ requestId: z.string().uuid() }).strict().parse(req.body);
  res.json({ data: await previewContent(req.params.id, requestId) });
});
pluginRouter.post('/calls/:id/refresh', async (req, res) => res.json({ data: await track(req.params.id, false) }));
pluginRouter.post('/calls/:id/cancel', async (req, res) => res.json({ data: await track(req.params.id, true) }));
