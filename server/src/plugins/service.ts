import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { CallToolResultSchema, CreateTaskResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { isPluginSubject, pluginSubjects } from '../domain/plugin-subjects.js';
import { syncWorkspaceIdentity } from '../application/sync-log.js';
import { binding, catalog, denied, digest, outboundArguments, resourceTool, type Policy } from './catalog.js';
import { withRemote } from './remote.js';
import { artifactList, jobField, project, remoteData } from './results.js';

const uuid = () => randomUUID();
const selection = z
  .object({
    requestId: z.string().uuid(),
    tool: z.string(),
    fingerprint: z.string().length(64),
    title: z.string().trim().min(1).max(100),
    args: z.record(z.unknown()),
    choices: z.array(z.record(z.unknown())).max(12).default([]),
    subject: z.string(),
    share: z.boolean(),
    confirmCompute: z.boolean().default(false),
  })
  .strict();
const validators = new AjvJsonSchemaValidator();
const workspace = async () => (await syncWorkspaceIdentity()).workspaceId;
export async function register(provider: string, account: string) {
  const workspaceId = await workspace();
  const { stamp } = binding(provider, account);
  return prisma.$transaction(async (tx) => {
    const old = await tx.pluginConnection.findUnique({
      where: { workspaceId_provider_account: { workspaceId, provider, account } },
    });
    if (old && old.binding.split('.')[0] !== stamp)
      await tx.pluginGrant.updateMany({ where: { connectionId: old.id }, data: { active: false } });
    const incarnation = old?.active && old.binding.split('.')[0] === stamp ? old.binding : stamp + '.' + uuid();
    const row = await tx.pluginConnection.upsert({
      where: { workspaceId_provider_account: { workspaceId, provider, account } },
      create: { id: uuid(), workspaceId, provider, account, active: true, binding: incarnation },
      update: { active: true, binding: incarnation },
    });
    return { id: row.id };
  });
}
export async function disableConnection(connectionId: string, expectedBinding?: string) {
  const workspaceId = await workspace();
  await prisma.$transaction(async (tx) => {
    const changed = await tx.pluginConnection.updateMany({
      where: { id: connectionId, workspaceId, binding: expectedBinding },
      data: { active: false },
    });
    if (!changed.count) denied();
    await tx.pluginGrant.updateMany({ where: { connectionId }, data: { active: false } });
  });
}
async function accountFor(id: string) {
  const row = await prisma.pluginConnection.findFirst({ where: { id, workspaceId: await workspace(), active: true } });
  if (!row) denied();
  try {
    const current = binding(row.provider, row.account);
    if (current.stamp === row.binding.split('.')[0]) return { row, ...current, stamp: row.binding };
  } catch {
    /* Removed credentials also invalidate existing approvals. */
  }
  await disableConnection(id, row.binding);
  return denied('PLUGIN_CHANGED', 409);
}
function nativeTask(client: Client, tools: Tool[], name: string, version: string) {
  const taskSupport = tools.find((t) => t.name === name)?.execution?.taskSupport;
  return (
    version === '2025-11-25' &&
    Boolean(client.getServerCapabilities()?.tasks?.requests?.tools?.call) &&
    (taskSupport === 'required' || taskSupport === 'optional')
  );
}
function toolStamp(name: string, policy: Policy, tools: Tool[], version: string, stamp: string, client: Client) {
  const job = policy.job;
  if (job && nativeTask(client, tools, name, version))
    return digest([stamp, version, tools.find((t) => t.name === name), client.getServerCapabilities()?.tasks]);
  if (job && !('statusTool' in job)) return null;
  const names = [name, ...(job ? [job.statusTool, job.resultTool, ...(job.cancelTool ? [job.cancelTool] : [])] : [])];
  const definitions = names.map((n) => tools.find((t) => t.name === n));
  return definitions.every(Boolean) ? digest([stamp, version, definitions]) : null;
}
async function session<T>(
  id: string,
  action: (
    context: Awaited<ReturnType<typeof accountFor>>,
    client: Client,
    tools: Tool[],
    version: string,
  ) => Promise<T>,
) {
  const account = await accountFor(id);
  try {
    return await withRemote(account.def, account.token, async (client, tools, version) => {
      const grants = await prisma.pluginGrant.findMany({ where: { connectionId: id, active: true } });
      const removed = grants.filter((g) => {
        const p = account.def.tools[g.tool];
        return !p || toolStamp(g.tool, p, tools, version, account.stamp, client) !== g.fingerprint;
      });
      if (removed.length)
        await prisma.pluginGrant.updateMany({
          where: { id: { in: removed.map((g) => g.id) } },
          data: { active: false },
        });
      return action(account, client, tools, version);
    });
  } catch (e) {
    if (e instanceof DomainError) throw e;
    return denied('PLUGIN_REMOTE', 502);
  }
}
export async function discover(connectionId: string) {
  return session(connectionId, async (account, client, tools, version) => ({
    version,
    tools: tools.map((t) => {
      const p = Object.hasOwn(account.def.tools, t.name) ? account.def.tools[t.name] : undefined;
      return {
        name: t.name,
        label: t.name.startsWith('resource:') ? String(t._meta?.uri) : t.name,
        kind: p?.kind ?? null,
        inputs: (p?.inputs ?? []).map((name) => {
          const prop = t.inputSchema.properties?.[name] as { type?: unknown } | undefined;
          return {
            name,
            type: typeof prop?.type === 'string' ? prop.type : 'object',
            required: Boolean(p?.requiredInputs.includes(name) || t.inputSchema.required?.includes(name)),
          };
        }),
        fixed: p?.fixed ?? {},
        text: p?.text ?? false,
        fields: p?.fields ?? [],
        openBase: p?.job?.openBase,
        fingerprint: p ? toolStamp(t.name, p, tools, version, account.stamp, client) : null,
      };
    }),
  }));
}
export async function grantAction(id: string, input: unknown) {
  const g = selection.parse(input);
  if (!isPluginSubject(g.subject)) denied();
  if (g.subject === 'workbench' && g.share) denied();
  return session(id, async (a, client, tools, version) => {
    const p = a.def.tools[g.tool];
    const tool = tools.find((t) => t.name === g.tool);
    if (
      !Object.hasOwn(a.def.tools, g.tool) ||
      !tool ||
      !p ||
      toolStamp(g.tool, p, tools, version, a.stamp, client) !== g.fingerprint
    )
      denied('PLUGIN_CHANGED', 409);
    if (p.kind === 'generate' && !g.confirmCompute) denied();
    if (g.choices.length && (p.kind === 'generate' || g.subject === 'workbench')) denied('PLUGIN_ARGUMENTS', 400);
    if (JSON.stringify([g.args, ...g.choices]).length > 6000 || g.title.includes(a.token))
      denied('PLUGIN_ARGUMENTS', 400);
    const validate = validators.getValidator(tool.inputSchema as Parameters<typeof validators.getValidator>[0]);
    for (const variant of [g.args, ...g.choices]) {
      if (Object.keys(variant).some((k) => !p.inputs.includes(k))) denied('PLUGIN_ARGUMENTS', 400);
      if (
        p.requiredInputs.some(
          (k) =>
            !Object.hasOwn(variant, k) || variant[k] === null || (typeof variant[k] === 'string' && !variant[k].trim()),
        )
      )
        denied('PLUGIN_ARGUMENTS', 400);
      const args = outboundArguments(a.def.id, g.tool, { ...variant, ...p.fixed });
      if (JSON.stringify(args).includes(a.token) || !validate(args).valid) denied('PLUGIN_ARGUMENTS', 400);
    }
    const args = { ...g.args, ...p.fixed };
    return prisma.$transaction(async (tx) => {
      const current = await tx.pluginConnection.findFirst({
        where: { id, workspaceId: a.row.workspaceId, active: true, binding: a.stamp },
      });
      if (!current) denied('PLUGIN_CHANGED', 409);
      const data = {
        connectionId: id,
        tool: g.tool,
        title: g.title,
        subject: g.subject,
        share: g.share,
        argsJson: JSON.stringify(args),
        choicesJson: JSON.stringify(g.choices),
        fingerprint: g.fingerprint,
      };
      const previous = await tx.pluginGrant.findUnique({ where: { id: g.requestId } });
      if (previous) {
        if (
          !previous.active ||
          Object.entries(data).some(([key, value]) => previous[key as keyof typeof data] !== value)
        )
          denied('PLUGIN_CONFLICT', 409);
        return { id: previous.id };
      }
      const grant = await tx.pluginGrant.create({ data: { id: g.requestId, ...data } });
      return { id: grant.id };
    });
  });
}
export async function revokeGrant(id: string) {
  const result = await prisma.pluginGrant.updateMany({
    where: { id, connection: { workspaceId: await workspace() } },
    data: { active: false },
  });
  if (!result.count) denied();
}
async function grantFor(id: string, subject?: string) {
  const grant = await prisma.pluginGrant.findFirst({
    where: { id, active: true, subject, connection: { active: true, workspaceId: await workspace() } },
  });
  if (!grant || !isPluginSubject(grant.subject)) denied();
  await accountFor(grant.connectionId);
  return grant;
}
export async function dashboard() {
  const workspaceId = await workspace();
  const grantScope = { connection: { workspaceId }, subject: { in: [...pluginSubjects] } };
  const accounts = await prisma.pluginConnection.findMany({
    where: { workspaceId },
    select: { id: true, provider: true, account: true, active: true },
  });
  const grants = await prisma.pluginGrant.findMany({
    where: grantScope,
    select: {
      id: true,
      title: true,
      tool: true,
      subject: true,
      active: true,
      share: true,
      connectionId: true,
      argsJson: true,
    },
  });
  const calls = await prisma.pluginInvocation.findMany({
    where: { grant: grantScope },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: { id: true, grantId: true, status: true, createdAt: true, messageId: true },
  });
  return {
    subjects: pluginSubjects,
    definitions: catalog().map((d) => ({
      id: d.id,
      label: d.label,
      endpoint: d.endpoint,
      accounts: Object.keys(d.accounts),
    })),
    accounts,
    grants,
    calls,
  };
}
export async function callHistory(connectionId: string, cursor?: string) {
  const scope = { grant: { connectionId, connection: { workspaceId: await workspace() }, subject: { in: [...pluginSubjects] } } };
  if (cursor && !(await prisma.pluginInvocation.findFirst({ where: { ...scope, id: cursor } }))) denied();
  const rows = await prisma.pluginInvocation.findMany({
    where: scope,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 26,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: { id: true, grantId: true, status: true, createdAt: true, messageId: true },
  });
  return { items: rows.slice(0, 25), nextCursor: rows.length > 25 ? rows[24].id : null };
}
export const pluginPrefix = 'ext_';
export async function pluginWorkspaceId() {
  const current = await prisma.syncWorkspace.findUnique({ where: { id: 'workspace' }, select: { workspaceId: true } });
  return current?.workspaceId;
}
export async function assistantGrants(
  identity: string | undefined,
  conversationId: string,
  authorizedWorkspace: string,
) {
  if (!isPluginSubject(identity) || identity === 'workbench' || authorizedWorkspace !== (await pluginWorkspaceId())) return [];
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, identityId: identity },
    select: { id: true },
  });
  if (!conversation) return [];
  const grants = await prisma.pluginGrant.findMany({
    where: { active: true, subject: identity, connection: { active: true, workspaceId: authorizedWorkspace } },
    include: { connection: { select: { provider: true, account: true, binding: true } } },
    orderBy: { id: 'asc' },
    take: 48,
  });
  const available = new Map<string, boolean>();
  for (const g of grants) {
    if (available.has(g.connectionId)) continue;
    const { provider, account, binding: stamp } = g.connection;
    try {
      available.set(g.connectionId, binding(provider, account).stamp === stamp.split('.')[0]);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      available.set(g.connectionId, false);
    }
  }
  return grants
    .filter((g) => available.get(g.connectionId))
    .map((g) => {
      const choices = JSON.parse(g.choicesJson) as Record<string, unknown>[];
      // Only alternate inputs explicitly approved for transmission to this identity are described to the model.
      const parameters = choices.length
        ? {
            type: 'object',
            properties: { choice: { type: 'integer', minimum: 0, maximum: choices.length } },
            additionalProperties: false,
          }
        : { type: 'object', properties: {}, additionalProperties: false };
      const description = choices.length
        ? g.title + ' (0 = default). ' + JSON.stringify(choices.map((args, i) => ({ choice: i + 1, args })))
        : g.title;
      return {
        type: 'function' as const,
        function: { name: pluginPrefix + g.id.replaceAll('-', ''), description, parameters },
      };
    });
}
export function grantIdFromName(name: string) {
  const match = /^ext_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/.exec(name);
  return match?.slice(1).join('-') ?? denied();
}
const emptyReceipt = Prisma.validator<Prisma.PluginInvocationSelect>()({ id: true, status: true });
export async function invoke(
  grantId: string,
  subject: string,
  requestKey: string,
  messageId: string | null = null,
  ownerPreview = false,
  choice = 0,
) {
  if (!isPluginSubject(subject)) denied();
  const g = await grantFor(grantId, subject);
  const account = await accountFor(g.connectionId);
  const policy = account.def.tools[g.tool];
  if (!policy) denied();
  const choices = JSON.parse(g.choicesJson) as Record<string, unknown>[];
  if (
    !Number.isInteger(choice) ||
    choice < 0 ||
    choice > choices.length ||
    (policy.kind === 'generate' && choice !== 0)
  )
    denied('PLUGIN_ARGUMENTS', 400);
  const args = outboundArguments(
    account.def.id,
    g.tool,
    choice === 0 ? JSON.parse(g.argsJson) : { ...choices[choice - 1], ...policy.fixed },
  );
  // A compute grant is a one-time confirmation of these exact parameters.
  const key = policy.kind === 'generate' ? 'confirmed-generation' : requestKey;
  const id = uuid();
  try {
    await prisma.pluginInvocation.create({
      data: { id, grantId, requestKey: key, messageId, choice, status: 'unknown', createdAt: new Date().toISOString() },
    });
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== 'P2002') throw e;
    const previous = await prisma.pluginInvocation.findUniqueOrThrow({
      where: { grantId_requestKey: { grantId, requestKey: key } },
      select: { ...emptyReceipt, choice: true },
    });
    if (previous.choice !== choice) denied('PLUGIN_CONFLICT', 409);
    return { id: previous.id, title: g.title, status: previous.status };
  }
  try {
    return await session(g.connectionId, async (a, client, tools, version) => {
      await grantFor(grantId, subject);
      if (toolStamp(g.tool, policy, tools, version, a.stamp, client) !== g.fingerprint) denied('PLUGIN_CHANGED', 409);
      const settle = async (data: Prisma.PluginInvocationUpdateManyMutationInput) => {
        const updated = await prisma.pluginInvocation.updateMany({
          where: {
            id,
            grant: {
              id: g.id,
              subject,
              active: true,
              connection: { active: true, binding: a.stamp, workspaceId: await workspace() },
            },
          },
          data,
        });
        if (!updated.count) denied();
      };
      const params = { name: g.tool, arguments: args };
      if (policy.job && nativeTask(client, tools, g.tool, version)) {
        const created = await client.request({ method: 'tools/call', params }, CreateTaskResultSchema, {
          task: {},
          timeout: 15000,
        });
        await grantFor(grantId, subject);
        const jobId = jobField(created.task, 'taskId');
        if (jobId.includes(a.token)) denied('PLUGIN_REMOTE', 502);
        const receipt = {
          native: true,
          pollMs: created.task.pollInterval,
          canCancel: Boolean(client.getServerCapabilities()?.tasks?.cancel),
        };
        await settle({ jobId, status: 'working', receipt: JSON.stringify({ ...receipt, protocolVersion: version }) });
        return { id, title: g.title, status: 'working' };
      }
      const resource = a.def.resources.find((r) => resourceTool(r.uri) === g.tool);
      let result;
      if (resource) {
        const read = await client.readResource({ uri: resource.uri }, { timeout: 12000 });
        const item = read.contents[0];
        if (
          read.contents.length !== 1 ||
          item?.uri !== resource.uri ||
          item.mimeType !== resource.mime ||
          !('text' in item) ||
          typeof item.text !== 'string'
        )
          denied('PLUGIN_REMOTE', 502);
        result = { structuredContent: { uri: resource.uri, mimeType: resource.mime, text: item.text } };
      } else result = await client.callTool(params, undefined, { timeout: 15000 });
      await grantFor(grantId, subject);
      if ('isError' in result && result.isError) {
        await settle({ status: 'failed' });
        return { id, title: g.title, status: 'failed' };
      }
      const raw = remoteData(result);
      const jobId = policy.job && 'idField' in policy.job ? jobField(raw, policy.job.idField) : null;
      if (jobId?.includes(a.token)) denied('PLUGIN_REMOTE', 502);
      const status = jobId ? 'working' : 'completed';
      const visible =
        !jobId && (subject === 'workbench' || g.share || ownerPreview || policy.kind === 'metadata')
          ? project(raw, policy)
          : undefined;
      if (visible !== undefined && JSON.stringify(visible).includes(a.token)) denied('PLUGIN_REMOTE', 502);
      const receipt = policy.kind === 'metadata' && visible !== undefined ? { data: visible } : {};
      await settle({ status, jobId, receipt: JSON.stringify({ ...receipt, protocolVersion: version }) });
      return {
        id,
        title: g.title,
        status,
        ...(visible !== undefined && (subject === 'workbench' || g.share || ownerPreview) ? { data: visible } : {}),
      };
    });
  } catch (e) {
    if (e instanceof DomainError && ['PLUGIN_CHANGED', 'PLUGIN_DENIED'].includes(e.code)) {
      await prisma.pluginInvocation.update({ where: { id }, data: { status: 'denied' } });
      throw e;
    }
    return { id, title: g.title, status: 'unknown' };
  }
}
async function callFor(id: string) {
  const row = await prisma.pluginInvocation.findFirst({
    where: { id, grant: { connection: { workspaceId: await workspace() } } },
    include: { grant: true },
  });
  if (!row) denied();
  await grantFor(row.grantId);
  return row;
}
export async function readReceipt(id: string) {
  const row = await callFor(id);
  const { def, row: account } = await accountFor(row.grant.connectionId);
  if (row.status === 'completed') {
    await session(account.id, async (a, client, tools, version) => {
      const g = row.grant;
      if (toolStamp(g.tool, a.def.tools[g.tool], tools, version, a.stamp, client) !== g.fingerprint)
        denied('PLUGIN_CHANGED', 409);
      await grantFor(g.id);
    });
  }
  const job = def.tools[row.grant.tool]?.job;
  return {
    id,
    provider: account.provider,
    account: account.account,
    createdAt: row.createdAt,
    status: row.status,
    canPreview: def.tools[row.grant.tool]?.kind === 'content',
    canCancel: Boolean(job && 'cancelTool' in job && job.cancelTool),
    title: row.grant.title,
    tool: row.grant.tool,
    subject: row.grant.subject,
    job: Boolean(row.jobId),
    messageId: row.messageId,
    ...JSON.parse(row.receipt),
  };
}
export async function previewContent(id: string, requestId: string) {
  const row = await callFor(id);
  const { def } = await accountFor(row.grant.connectionId);
  if (def.tools[row.grant.tool]?.kind !== 'content') denied();
  return invoke(row.grantId, row.grant.subject, requestId, null, true, row.choice);
}
export async function track(id: string, cancel: boolean) {
  const row = await callFor(id);
  if (!row.jobId || ['completed', 'failed', 'cancelled'].includes(row.status)) return readReceipt(id);
  const g = row.grant;
  try {
    return await session(g.connectionId, async (a, client, tools, version) => {
      const p = a.def.tools[g.tool],
        job = p?.job;
      if (!job || toolStamp(g.tool, p, tools, version, a.stamp, client) !== g.fingerprint)
        denied('PLUGIN_CHANGED', 409);
      const saved = JSON.parse(row.receipt);
      const taskId = row.jobId!;
      const fallback = 'statusTool' in job ? job : undefined;
      if (!saved.native && !fallback) denied('PLUGIN_CHANGED', 409);
      const args = fallback ? { [fallback.argument]: taskId } : {};
      const remote = async (name: string) => {
        await grantFor(g.id);
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15000 });
        await grantFor(g.id);
        return remoteData(result);
      };
      let status = 'unknown',
        receipt = row.receipt;
      if (cancel) {
        if (saved.native ? !saved.canCancel : !fallback?.cancelTool) denied();
        const claimed = await prisma.pluginInvocation.updateMany({
          where: { id, revision: row.revision, status: { not: 'cancel_requested' } },
          data: { status: 'cancel_requested', revision: { increment: 1 } },
        });
        if (claimed.count) {
          await grantFor(g.id);
          if (saved.native) await client.experimental.tasks.cancelTask(taskId, { timeout: 10000 });
          else await remote(fallback!.cancelTool!);
        }
        return readReceipt(id);
      }
      await grantFor(g.id);
      const task = saved.native ? await client.experimental.tasks.getTask(taskId, { timeout: 10000 }) : null;
      if (task && task.taskId !== taskId) denied('PLUGIN_REMOTE', 502);
      const state = task ? task.status : jobField(await remote(fallback!.statusTool), fallback!.stateField);
      if (state === (task ? 'completed' : fallback!.completed)) {
        let data: unknown;
        if (task) {
          await grantFor(g.id);
          const result = await client.experimental.tasks.getTaskResult(taskId, CallToolResultSchema, {
            timeout: 10000,
          });
          data = remoteData(result);
          const output = tools.find((t) => t.name === g.tool)?.outputSchema;
          if (output && !validators.getValidator(output as Parameters<typeof validators.getValidator>[0])(data).valid)
            denied('PLUGIN_REMOTE', 502);
        } else data = await remote(fallback!.resultTool);
        const artifacts = artifactList(data, job);
        if (JSON.stringify(artifacts).includes(a.token)) denied('PLUGIN_REMOTE', 502);
        receipt = JSON.stringify({ ...saved, artifacts });
        status = 'completed';
      } else if (state === (task ? 'cancelled' : fallback!.cancelled)) status = 'cancelled';
      else if (state === (task ? 'failed' : fallback!.failed)) status = 'failed';
      else if ((task ? ['working'] : fallback!.working).includes(state))
        status = row.status === 'cancel_requested' ? 'cancel_requested' : 'working';
      if (task?.pollInterval && status !== 'completed')
        receipt = JSON.stringify({ ...saved, pollMs: task.pollInterval });
      await grantFor(g.id);
      await prisma.pluginInvocation.updateMany({
        where: {
          id,
          revision: row.revision,
          grant: { active: true, connection: { active: true, binding: a.stamp, workspaceId: await workspace() } },
        },
        data: { status, receipt, revision: { increment: 1 } },
      });
      return readReceipt(id);
    });
  } catch (error) {
    if (!(error instanceof DomainError) || !['PLUGIN_REMOTE', 'PLUGIN_LIMIT'].includes(error.code)) throw error;
    // Failure to observe a job never justifies resubmission or a terminal status.
    if (!cancel)
      await prisma.pluginInvocation.updateMany({
        where: { id, revision: row.revision },
        data: { status: 'unknown', revision: { increment: 1 } },
      });
    return readReceipt(id);
  }
}
