import { personalIntegration } from './personal/runtime/integration.js';
import { personalRouter } from './routes/personal.js';
import { imageSearchSettings, saveImageSearchKey } from './application/image-search-settings.js';
import { saveDeepseekKey, webSearchSettings } from './application/deepseek-settings.js';
import { htmlBlockSettings, saveHtmlBlockSettings } from './application/html-block-settings.js';
import { replyStyleIdentities, replyStyleSettings, saveReplyStyle } from './application/reply-style-settings.js';
import { reminderSettings, saveReminderSettings } from './application/reminder-settings.js';
import { pushConfig, sendTestPush, subscribePush, unsubscribePush } from './application/push-subscriptions.js';
import { resolveAssistantSource } from './agent/assistant-sources.js';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { isReplicaRequest } from './application/replica-identity.js';
import { SettingsService } from './application/settings.js';
import { clearManual, cliSettings, discoverCli, discoverClis, isCliProvider, saveManual } from './runner/cli-commands.js';
import { TopicService, TaskService, TagService, ChangeService } from './application/workspace.js';
import { listPage } from './application/change-list.js';
import { AgentService } from './agent.js';
import { previewChatContext } from './agent/runs.js';
import { decodeHistoryCursor, parseHistoryLimit } from './agent/conversation-history.js';
import { securityRouter, connectionRouter, identityMiddleware, ownerMiddleware, getActor, corsOptions } from './application/security.js';
import { assistantIdentityIds } from './agent/identities.js';
import { pluginRouter } from './plugins/routes.js';
import { mountMcp } from './mcp/http.js';
import { commandsRouter } from './application/commands.js';
import { legacyMutationMiddleware, workspaceQueryRouter } from './application/workspace-api.js';
import { taskActivity } from './application/task-activity.js';
import { addTaskImage, readTaskImage, taskImageResponseHeaders } from './application/task-images.js';
import { handoffRouter } from './routes/handoffs.js';
import { createServerRouter } from './routes/server.js';
import { createKnowledgeRouter } from './routes/knowledge.js';
import { createReviewsRouter } from './routes/reviews.js';
import { registerKnowledgeCommands } from './application/knowledge.js';
import { registerGraphCommands } from './application/knowledge-graph.js';
import { registerLibraryCommands } from './application/library/commands.js';
import { registerResourceCommands } from './application/resources/commands.js';
import { createLibraryRouter } from './routes/library.js';
import { ReviewService } from './application/reviews.js';
import { OrganizationService } from './application/knowledge-organizations.js';
import { FocusService } from './application/focus.js';
import { statsOverview } from './application/stats-overview.js';
import { statsInsight } from './application/stats-insight.js';
import { listPlanTimeBands, replacePlanTimeBands } from './application/plan-time-bands.js';
import { isValidVisibleViews, type MobileNavigationView } from './domain/mobile-navigation.js';
import { readMobileNavigation, writeMobileNavigation } from './application/mobile-navigation.js';
import { generateExternalReview } from './runner/review-generator.js';
import { localeMiddleware, translateMessage, translatePayload } from './i18n/index.js';
import { createSkill, deleteSkill, diffSkill, draftSkill, getSkill, getSkillVersion, importSkill, listSkills, registerSkillCommands, restoreSkill, rollbackSkill, updateSkill } from './application/skills.js';
import { registerLearningCommands } from './application/learning-commands.js';
import { learningRead, learningMapAggregate } from './application/learning.js';
import { createNodeRouter, createOrchestrationRouter } from './routes/orchestration.js';
import { harnessSessionsRouter } from './routes/harness-sessions.js';
import { createSyncRouter } from './routes/sync.js';
import { acceptReplicaRelay, relayBoundWorkspace } from './application/workspace-relay.js';
import { createLearningPracticeRouter } from './routes/learning-practice.js';
import { registerPracticeCommands } from './application/learning-practice/commands.js';

