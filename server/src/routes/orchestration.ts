import type { createReadNodeAdapter } from '../personal/authorization/production.js';
import { personalStore } from '../infrastructure/prisma.js';
import { PERSONAL_READ_V2 } from '../personal/authorization/rules.js';
import { nextRead, beginRead, finishRead, reportSchema } from '../personal/device.js';
import { PERSONAL_READ } from '../node-agent/personal-read.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { NodeService, authenticateNode, getNode, nodeMiddleware } from '../application/orchestration/nodes.js';
import { ProjectService } from '../application/orchestration/projects.js';
import { OrchestrationService } from '../application/orchestration/service.js';
import { dispatchStats, parseStatsQuery } from '../application/orchestration/stats.js';
import { assertTimeZone } from '../application/reviews-clock.js';
import { WorktreeService } from '../application/orchestration/worktrees.js';
import { isServerMode, publicWorkspaceUrl } from '../application/desktop-paths.js';
import { leaseHarness, leaseHarnessLibrary, syncHarness } from '../application/harness-sessions.js';
import { pendingHarnessReads, reportHarnessRead } from '../application/harness-library.js';
import { HARNESS_ADAPTERS_FEATURE, HARNESS_ADVANCED_PERMISSIONS_FEATURE, HARNESS_DSH_FEATURE, HARNESS_DSH_SETTINGS_FEATURE, HARNESS_FEATURE, HARNESS_KIMI_FEATURE, HARNESS_LIBRARY_FEATURE, HARNESS_MESSAGE_ORIGIN_FEATURE, HARNESS_ORGANIZATION_FEATURE, HARNESS_PERMISSIONS_FEATURE, HARNESS_SETTINGS_FEATURE, HARNESS_OPENCODE_SETTINGS_FEATURE, HARNESS_MODEL_SELECTION_FEATURE, HARNESS_TIMELINE_FEATURE, HARNESS_LARGE_IMAGES_FEATURE, HARNESS_WORKSPACE_FEATURE, HARNESS_ZCODE_CREATE_FEATURE, HARNESS_ZCODE_LIVE_FEATURE } from '../node-agent/harness-protocol.js';
import { DIRECTORY_FEATURE } from '../node-agent/directory-protocol.js';
import { pendingDirectories, reportDirectory } from '../application/harness-directories.js';
import { harnessWakeCursor, waitForHarnessWork } from '../application/harness-wake.js';

const route = (action: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await action(req, res);
    if (!res.destroyed) res.json({ data, error: null });
  } catch (error) { next(error); }
};
const nodes = new NodeService();
const projects = new ProjectService();
const orchestrations = new OrchestrationService();
const worktrees = new WorktreeService();

function serverUrl(req: Request) {
  if (isServerMode() && publicWorkspaceUrl()) return publicWorkspaceUrl();
  return `${req.protocol}://${req.get('host') ?? '127.0.0.1:3016'}`;
}