export const app = express();
app.use(cors(corsOptions));
app.use(express.json({ limit: '12mb' }));
// After the body parser: its stream callbacks would otherwise drop the request's locale context.
app.use(localeMiddleware);
app.use(acceptReplicaRelay, relayBoundWorkspace);
registerKnowledgeCommands();
registerGraphCommands();
registerLibraryCommands();
registerResourceCommands();
registerSkillCommands();
registerLearningCommands();
registerPracticeCommands();
app.use('/api/v1', securityRouter);
// Local executors (wwa-node) use their own token; they never get owner or MCP access.
app.use('/api/v1/node', createNodeRouter(personalIntegration.node));
app.use('/api/v1/sync', createSyncRouter());
app.use('/api/v1', identityMiddleware);
app.get('/api/v1/identity', (req, res) => { res.json({ data: { actor: getActor(req) }, error: null }); });
app.use('/api/v1/connections', connectionRouter);
app.use('/api/v1/server', createServerRouter());
app.use('/api/v1', commandsRouter, workspaceQueryRouter, handoffRouter, harnessSessionsRouter);
app.use('/api/v1/knowledge', createKnowledgeRouter());
app.use('/api/v1/library', createLibraryRouter());
export const reviewService = new ReviewService(new OrganizationService(), generateExternalReview);
app.use('/api/v1/reviews', createReviewsRouter(reviewService));
// Existing browser endpoints remain available only to authenticated owner sessions.
app.use('/api', identityMiddleware, ownerMiddleware, legacyMutationMiddleware);
app.use('/api/plugins', pluginRouter);
app.use('/api/v1/learning', createLearningPracticeRouter());
app.use('/api/personal', personalRouter(personalIntegration.runtime, personalIntegration.clock));
app.use('/api', createOrchestrationRouter());

const queryText = (value: unknown) => typeof value === 'string' ? value : undefined;
const queryFlag = (value: unknown) => value === 'true' ? true : value === 'false' ? false : undefined;
const queryInt = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;
app.get('/api/skills', async (req, res, next) => {
  try {
    send(res, await listSkills({ q: queryText(req.query.q), enabled: queryFlag(req.query.enabled), origin: queryText(req.query.origin), deleted: req.query.deleted === 'true' }));
  } catch (error) { next(error); }
});
app.post('/api/skills/import', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const skill = await importSkill({ markdown: body.markdown, resolution: body.resolution, expectedRevision: body.expectedRevision, name: body.name });
    res.status(skill.revision === 1 ? 201 : 200).json({ data: await getSkill(skill.id), error: null });
  } catch (error) { next(error); }
});
app.post('/api/skills/draft', async (req, res, next) => {
  try { send(res, await draftSkill(String(req.body?.conversationId ?? ''))); } catch (error) { next(error); }
});
app.post('/api/skills', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const skill = await createSkill({ name: body.name, description: body.description, instructions: body.instructions, enabled: body.enabled, reason: body.reason, fromApproval: body.fromApproval });
    res.status(201).json({ data: await getSkill(skill.id), error: null });
  } catch (error) { next(error); }
});
app.get('/api/skills/:id/versions/:rev', async (req, res, next) => { try { send(res, await getSkillVersion(String(req.params.id), queryInt(req.params.rev))); } catch (error) { next(error); } });
app.get('/api/skills/:id/diff', async (req, res, next) => { try { send(res, await diffSkill(String(req.params.id), queryInt(req.query.from), queryInt(req.query.to))); } catch (error) { next(error); } });
app.get('/api/skills/:id', async (req, res, next) => { try { send(res, await getSkill(String(req.params.id))); } catch (error) { next(error); } });
app.patch('/api/skills/:id', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const skill = await updateSkill(String(req.params.id), { expectedRevision: body.expectedRevision, name: body.name, description: body.description, instructions: body.instructions, enabled: body.enabled, reason: body.reason, fromApproval: body.fromApproval });
    send(res, await getSkill(skill.id));
  } catch (error) { next(error); }
});
app.post('/api/skills/:id/rollback', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const skill = await rollbackSkill(String(req.params.id), { expectedRevision: body.expectedRevision, targetRevision: body.targetRevision, reason: body.reason });
    send(res, await getSkill(skill.id));
  } catch (error) { next(error); }
});
app.delete('/api/skills/:id', async (req, res, next) => { try { send(res, await deleteSkill(String(req.params.id), queryInt(req.query.expectedRevision))); } catch (error) { next(error); } });
app.post('/api/skills/:id/restore', async (req, res, next) => { try { send(res, await getSkill((await restoreSkill(String(req.params.id))).id)); } catch (error) { next(error); } });

const topics = new TopicService();
const tasks = new TaskService();
const settings = new SettingsService();
export const agent = new AgentService();
const changes = new ChangeService();
const tags = new TagService();
const focus = new FocusService();
const userContext = (req: Request) => ({ source: 'user' as const, requestId: typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined });
const send = (res: Response, result: unknown) => {
  if (result && typeof result === 'object' && !Array.isArray(result) && 'meta' in result) {
    const { meta, ...data } = result;
    return res.json({ data, error: null, meta });
  }
  return res.json({ data: result, error: null });
};
const schema = (value: z.ZodTypeAny) => (req: Request, res: Response, next: NextFunction) => {
  const parsed = value.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ data: null, error: parsed.error.flatten((issue) => translateMessage(issue.message, res.locals.locale)) });
  req.body = parsed.data;
  return next();
};

app.get('/api/topics', async (req, res, next) => { try { send(res, await topics.list({ archived: req.query.archived === 'true' })); } catch (error) { next(error); } });
app.get('/api/topics/:id', async (req, res, next) => {
  try { const topic = await topics.get(String(req.params.id), { includeArchived: req.query.includeArchived === 'true' }); if (!topic) return res.status(404).json({ data: null, error: '清单不存在' }); send(res, topic); } catch (error) { next(error); }
});
app.post('/api/topics', async (req, res, next) => { try { send(res, await topics.create(req.body, userContext(req))); } catch (error) { next(error); } });
app.patch('/api/topics/:id', async (req, res, next) => { try { send(res, await topics.update(String(req.params.id), req.body, userContext(req))); } catch (error) { next(error); } });
app.post('/api/topics/:id/summary/generate', schema(z.object({ summary: z.string().trim().min(1) })), async (req, res, next) => { try { send(res, await topics.generateSummary(String(req.params.id), req.body.summary, userContext(req))); } catch (error) { next(error); } });
app.post('/api/topics/:id/summary/confirm', async (req, res, next) => { try { send(res, await topics.confirmSummary(String(req.params.id), userContext(req))); } catch (error) { next(error); } });
app.post('/api/topics/:id/summary/discard', async (req, res, next) => { try { send(res, await topics.discardSummary(String(req.params.id), userContext(req))); } catch (error) { next(error); } });
// Legacy endpoint: archives the topic AND moves its tasks into Inbox.
app.delete('/api/topics/:id', async (req, res, next) => { try { send(res, await topics.remove(String(req.params.id), userContext(req))); } catch (error) { next(error); } });
app.post('/api/topics/:id/archive', async (req, res, next) => { try { send(res, await topics.archive(String(req.params.id), userContext(req))); } catch (error) { next(error); } });
app.post('/api/topics/:id/restore', async (req, res, next) => { try { send(res, await topics.restore(String(req.params.id), userContext(req))); } catch (error) { next(error); } });
app.post('/api/topics/:id/move-tasks-to-inbox', async (req, res, next) => { try { send(res, await topics.moveTasksToInbox(String(req.params.id), userContext(req))); } catch (error) { next(error); } });