/** Owner-only: mounted after identity + owner middleware. External connections and MCP cannot reach these. */
export function createOrchestrationRouter() {
  const router = Router();
  router.get('/nodes', route(() => nodes.list()));
  router.post('/nodes', route((req) => nodes.create(req.body, serverUrl(req))));
  router.patch('/nodes/:id', route((req) => nodes.rename(String(req.params.id), req.body)));
  router.post('/nodes/:id/revoke', route((req) => nodes.revoke(String(req.params.id))));
  router.post('/nodes/:id/token', route((req) => nodes.reissue(String(req.params.id), serverUrl(req))));
  router.delete('/nodes/:id', route((req) => nodes.remove(String(req.params.id), req.query.removeLocations === '1')));
  router.get('/projects', route((req) => projects.list(req.query.archived === '1')));
  router.post('/projects', route((req) => projects.create(req.body)));
  router.get('/projects/:id', route((req) => projects.get(String(req.params.id))));
  router.patch('/projects/:id', route((req) => projects.update(String(req.params.id), req.body)));
  router.post('/projects/:id/locations', route((req) => projects.addLocation(String(req.params.id), req.body)));
  router.post('/projects/:id/locations/:locationId/verify', route((req) => projects.verifyLocation(String(req.params.id), String(req.params.locationId))));
  router.delete('/projects/:id/locations/:locationId', route((req) => projects.removeLocation(String(req.params.id), String(req.params.locationId))));
  router.put('/projects/:id/topic-bindings', route((req) => projects.bindTopics(String(req.params.id), req.body)));
  router.get('/project-bindings', route((req) => projects.listBindings(typeof req.query.scopeType === 'string' ? req.query.scopeType : '')));
  router.get('/project-bindings/:scopeType/:scopeId', route((req) => projects.bindings(String(req.params.scopeType), String(req.params.scopeId))));
  router.put('/project-bindings/:scopeType/:scopeId', route((req) => projects.bind(String(req.params.scopeType), String(req.params.scopeId), req.body)));
  router.post('/orchestrations/preview', route((req) => orchestrations.preview(req.body)));
  router.get('/orchestrations', route((req) => orchestrations.list(typeof req.query.taskId === 'string' ? req.query.taskId : undefined)));
  router.get('/orchestrations/attention', route(() => orchestrations.attention()));
  router.get('/orchestrations/feed', route((req) => orchestrations.feed({
    status: typeof req.query.status === 'string' ? req.query.status : undefined,
    projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
    cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
    limit: typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined,
  })));
  router.get('/orchestrations/stats', route((req) => {
    const parsed = parseStatsQuery({
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
    });
    const tz = typeof req.query.tz === 'string' ? req.query.tz.trim() : '';
    if (tz) assertTimeZone(tz);
    return dispatchStats({ from: parsed.from, to: parsed.to, projectId: parsed.projectId, tz: tz || undefined });
  }));
  router.get('/orchestrations/:id', route((req) => orchestrations.get(String(req.params.id))));
  router.get('/tasks/:id/ai-history', route((req) => orchestrations.history(String(req.params.id))));
  router.post('/orchestrations/:id/start', route((req) => orchestrations.start(String(req.params.id), req.body)));
  router.post('/orchestrations/:id/pause', route((req) => orchestrations.pause(String(req.params.id))));
  router.post('/orchestrations/:id/resume', route((req) => orchestrations.resume(String(req.params.id))));
  router.post('/orchestrations/:id/cancel', route((req) => orchestrations.cancel(String(req.params.id))));
  router.post('/orchestrations/:id/accept', route((req) => orchestrations.accept(String(req.params.id), req.body)));
  router.post('/orchestrations/:id/reject', route((req) => orchestrations.reject(String(req.params.id), req.body)));
  router.post('/orchestrations/:id/push', route((req) => orchestrations.push(String(req.params.id))));
  router.post('/orchestrations/:id/pull-request', route((req) => orchestrations.pullRequest(String(req.params.id), req.body)));
  router.get('/worktrees', route(() => worktrees.overview()));
  router.post('/nodes/:id/inventory', route((req) => worktrees.refresh(String(req.params.id))));
  router.post('/worktree-cleanups', route((req) => worktrees.previewCleanup(req.body, 'user')));
  router.get('/worktree-cleanups/:id', route((req) => worktrees.getCleanup(String(req.params.id))));
  router.post('/worktree-cleanups/:id/confirm', route((req) => worktrees.confirmCleanup(String(req.params.id))));
  router.post('/worktree-cleanups/:id/cancel', route((req) => worktrees.cancelCleanup(String(req.params.id))));
  router.post('/orchestrations/:id/redispatch', route((req) => orchestrations.redispatch(String(req.params.id))));
  router.post('/orchestrations/:id/steps/:stepId/retry', route((req) => orchestrations.retryStep(String(req.params.id), String(req.params.stepId), req.body)));
  router.post('/orchestrations/:id/steps/:stepId/skip', route((req) => orchestrations.skipStep(String(req.params.id), String(req.params.stepId), req.body)));
  return router;
}