const taskQuery = z.object({
  topicId: z.string().min(1).optional(),
  inbox: z.enum(['true', 'false']).optional(),
  q: z.string().optional(),
  status: z.enum(['open', 'done', 'all', 'todo', 'doing', 'blocked']).optional(),
  dueFrom: z.string().optional(),
  dueTo: z.string().optional(),
  scheduledFrom: z.string().optional(),
  scheduledTo: z.string().optional(),
  tagIds: z.string().optional(),
  sort: z.enum(['manual', 'date', 'priority']).optional(),
  includeArchived: z.enum(['true', 'false']).optional(),
  parentId: z.string().optional(),
});
app.get('/api/tasks', async (req, res, next) => {
  try {
    const query = taskQuery.parse(req.query);
    send(res, await tasks.list(query.topicId, {
      inbox: query.inbox === 'true', q: query.q, status: query.status,
      dueFrom: query.dueFrom, dueTo: query.dueTo,
      scheduledFrom: query.scheduledFrom, scheduledTo: query.scheduledTo,
      tagIds: query.tagIds?.split(',').filter(Boolean), sort: query.sort,
      includeArchived: query.includeArchived === 'true',
      ...(query.parentId !== undefined ? { parentId: query.parentId === 'null' ? null : query.parentId } : {}),
    }));
  } catch (error) { next(error); }
});
app.post('/api/tasks/reorder', async (req, res, next) => { try { send(res, await tasks.reorder(req.body, userContext(req))); } catch (error) { next(error); } });
const taskImageBody = z.object({
  attachmentBase64: z.string().min(1).max(Math.ceil((8 * 1024 * 1024 + 64 * 1024) / 3) * 4),
  mimeType: z.enum(['image/webp', 'image/jpeg']),
});
app.post('/api/tasks/:id/images', schema(taskImageBody), async (req, res, next) => { try { send(res, await addTaskImage(String(req.params.id), req.body)); } catch (error) { next(error); } });
app.get('/api/tasks/:id/images/:imageId', async (req, res, next) => {
  try {
    const image = await readTaskImage(String(req.params.id), String(req.params.imageId));
    res.status(200).set(taskImageResponseHeaders(image)).end(image.bytes);
  } catch (error) { next(error); }
});
app.get('/api/tasks/:id', async (req, res, next) => { try { const task = await tasks.get(String(req.params.id)); if (!task) return res.status(404).json({ data: null, error: '任务不存在' }); send(res, task); } catch (error) { next(error); } });
app.get('/api/tasks/:id/topic-history', async (req, res, next) => { try { send(res, await tasks.topicHistory(String(req.params.id))); } catch (error) { next(error); } });
app.get('/api/tasks/:id/activity', async (req, res, next) => { try { send(res, await taskActivity(getActor(req), String(req.params.id))); } catch (error) { next(error); } });
app.get('/api/plan/time-bands', async (_req, res, next) => { try { send(res, await listPlanTimeBands()); } catch (error) { next(error); } });
app.put('/api/plan/time-bands', async (req, res, next) => { try { send(res, await replacePlanTimeBands(req.body)); } catch (error) { next(error); } });
app.get('/api/focus-sessions', async (req, res, next) => { try { send(res, await focus.list(req.query)); } catch (error) { next(error); } });
app.get('/api/stats/overview', async (req, res, next) => {
  try {
    send(res, await statsOverview({
      from: typeof req.query.from === 'string' ? req.query.from : '',
      to: typeof req.query.to === 'string' ? req.query.to : '',
      tz: typeof req.query.tz === 'string' ? req.query.tz : '',
    }));
  } catch (error) { next(error); }
});
app.get('/api/stats/insight', async (req, res, next) => {
  try {
    send(res, await statsInsight({
      from: typeof req.query.from === 'string' ? req.query.from : '',
      to: typeof req.query.to === 'string' ? req.query.to : '',
      tz: typeof req.query.tz === 'string' ? req.query.tz : '',
    }, { refresh: req.query.refresh === '1' }));
  } catch (error) { next(error); }
});
app.post('/api/focus-sessions', schema(z.object({ taskId: z.string().min(1).nullable(), kind: z.enum(['focus', 'break']).optional(), startedAt: z.string().min(1), endedAt: z.string().min(1), durationMinutes: z.number().int().min(0).max(1440), plannedMinutes: z.number().int().min(1).max(10080).optional(), completed: z.boolean().optional() })), async (req, res, next) => { try { send(res, await focus.create(req.body)); } catch (error) { next(error); } });
app.post('/api/tasks', async (req, res, next) => { try { send(res, await tasks.create(req.body, userContext(req))); } catch (error) { next(error); } });
app.patch('/api/tasks/:id', async (req, res, next) => { try { send(res, await tasks.update(String(req.params.id), req.body, userContext(req))); } catch (error) { next(error); } });
app.delete('/api/tasks/:id', async (req, res, next) => { try { send(res, await tasks.remove(String(req.params.id), userContext(req))); } catch (error) { next(error); } });
app.get('/api/trash/tasks', async (_req, res, next) => { try { send(res, await tasks.listDeleted()); } catch (error) { next(error); } });
app.post('/api/trash/tasks/:id/restore', async (req, res, next) => { try { send(res, await tasks.restore(String(req.params.id), userContext(req))); } catch (error) { next(error); } });
app.delete('/api/trash/tasks/:id/permanent', async (req, res, next) => { try { send(res, await tasks.permanentDelete(String(req.params.id), userContext(req))); } catch (error) { next(error); } });
app.get('/api/tags', async (_req, res, next) => { try { send(res, await tags.list()); } catch (error) { next(error); } });
app.post('/api/tags', async (req, res, next) => { try { send(res, await tags.create(req.body, userContext(req))); } catch (error) { next(error); } });
app.patch('/api/tags/:id', async (req, res, next) => { try { send(res, await tags.update(String(req.params.id), req.body, userContext(req))); } catch (error) { next(error); } });
app.delete('/api/tags/:id', async (req, res, next) => { try { send(res, await tags.remove(String(req.params.id), userContext(req))); } catch (error) { next(error); } });

app.get('/api/settings', async (_req, res, next) => { try { send(res, { ...await settings.getPublic(), cli: await cliSettings() }); } catch (error) { next(error); } });
app.post('/api/settings/cli/discover', async (req, res, next) => {
  try {
    const provider = typeof req.body?.provider === 'string' ? req.body.provider : '';
    if (provider && !isCliProvider(provider)) return res.status(400).json({ data: null, error: '只支持 Codex 和 Claude Code' });
    const discovered = provider ? { [provider]: await discoverCli(provider) } : await discoverClis();
    send(res, { ...(await settings.getPublic()), cli: await cliSettings(), discovered });
  } catch (error) { next(error); }
});
app.put('/api/settings/cli', async (req, res, next) => {
  try {
    const provider = String(req.body?.provider ?? '');
    if (!isCliProvider(provider)) return res.status(400).json({ data: null, error: '只支持 Codex 和 Claude Code' });
    send(res, await saveManual(provider, String(req.body?.command ?? '')));
  } catch (error) { next(error); }
});
app.delete('/api/settings/cli/:provider', async (req, res, next) => {
  try {
    const provider = String(req.params.provider);
    if (!isCliProvider(provider)) return res.status(400).json({ data: null, error: '只支持 Codex 和 Claude Code' });
    send(res, await clearManual(provider));
  } catch (error) { next(error); }
});
const settingsBody = z.object({ source: z.literal('api').optional(), baseUrl: z.string().trim().min(1), model: z.string().trim().min(1), apiKey: z.string().optional(), contextWindow: z.number().int().min(0).nullable().optional() });app.patch('/api/settings', schema(settingsBody), async (req, res, next) => {
  try { send(res, { ...await settings.save(req.body, (config) => agent.testConnection(config)), cli: await cliSettings() }); } catch (error) { next(error); }
});
// 上下文上限先问供应商的 /models；读不到时前端保留手填。只读不写，也不回传 Key。
const contextWindowProbeBody = z.object({ baseUrl: z.string().trim().max(2000).optional(), model: z.string().trim().max(200).optional(), apiKey: z.string().trim().max(1000).optional(), profileId: z.string().trim().max(80).optional() }).strict();
app.post('/api/settings/context-window/probe', schema(contextWindowProbeBody), async (req, res, next) => {
  try { send(res, await settings.probeContextWindow(req.body)); } catch (error) { next(error); }
});
// Only generic default profiles are materialized into the legacy openai_* columns.
const profileBody = z.object({ source: z.enum(['api', 'kimi-code']).optional(), name: z.string().trim().min(1).max(60), baseUrl: z.string().trim().min(1), model: z.string().trim().min(1), apiKey: z.string().optional(), contextWindow: z.number().int().min(0).nullable().optional() }).strict();
const profileUpdateBody = profileBody.partial();
app.post('/api/settings/profiles', schema(profileBody), async (req, res, next) => {
  try { send(res, await settings.saveProfile(req.body, (config) => agent.testConnection(config))); } catch (error) { next(error); }
});
app.patch('/api/settings/profiles/:id', schema(profileUpdateBody), async (req, res, next) => {
  try { send(res, await settings.saveProfile({ profileId: String(req.params.id), ...req.body }, (config) => agent.testConnection(config))); } catch (error) { next(error); }
});
app.delete('/api/settings/profiles/:id', async (req, res, next) => {
  try { send(res, await settings.deleteProfile(String(req.params.id))); } catch (error) { next(error); }
});
app.post('/api/settings/profiles/:id/activate', async (req, res, next) => {
  try { send(res, await settings.activateProfile(String(req.params.id))); } catch (error) { next(error); }
});
app.post('/api/settings/profiles/:id/copy', async (req, res, next) => {
  try { send(res, await settings.copyProfile(String(req.params.id))); } catch (error) { next(error); }
});
// 工作/学习助手各自记住用户显式选择的通用 API 或 Kimi Code 套餐；只保存选择，不写默认凭据。
const modelSelectionBody = z.discriminatedUnion('source', [
  z.object({ source: z.literal('api') }).strict(),
  z.object({ source: z.literal('kimi-code'), profileId: z.string().trim().min(1).max(80) }).strict(),
]);
app.put('/api/settings/model-selection/:identityId', schema(modelSelectionBody), async (req, res, next) => {
  try {
    const identityId = z.enum(['work', 'study']).parse(req.params.identityId);
    send(res, await settings.saveModelSelection(identityId, req.body));
  } catch (error) { next(error); }
});
// 模型列表同走供应商的 /models：服务端代理避免 CORS，Key 不进浏览器请求记录；不回传上游响应体。
const modelCatalogBody = z.object({ baseUrl: z.string().trim().max(2000).optional(), apiKey: z.string().trim().max(1000).optional(), profileId: z.string().trim().max(80).optional() }).strict();
app.post('/api/settings/models', schema(modelCatalogBody), async (req, res, next) => {
  try { send(res, await settings.fetchModelCatalog(req.body)); } catch (error) { next(error); }
});
app.get('/api/settings/image-search', async (_req, res, next) => { try { send(res, await imageSearchSettings()); } catch (error) { next(error); } });
app.patch('/api/settings/image-search', schema(z.object({ apiKey: z.string().trim().min(1).max(1000) }).strict()), async (req, res, next) => { try { send(res, await saveImageSearchKey(req.body.apiKey)); } catch (error) { next(error); } });
app.delete('/api/settings/image-search', async (_req, res, next) => { try { send(res, await saveImageSearchKey('')); } catch (error) { next(error); } });
app.get('/api/settings/web-search', async (_req, res, next) => { try { send(res, await webSearchSettings()); } catch (error) { next(error); } });
app.patch('/api/settings/web-search', schema(z.object({ apiKey: z.string().trim().min(1).max(1000) }).strict()), async (req, res, next) => { try { send(res, await saveDeepseekKey(req.body.apiKey)); } catch (error) { next(error); } });
app.delete('/api/settings/web-search', async (_req, res, next) => { try { send(res, await saveDeepseekKey('')); } catch (error) { next(error); } });
app.get('/api/settings/html-blocks', async (_req, res, next) => { try { send(res, await htmlBlockSettings()); } catch (error) { next(error); } });
const replyStyleBody = z.object({ replyStyle: z.string().trim().max(1000) }).strict();
for (const identityId of replyStyleIdentities) {
  const path = `/api/settings/reply-style/${identityId}`;
  // The original endpoint keeps its response shape and addresses Work only.
  const paths = identityId === 'work' ? [path, '/api/settings/reply-style'] : path;
  app.get(paths, async (_req, res, next) => {
    try { send(res, await replyStyleSettings(identityId)); } catch (error) { next(error); }
  });
  app.patch(paths, schema(replyStyleBody), async (req, res, next) => {
    try { send(res, await saveReplyStyle(identityId, req.body.replyStyle)); } catch (error) { next(error); }
  });
}
app.get('/api/settings/reminders', async (_req, res, next) => { try { send(res, await reminderSettings()); } catch (error) { next(error); } });
app.patch('/api/settings/reminders', schema(z.object({ leadMinutes: z.number().int().min(0).max(43200).optional(), allDayTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), timeZone: z.string().trim().min(1).max(100).optional() }).strict()), async (req, res, next) => { try { send(res, await saveReminderSettings(req.body)); } catch (error) { next(error); } });
app.patch('/api/settings/html-blocks', schema(z.object({ enabled: z.boolean().optional(), cdn: z.array(z.string().max(300)).max(50).optional() }).strict()), async (req, res, next) => { try { send(res, await saveHtmlBlockSettings(req.body)); } catch (error) { next(error); } });
app.delete('/api/settings/api-key', async (_req, res, next) => { try { send(res, { ...await settings.clearApiKey(), cli: await cliSettings() }); } catch (error) { next(error); } });