/** Local executors authenticate with `Authorization: Node <token>`; mounted before the owner/connection identity middleware. */
export function createNodeRouter(personal?: ReturnType<typeof createReadNodeAdapter>) {
  const router = Router();
  router.use(nodeMiddleware);
  router.post('/lease', route(async (req, res) => {
    let node = getNode(req);
    const wakeAfter = req.body?.capabilities?.harnessSessions === HARNESS_FEATURE ? req.get('X-Dovun-Harness-Wake') : undefined;
    const waitMs = Math.max(0, Math.min(3_000, Number(req.get('X-Dovun-Harness-Wait-Ms')) || 0));
    if (wakeAfter && waitMs && !res.destroyed) {
      const disconnected = new AbortController();
      const abort = () => disconnected.abort();
      res.once('close', abort);
      try { await waitForHarnessWork(node.id, wakeAfter, waitMs, disconnected.signal); }
      finally { res.off('close', abort); }
      if (res.destroyed) return;
      node = await authenticateNode(req);
    }
    // A command committed during this lease invalidates the cursor for the next request.
    const cursor = wakeAfter ? harnessWakeCursor() : undefined;
    const feature = req.get('X-Dovun-Personal-Read');
    const response = await nodes.lease(node, req.body, personal && {
      adapter: personal, advertised: feature === PERSONAL_READ || feature === PERSONAL_READ_V2, requested: feature === PERSONAL_READ_V2,
    });
    if (feature === PERSONAL_READ) {
      response.accepts.push(PERSONAL_READ);
      if (req.body.capabilities.personalRead === PERSONAL_READ) Object.assign(response, { personalRead: await nextRead(node) });
    }
    if (req.get('X-Dovun-Node-Features') !== HARNESS_FEATURE) {
      if ((feature === PERSONAL_READ || response.accepts.includes(PERSONAL_READ_V2)) && req.get('X-Dovun-Directory-Browser') === DIRECTORY_FEATURE) {
        response.accepts.push(DIRECTORY_FEATURE);
        if (req.body.capabilities.directoryBrowser === DIRECTORY_FEATURE) return {...response, directoryRequests:pendingDirectories(node)};
      }
      return response;
    }
    const accepts = [...response.accepts, HARNESS_FEATURE];
    if (req.get('X-Dovun-Harness-Library') === HARNESS_LIBRARY_FEATURE) accepts.push(HARNESS_LIBRARY_FEATURE);
    if (req.get('X-Dovun-Harness-Organization') === HARNESS_ORGANIZATION_FEATURE) accepts.push(HARNESS_ORGANIZATION_FEATURE);
    if (req.get('X-Dovun-Harness-Message-Origin') === HARNESS_MESSAGE_ORIGIN_FEATURE) accepts.push(HARNESS_MESSAGE_ORIGIN_FEATURE);
    if (req.get('X-Dovun-Harness-OpenCode-Settings') === HARNESS_OPENCODE_SETTINGS_FEATURE) accepts.push(HARNESS_OPENCODE_SETTINGS_FEATURE);
    if (req.get('X-Dovun-Harness-Settings') === HARNESS_SETTINGS_FEATURE) accepts.push(HARNESS_SETTINGS_FEATURE);
    if (req.get('X-Dovun-Harness-Model-Selection') === HARNESS_MODEL_SELECTION_FEATURE) accepts.push(HARNESS_MODEL_SELECTION_FEATURE);
    if (req.get('X-Dovun-Harness-Permissions') === HARNESS_PERMISSIONS_FEATURE) accepts.push(HARNESS_PERMISSIONS_FEATURE);
    if (req.get('X-Dovun-Harness-Advanced-Permissions') === HARNESS_ADVANCED_PERMISSIONS_FEATURE) accepts.push(HARNESS_ADVANCED_PERMISSIONS_FEATURE);
    if (req.get('X-Dovun-Harness-Timeline') === HARNESS_TIMELINE_FEATURE) accepts.push(HARNESS_TIMELINE_FEATURE);
    if (req.get('X-Dovun-Harness-Workspace') === HARNESS_WORKSPACE_FEATURE) {
      accepts.push(HARNESS_WORKSPACE_FEATURE);
      if (req.get('X-Dovun-Harness-Large-Images') === HARNESS_LARGE_IMAGES_FEATURE) accepts.push(HARNESS_LARGE_IMAGES_FEATURE);
    }
    if (req.get('X-Dovun-Harness-ZCode-Live') === HARNESS_ZCODE_LIVE_FEATURE) accepts.push(HARNESS_ZCODE_LIVE_FEATURE);
    if (req.get('X-Dovun-Harness-ZCode-Create') === HARNESS_ZCODE_CREATE_FEATURE) accepts.push(HARNESS_ZCODE_CREATE_FEATURE);
    if (req.get('X-Dovun-Harness-DSH-Settings') === HARNESS_DSH_SETTINGS_FEATURE) accepts.push(HARNESS_DSH_SETTINGS_FEATURE);
    if (req.get('X-Dovun-Harness-DSH') === HARNESS_DSH_FEATURE) accepts.push(HARNESS_DSH_FEATURE);
    if (req.get('X-Dovun-Harness-Adapters') === HARNESS_ADAPTERS_FEATURE) accepts.push(HARNESS_ADAPTERS_FEATURE);
    if (req.get('X-Dovun-Harness-Kimi') === HARNESS_KIMI_FEATURE) accepts.push(HARNESS_KIMI_FEATURE);
    if (req.get('X-Dovun-Directory-Browser') === DIRECTORY_FEATURE) accepts.push(DIRECTORY_FEATURE);
    const supportsHarness = req.body.capabilities.harnessSessions === HARNESS_FEATURE;
    const library = supportsHarness && accepts.includes(HARNESS_LIBRARY_FEATURE) && req.body.capabilities.harnessLibrary === HARNESS_LIBRARY_FEATURE;
    const harness = supportsHarness && !library ? await leaseHarness(node.id, node.tokenHash) : undefined;
    const harnesses = library ? await leaseHarnessLibrary(node.id, node.tokenHash) : [];
    const workspace = accepts.includes(HARNESS_WORKSPACE_FEATURE) && req.body.capabilities.harnessWorkspace === HARNESS_WORKSPACE_FEATURE;
    const organization = accepts.includes(HARNESS_ORGANIZATION_FEATURE) && req.body.capabilities.harnessOrganization === HARNESS_ORGANIZATION_FEATURE;
    const harnessReads = library ? pendingHarnessReads(node).filter((task) =>
      (workspace || task.kind !== 'index' && task.kind !== 'files' && !task.harness) &&
      (organization || !('organization' in task && task.organization))) : [];
    const directoryRequests = accepts.includes(DIRECTORY_FEATURE) && req.body.capabilities.directoryBrowser === DIRECTORY_FEATURE ? pendingDirectories(node) : [];
    return { ...response, accepts, ...(cursor ? { harnessWakeCursor: cursor } : {}), ...(harness ? { harness } : {}), ...(harnesses.length ? { harnesses } : {}),
      ...(harnessReads.length ? { harnessReads } : {}), ...(directoryRequests.length ? { directoryRequests } : {}) };
  }));
  router.post('/personal-reads/:id/begin', route(req=>beginRead(getNode(req),String(req.params.id))));
  router.post('/personal-reads/:id/result', route(req=>finishRead(getNode(req),String(req.params.id),reportSchema.parse(req.body))));
  router.post('/directories/:id', route(async (req) => reportDirectory(getNode(req), String(req.params.id), req.body)));
  router.post('/harness-library/:id', route(async (req) => reportHarnessRead(getNode(req), String(req.params.id), req.body)));
  router.post('/harness-sessions/:id/sync', route((req) => syncHarness(getNode(req), String(req.params.id), req.body)));
  router.post('/jobs/:id/progress', route((req) => nodes.progress(getNode(req), String(req.params.id), req.body)));
  if (personal) {
    router.post('/jobs/:id/personal-read/begin', route(req => personal.begin(getNode(req), String(req.params.id), req.body)));
    router.post('/jobs/:id/personal-read/status', route(req => personal.status(getNode(req), String(req.params.id), req.body)));
  }
  router.post('/jobs/:id/result', route(async req => {
    const id = String(req.params.id);
    const node = getNode(req);
    const job = personal && await personalStore.nodeJob.findFirst({ where: { id, nodeId: node.id, kind: 'personal_read' }, select: { id: true } });
    return job ? personal.report(node, id, req.body) : nodes.report(node, id, req.body);
  }));
  return router;
}