// 手机底栏配置独立于模型设置：不触发连接测试，也不复用 /api/settings 的表单。
app.get('/api/settings/mobile-navigation', async (_req, res, next) => { try { send(res, await readMobileNavigation()); } catch (error) { next(error); } });
app.put('/api/settings/mobile-navigation', async (req, res, next) => {
  try {
    const body: unknown = req.body;
    const acceptable = typeof body === 'object' && body !== null && !Array.isArray(body)
      && Object.keys(body).length === 1
      && isValidVisibleViews((body as { visibleViews?: unknown }).visibleViews);
    if (!acceptable) return res.status(400).json({ data: null, error: '手机底栏配置无效：请选择最多 4 个不重复的有效入口。' });
    send(res, await writeMobileNavigation((body as { visibleViews: MobileNavigationView[] }).visibleViews));
  } catch (error) { next(error); }
});

// Web Push 订阅：跟随后会 cookie 与 CSRF；一台浏览器一条记录，按 endpoint 覆盖更新。
app.get('/api/push/config', async (_req, res, next) => { try { send(res, await pushConfig()); } catch (error) { next(error); } });
app.post('/api/push/subscribe', schema(z.object({
  endpoint: z.string().trim().min(1).max(2000),
  keys: z.object({ p256dh: z.string().min(1).max(500), auth: z.string().min(1).max(500) }).strict(),
  label: z.string().trim().max(200).optional(),
  timeZone: z.string().trim().max(100).optional(),
}).strict()), async (req, res, next) => {
  try { send(res, await subscribePush(req.body, req.body.label ?? '', req.body.timeZone ?? '')); } catch (error) { next(error); }
});
app.post('/api/push/unsubscribe', schema(z.object({ endpoint: z.string().trim().min(1).max(2000) }).strict()), async (req, res, next) => {
  try { send(res, await unsubscribePush(req.body.endpoint)); } catch (error) { next(error); }
});
app.post('/api/push/test', async (_req, res, next) => {
  try { send(res, await sendTestPush('测试推送', 'Dovun 推送通道已就绪。')); } catch (error) { next(error); }
});

const subscriptionProfileId = z.string().min(1).max(80).optional();
const chatBody = z.object({
  subscriptionProfileId,
  conversationId: z.string().min(1).optional(),
  identityId: z.enum(assistantIdentityIds).optional(),
  message: z.string().trim().min(1),
  requestKey: z.string().min(1).max(200).optional(),
  learningMapId: z.string().min(1).max(200).nullable().optional(),
  pageContext: z.object({ topicId: z.string().nullable().optional(), taskId: z.string().nullable().optional(), page: z.string().nullable().optional() }).optional(),
  context: z.unknown().optional(),
});
const conversationPatchBody = z.object({
  webSearchEnabled: z.boolean().optional(),
  learningMapId: z.string().min(1).max(200).nullable().optional(),
}).refine(value => value.webSearchEnabled !== undefined || value.learningMapId !== undefined, { message: '至少修改一个字段' });
const sse = (res: Response, event: string, data: unknown) => {
  if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(translatePayload(data, res.locals.locale))}\n\n`);
};
const contextPreviewBody = z.object({
  subscriptionProfileId,
  learningMapId: z.string().min(1).max(200).nullable().optional(),
  conversationId: z.string().min(1).optional(),
  identityId: z.enum(assistantIdentityIds).optional(),
  message: z.string().max(200_000).optional(),
  webSearchEnabled: z.boolean().optional(),
  context: z.unknown().optional(),
});
// Read-only pre-send estimate for the composer; never creates a conversation or run.
app.post('/api/chat/context-preview', schema(contextPreviewBody), async (req, res, next) => {
  try { send(res, await previewChatContext(req.body, getActor(req))); } catch (error) { next(error); }
});
app.post('/api/chat', schema(chatBody), async (req, res) => {
  res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders?.();
  let closed = false;
  const live = new AbortController();
  res.on('close', () => { if (!res.writableEnded) { closed = true; live.abort(); } });
  try {
    const { subscriptionProfileId, ...input } = req.body;
    if (subscriptionProfileId && isReplicaRequest(req)) {
      throw Object.assign(new Error('请直接登录工作区，在助手中使用个人套餐'), { code: 'KIMI_INTERACTIVE_ONLY' });
    }
    const selection = subscriptionProfileId ? { profileId: subscriptionProfileId, signal: live.signal } : undefined;
    for await (const event of agent.chatStream(input, getActor(req), selection)) {
      if (closed) return;
      sse(res, event.type, event);
    }
    if (!closed) res.end();
  } catch (error) {
    if (!closed) {
      sse(res, 'error', {
        conversationId: (error as any)?.conversationId ?? req.body.conversationId,
        code: (error as any)?.code ?? 'CHAT_ERROR',
        message: error instanceof Error ? error.message : '聊天失败',
      });
      res.end();
    }
  }
});

app.get('/api/v1/assistant/sources/:kind/:id', async (req, res, next) => { try { send(res, await resolveAssistantSource(String(req.params.kind), String(req.params.id), req.query.revision === undefined ? undefined : Number(req.query.revision))); } catch (error) { next(error); } });
app.get('/api/v1/learning/maps', async (_req, res, next) => { try { send(res, await learningRead({ action: 'list' })); } catch (error) { next(error); } });
app.get('/api/v1/learning/maps/:id/briefing', async (req, res, next) => { try { const { learningBriefing } = await import('./application/learning-briefing.js'); send(res, await learningBriefing(String(req.params.id))); } catch (error) { next(error); } });
app.get('/api/v1/learning/maps/:id', async (req, res, next) => { try { send(res, await learningMapAggregate(String(req.params.id))); } catch (error) { next(error); } });
app.get('/api/conversations', async (req, res, next) => { try { const identity = z.enum(assistantIdentityIds).safeParse(req.query.identityId); send(res, await agent.conversationList(typeof req.query.cursor === 'string' ? req.query.cursor : undefined, identity.success ? identity.data : undefined, typeof req.query.learningMapId === 'string' && req.query.learningMapId ? req.query.learningMapId : undefined)); } catch (error) { next(error); } });
app.post('/api/messages/:id/block-preview', schema(z.object({ blockId: z.string().min(1).max(200), source: z.string().min(1).max(16384) }).strict()), async (req, res, next) => { try { send(res, await agent.acknowledgeBlockPreview(String(req.params.id), req.body.blockId, req.body.source)); } catch (error) { next(error); } });
app.get('/api/conversations/:id/messages', async (req, res, next) => { try { send(res, await agent.messages(String(req.params.id))); } catch (error) { next(error); } });
// No query: the full snapshot older callers expect. `limit` / `from`: only the latest turns plus `history`.
app.get('/api/conversations/:id/snapshot', async (req, res, next) => {
  try {
    const paged = req.query.limit !== undefined || req.query.from !== undefined;
    send(res, await agent.snapshot(String(req.params.id), paged ? { limit: parseHistoryLimit(req.query.limit), ...(req.query.from !== undefined ? { from: decodeHistoryCursor(req.query.from) } : {}) } : undefined));
  } catch (error) { next(error); }
});
app.get('/api/conversations/:id/history', async (req, res, next) => { try { send(res, await agent.history(String(req.params.id), decodeHistoryCursor(req.query.before), parseHistoryLimit(req.query.limit))); } catch (error) { next(error); } });
app.get('/api/conversations/:id/active-run', async (req, res, next) => { try { send(res, await agent.activeRun(String(req.params.id))); } catch (error) { next(error); } });
app.patch('/api/conversations/:id', schema(conversationPatchBody), async (req, res, next) => { try { send(res, await agent.updateConversation(String(req.params.id), req.body)); } catch (error) { next(error); } });
app.get('/api/agent/approvals', async (req, res, next) => { try { send(res, await agent.approvalList(typeof req.query.status === 'string' ? req.query.status : undefined)); } catch (error) { next(error); } });
app.get('/api/agent/approvals/:id', async (req, res, next) => { try { send(res, await agent.getApproval(String(req.params.id))); } catch (error) { next(error); } });
app.post('/api/agent/approvals/:id/approve', async (req, res, next) => { try { send(res, await agent.approve(String(req.params.id), req.body ?? {})); } catch (error) { next(error); } });
app.post('/api/agent/approvals/:id/preview', async (req, res, next) => { try { send(res, await agent.previewApproval(String(req.params.id))); } catch (error) { next(error); } });
app.post('/api/agent/approvals/:id/reject', async (req, res, next) => { try { send(res, await agent.reject(String(req.params.id), req.body ?? {})); } catch (error) { next(error); } });
app.post('/api/agent/approvals/:id/repreview', async (req, res, next) => { try { send(res, await agent.repreview(String(req.params.id), req.body ?? {})); } catch (error) { next(error); } });
app.post('/api/agent/approvals/:id/undo-preview', async (req, res, next) => { try { send(res, await agent.prepareUndo(String(req.params.id))); } catch (error) { next(error); } });
app.get('/api/agent/requests/:requestKey', async (req, res, next) => { try { const key = z.string().min(1).max(200).parse(req.params.requestKey); send(res, await agent.requestByKey(key)); } catch (error) { next(error); } });
app.get('/api/agent/runs/:id', async (req, res, next) => { try { send(res, await agent.getRun(String(req.params.id))); } catch (error) { next(error); } });
app.get('/api/agent/runs/:id/events', async (req, res, next) => { try { send(res, await agent.listRunEvents(String(req.params.id), Number(req.query.after ?? 0) || 0)); } catch (error) { next(error); } });
app.post('/api/agent/runs/:id/resume', async (req, res, next) => { try { send(res, await agent.resume(String(req.params.id))); } catch (error) { next(error); } });
app.post('/api/agent/runs/:id/stop', async (req, res, next) => { try { send(res, await agent.stop(String(req.params.id))); } catch (error) { next(error); } });
app.get('/api/changes', async (req, res, next) => { try { send(res, await listPage(req.query as Record<string, unknown>)); } catch (error) { next(error); } });
app.post('/api/changes/:id/undo', async (req, res, next) => { try { send(res, await changes.undo(String(req.params.id), userContext(req))); } catch (error) { next(error); } });

mountMcp(app);

app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) return;
  if (error instanceof z.ZodError) return res.status(400).json({ data: null, error: error.issues.map((issue) => `${issue.path.join('.')}: ${translateMessage(issue.message, res.locals.locale)}`).join('; '), code: 'VALIDATION_ERROR' });
  const status = Number(error?.status) || 500;
  res.status(status).json({ data: null, error: error?.message ?? '服务器错误', ...(error?.code ? { code: error.code } : {}), ...(error?.details ? { details: error.details } : {}) });
});
