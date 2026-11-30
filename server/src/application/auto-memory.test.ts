import { randomUUID } from 'node:crypto';
import express from 'express';
import ownerRequest from '../test-auth.js';
import { app as ownerApp } from '../app.js';
import { chatEvidenceUrl } from '../domain/chat-evidence.js';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { prisma } from '../infrastructure/prisma.js';
import { commandsFor } from './agent-memory.js';
import { readChatCitation } from './knowledge.js';
import { CommandService } from './commands.js';
import { KnowledgeService, knowledgeHash, knowledgeSource, registerKnowledgeCommands } from './knowledge.js';
import { registerGraphCommands } from './knowledge-graph.js';
import { OrganizationService, type OrganizationModel } from './knowledge-organizations.js';
import { internalActor, ownerActor, type Actor } from './security.js';
import { createKnowledgeRouter } from '../routes/knowledge.js';
import { AutoMemoryCrash, AutoMemoryService, clearAutoMemory } from './auto-memory.js';
import { appendAutoMemoryAssistant, beginAutoMemoryTurn, completeAutoMemoryTurn, failAutoMemoryTurn } from './auto-memory-chat.js';
import { assertSingleMemoryScope } from './auto-memory-suggestions.js';
import { AUTO_MEMORY_SYSTEM_PROMPT, SOURCE_PART_CHARS, scopeKey, type FrozenSnapshot } from './auto-memory-types.js';
import { CHAT_PART_CHARS, chatTurnText, messageRef, readTurnSource } from './conversation-evidence.js';
import { applyLegacyExcerptMigration, revertLegacyExcerptMigration } from './legacy-chat-excerpts.js';
import { LibraryService } from './library/service.js';
import { clearLibraryData, clearLibraryTaxonomy } from './library/cleanup.js';
import { rehearseAutoMemoryMigration } from './auto-memory-migration.js';
import { readMemoryUsage } from './auto-memory-model.js';
import { listMemoryJobs } from './auto-memory-jobs.js';
import { DomainError } from '../domain/task.js';

registerKnowledgeCommands();
registerGraphCommands();
const commands = new CommandService();
const knowledge = new KnowledgeService();
let nowMs = Date.parse('2026-10-15T00:00:00.000Z');
let configured = true;

class FakeModel implements OrganizationModel {
  calls: Array<Array<{ role: 'system' | 'user'; content: string }>> = [];
  impl: OrganizationModel['complete'] = async (messages) => ({ text: JSON.stringify(candidateFrom(snapshotOf(messages))) });
  async complete(messages: Array<{ role: 'system' | 'user'; content: string }>, _signal?: AbortSignal) {
    this.calls.push(messages);
    return this.impl(messages, _signal);
  }
}

const model = new FakeModel();
let service = newService();

function newService(extra: { afterOutputSaved?: () => Promise<void> } = {}) {
  return new AutoMemoryService({ now: () => new Date(nowMs), model, hasModelConfig: async () => configured, ...extra });
}
function snapshotOf(messages: Array<{ role: string; content: string }>) {
  return JSON.parse(messages[1].content) as FrozenSnapshot;
}
function candidateFrom(snapshot: FrozenSnapshot, patch: Record<string, unknown> = {}) {
  const source = snapshot.sources[0];
  return {
    summary: '提炼',
    candidates: [{
      action: 'create', targetId: null, expectedRevision: null, kind: 'fact', title: '已确认事实', content: '来源中的稳定事实',
      reason: '资料写明了这一点', importance: 3, labels: ['来源'],
      evidence: [{ type: source.sourceType, id: source.sourceId, revision: source.revision, hash: source.evidenceHash }],
      ...patch,
    }],
  };
}
function emptyOutput() {
  return { text: JSON.stringify({ summary: '没有值得记忆的内容', candidates: [] }) };
}
async function clean() {
  await clearAutoMemory(prisma);
  await clearLibraryData(prisma);
  await prisma.reviewBatch.deleteMany();
  await prisma.reviewRule.deleteMany();
  await prisma.organizationRequest.deleteMany();
  await prisma.workingBrief.deleteMany();
  await prisma.graphLink.deleteMany();
  await prisma.entity.deleteMany();
  await prisma.memoryVersion.deleteMany();
  await prisma.memory.deleteMany();
  await prisma.materialVersion.deleteMany();
  await prisma.material.deleteMany();
  await clearLibraryTaxonomy(prisma);
  await prisma.message.deleteMany();
  await prisma.conversation.deleteMany();
  await prisma.proposal.deleteMany();
  await prisma.requestReceipt.deleteMany();
  await prisma.changeRecord.deleteMany();
  await prisma.connection.deleteMany();
  await prisma.taskTag.deleteMany();
  await prisma.taskTopicAssignment.deleteMany();
  await prisma.task.updateMany({ data: { parentId: null } });
  await prisma.task.deleteMany();
  await prisma.topic.deleteMany();
}
async function write(kind: string, input: Record<string, unknown>, targetId?: string, expectedRevision?: number) {
  const response = await commands.submit(ownerActor, { requestId: randomUUID(), commands: [{ kind, input, targetId, expectedRevision }] });
  expect(response.status).toBe('applied');
  return response.results[0] as { id: string; revision: number; contentHash?: string; changeId?: string };
}
const topic = async (name = '中文项目') => (await write('topic.create', { name })).id;
async function approveExistingProposal(proposal: { id: string; revision: number }) {
  return commands.approve(ownerActor, proposal.id, { requestId: randomUUID(), expectedRevision: proposal.revision });
}
/** One synthetic assistant turn. `finish: 'none'` leaves it collecting; `runState` adds the owning run. */
async function chatTurn(topicId: string | null, userText: string, assistantText: string, options: { conversationId?: string; identityId?: string; finish?: 'complete' | 'fail' | 'none'; runState?: string } = {}) {
  const at = new Date(nowMs).toISOString();
  const conversation = options.conversationId ? { id: options.conversationId } : await prisma.conversation.create({ data: { identityId: options.identityId ?? 'work', createdAt: at, updatedAt: at } });
  const user = await prisma.message.create({ data: { conversationId: conversation.id, role: 'user', content: userText, status: 'completed', createdAt: at } });
  await beginAutoMemoryTurn({ conversationId: conversation.id, userMessageId: user.id, topicId, createdAt: at });
  await prisma.message.create({ data: { conversationId: conversation.id, role: 'tool', content: '工具原文不应进入来源', status: 'completed', createdAt: at } });
  const assistant = await prisma.message.create({ data: { conversationId: conversation.id, role: 'assistant', content: assistantText, status: 'completed', createdAt: at } });
  await appendAutoMemoryAssistant(user.id, assistant.id);
  if (options.runState) await prisma.agentRun.create({ data: { conversationId: conversation.id, sourceUserMessageId: user.id, requestKey: randomUUID(), requestHash: 'synthetic', state: options.runState, contextJson: '{}', modelMessagesJson: '[]', cursorJson: '{}', createdAt: at, updatedAt: at } });
  const finish = options.finish ?? 'complete';
  if (finish === 'complete') await completeAutoMemoryTurn(user.id, at);
  if (finish === 'fail') await failAutoMemoryTurn(user.id, at);
  return { conversationId: conversation.id, user, assistant };
}
/** Recreates what the retired background writer stored for a one-part turn. */
async function legacyExcerpt(turn: Awaited<ReturnType<typeof chatTurn>>, topicId: string | null) {
  const at = new Date(nowMs).toISOString();
  const id = `auto-chat:${turn.user.id}:0`;
  const content = chatTurnText(turn.user.content, [turn.assistant.content]);
  const metadata = { provider: 'builtin', sessionId: turn.conversationId, messageIds: [turn.user.id, turn.assistant.id], completeness: 'excerpt', autoMemoryTurnId: turn.user.id, part: 0, partCount: 1 };
  await prisma.material.create({ data: { id, topicId, kind: 'thread', title: `聊天摘录 · ${turn.user.id} · 1`, createdAt: at, updatedAt: at, versions: { create: { revision: 1, content, contentHash: knowledgeHash(`${content}\0`), metadata: JSON.stringify(metadata), createdAt: at } } } });
  await prisma.autoMemoryTurn.update({ where: { id: turn.user.id }, data: { status: 'completed', materialIds: JSON.stringify([id]) } });
  return id;
}
type StoredPreview = Array<{ detail: { evidenceSummaries: Array<Record<string, unknown>> } }>;
async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

describe('auto memory distillation', () => {
  beforeEach(async () => {
    await clean();
    nowMs = Date.parse('2026-10-15T00:00:00.000Z');
    configured = true;
    model.calls = [];
    model.impl = async (messages) => ({ text: JSON.stringify(candidateFrom(snapshotOf(messages))) });
    service = newService();
  });
  afterAll(clean);

  it('keeps committed sources scheduled when a later source scan fails, then resumes idempotently', async () => {
    const topicId = await topic();
    const first = await write('material.create', { topicId, title: '第一份', content: '第一份事实', kind: 'text' });
    const second = await write('material.create', { topicId, title: '第二份', content: '第二份事实', kind: 'text' });
    const scanner = service as unknown as { prepareMaterial: (...args: unknown[]) => Promise<unknown> };
    const prepare = scanner.prepareMaterial.bind(service);
    let calls = 0;
    const spy = vi.spyOn(scanner, 'prepareMaterial').mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error('injected scan interruption');
      return prepare(...args);
    });
    try {
      await expect(service.scan()).rejects.toThrow('injected scan interruption');
      expect(await prisma.autoMemorySource.count({ where: { scopeKey: scopeKey(topicId), available: true } })).toBe(1);
      expect(await prisma.autoMemoryScope.findUniqueOrThrow({ where: { id: scopeKey(topicId) } })).toMatchObject({ dirtySince: new Date(nowMs).toISOString(), dueAt: new Date(nowMs + 60_000).toISOString() });
    } finally { spy.mockRestore(); }
    await service.scan();
    await service.scan();
    const sources = await prisma.autoMemorySource.findMany({ where: { scopeKey: scopeKey(topicId), available: true } });
    expect(sources.map((row) => row.sourceId).sort()).toEqual([first.id, second.id].sort());
    expect(sources.map((row) => row.revision)).toEqual([1, 1]);
  });

  it('backfills an enabled scope, proposes once, and writes memory only after approval', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源文档', content: '项目采用 SQLite，保留中文决策。', kind: 'markdown' });
    await service.scan();
    expect((await service.state(topicId)).enabled).toBe(true);
    expect((await service.state(topicId)).pendingSourceCount).toBe(1);
    await service.tick();
    expect(model.calls).toHaveLength(0);
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0][0].content).toBe(AUTO_MEMORY_SYSTEM_PROMPT);
    expect(await prisma.memory.count({ where: { topicId } })).toBe(0);
    expect((await service.state(topicId)).pendingProposalCount).toBe(1);
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    expect((await service.state(topicId)).pendingProposalCount).toBe(1);
    const proposal = (await service.proposals(topicId)).items[0];
    await approveExistingProposal(proposal);
    const savedMemory = await prisma.memory.findFirstOrThrow({ where: { topicId } });
    expect(await prisma.memory.count({ where: { topicId } })).toBe(1);
    expect(await prisma.memoryVersion.count({ where: { memoryId: savedMemory.id } })).toBe(1);
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
  });

  it('waits through changes inside 60 seconds and runs once after the quiet period', async () => {
    const topicId = await topic();
    const source = await write('material.create', { topicId, title: '来源', content: '第一版', kind: 'text' });
    const start = nowMs;
    await service.scan();
    nowMs = start + 30_000;
    await write('material.update', { content: '第二版' }, source.id, source.revision);
    await service.scan();
    nowMs = start + 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(0);
    nowMs = start + 90_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
  });

  it('claims a scope by five minutes even while edits continue', async () => {
    const topicId = await topic();
    const source = await write('material.create', { topicId, title: '来源', content: '起始', kind: 'text' });
    const start = nowMs;
    await service.scan();
    let revision = source.revision;
    for (let elapsed = 30_000; elapsed <= 270_000; elapsed += 30_000) {
      nowMs = start + elapsed;
      const updated = await write('material.update', { content: `版本${elapsed}` }, source.id, revision);
      revision = updated.revision;
      await service.scan();
    }
    nowMs = start + 299_000;
    await service.tick();
    expect(model.calls).toHaveLength(0);
    nowMs = start + 300_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
  });

  it('runs one model call at a time and gives the next due scope a later turn', async () => {
    const topicA = await topic('清单A');
    await write('material.create', { topicId: topicA, title: 'A', content: '资料A', kind: 'text' });
    await service.scan();
    nowMs += 1_000;
    const topicB = await topic('清单B');
    await write('material.create', { topicId: topicB, title: 'B', content: '资料B', kind: 'text' });
    await service.scan();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    model.impl = async (messages) => { await gate; return { text: JSON.stringify(candidateFrom(snapshotOf(messages))) }; };
    nowMs += 60_000;
    const first = service.tick();
    await waitFor(() => model.calls.length === 1);
    const second = service.tick();
    await second;
    expect(model.calls).toHaveLength(1);
    release();
    await first;
    expect(model.calls).toHaveLength(1);
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(2);
    expect(new Set(model.calls.map((call) => snapshotOf(call).topicId))).toEqual(new Set([topicA, topicB]));
  });

  it('drops a stale model result and keeps the new source pending', async () => {
    const topicId = await topic();
    const source = await write('material.create', { topicId, title: '来源', content: '旧正文', kind: 'text' });
    model.impl = async () => {
      await write('material.update', { content: '新正文' }, source.id, source.revision);
      return { text: JSON.stringify({ summary: '过期', candidates: [{ action: 'create', targetId: null, expectedRevision: null, kind: 'fact', title: '过期结论', content: '旧正文里的事实', reason: '来自旧快照', importance: 3, labels: [], evidence: [{ type: 'material', id: source.id, revision: 1 }] }] }) };
    };
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(await prisma.proposal.count()).toBe(0);
    expect(await prisma.memory.count()).toBe(0);
    const job = await prisma.autoMemoryJob.findFirstOrThrow();
    expect(job.errorCode).toBe('SOURCE_STALE');
    expect((await service.state(topicId)).pendingSourceCount).toBe(1);
    model.impl = async (messages) => ({ text: JSON.stringify(candidateFrom(snapshotOf(messages))) });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(2);
    expect((await service.state(topicId)).pendingProposalCount).toBe(1);
    expect(await prisma.memory.count()).toBe(0);
  });

  it('ignores a model result that arrives after the scope is disabled or archived', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    model.impl = async (messages) => {
      const state = await service.state(topicId);
      await service.setEnabled(ownerActor, topicId, false, state.revision);
      return { text: JSON.stringify(candidateFrom(snapshotOf(messages))) };
    };
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(await prisma.proposal.count()).toBe(0);
    expect((await service.state(topicId)).state).toBe('disabled');
    const archived = await topic('归档清单');
    await write('material.create', { topicId: archived, title: '来源', content: '正文', kind: 'text' });
    model.calls = [];
    model.impl = async () => {
      await prisma.topic.update({ where: { id: archived }, data: { archivedAt: new Date(nowMs).toISOString() } });
      return { text: JSON.stringify({ summary: '迟到', candidates: [{ action: 'create', targetId: null, expectedRevision: null, kind: 'fact', title: '不应写入', content: '归档后的结论', reason: '迟到', importance: 2, labels: [], evidence: [{ type: 'material', id: 'missing', revision: 1 }] }] }) };
    };
    service = newService();
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(await prisma.memory.count({ where: { topicId: archived } })).toBe(0);
    expect(await prisma.proposal.count()).toBe(0);
    expect((await service.state(archived)).state).toBe('archived');
  });

  it('lets only one of two simultaneous ticks claim the same snapshot', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    const other = newService();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    model.impl = async (messages) => { await gate; return { text: JSON.stringify(candidateFrom(snapshotOf(messages))) }; };
    await service.scan();
    nowMs += 60_000;
    const left = service.tick();
    const right = other.tick();
    try {
      await Promise.race([left, right]);
      // The losing claimant may return before the winner gets its next pooled
      // read. Wait for observable model entry instead of relying on that order.
      await waitFor(() => model.calls.length === 1);
      expect(model.calls).toHaveLength(1);
    } finally { release(); }
    await Promise.all([left, right]);
    expect(model.calls).toHaveLength(1);
    expect(await prisma.autoMemoryJob.count({ where: { status: { in: ['running', 'proposed', 'completed'] } } })).toBe(1);
  });

  it('marks an expired lease INTERRUPTED and does not call the model again', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    model.impl = async (messages) => { await gate; return { text: JSON.stringify(candidateFrom(snapshotOf(messages))) }; };
    await service.scan();
    nowMs += 60_000;
    const pending = service.tick();
    await waitFor(() => model.calls.length === 1);
    nowMs += 121_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    release();
    await pending;
    const job = await prisma.autoMemoryJob.findFirstOrThrow();
    expect(job.errorCode).toBe('INTERRUPTED');
    expect(await prisma.proposal.count()).toBe(0);
    expect(await prisma.memory.count()).toBe(0);
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
  });

  it('keeps pending sources and skips the model when no builtin model is configured', async () => {
    configured = false;
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(0);
    const state = await service.state(topicId);
    expect(state.state).toBe('unconfigured');
    expect(state.pendingSourceCount).toBe(1);
    await expect(service.run(ownerActor, topicId, randomUUID())).rejects.toMatchObject({ code: 'MODEL_UNCONFIGURED' });
  });

  it('fails the whole batch for invalid JSON and retries from the current source', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    let attempts = 0;
    model.impl = async (messages) => {
      attempts += 1;
      if (attempts === 1) return { text: 'not-json' };
      return { text: JSON.stringify(candidateFrom(snapshotOf(messages))) };
    };
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(await prisma.proposal.count()).toBe(0);
    expect(await prisma.memory.count()).toBe(0);
    const failed = await prisma.autoMemoryJob.findFirstOrThrow({ where: { errorCode: 'INVALID_MODEL_OUTPUT' } });
    const requestId = randomUUID();
    await service.retry(ownerActor, failed.id, requestId);
    await service.retry(ownerActor, failed.id, requestId);
    expect(model.calls).toHaveLength(2);
    expect(await prisma.proposal.count()).toBe(1);
    expect(await prisma.memory.count()).toBe(0);
    expect(await prisma.autoMemoryJob.count({ where: { status: 'failed' } })).toBe(1);
  });

  it('rejects extra fields and out-of-range evidence without creating a proposal', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    model.impl = async () => ({ text: JSON.stringify({ summary: '多余', candidates: [], extra: true }) });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect((await prisma.autoMemoryJob.findFirstOrThrow()).errorCode).toBe('INVALID_MODEL_OUTPUT');
    expect(await prisma.proposal.count()).toBe(0);
    await clean();
    nowMs += 1_000;
    model.calls = [];
    const next = await topic();
    const source = await write('material.create', { topicId: next, title: '来源', content: '正文', kind: 'text' });
    model.impl = async () => ({ text: JSON.stringify({ summary: '越界', candidates: [{ action: 'create', targetId: null, expectedRevision: null, kind: 'fact', title: '越界', content: '没有这次来源', reason: '越界', importance: 3, labels: [], evidence: [{ type: 'material', id: source.id, revision: 9 }] }] }) });
    service = newService();
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect((await prisma.autoMemoryJob.findFirstOrThrow()).errorCode).toBe('INVALID_MODEL_OUTPUT');
    expect(await prisma.proposal.count()).toBe(0);
    expect(await prisma.memory.count()).toBe(0);
  });

  it('completes an empty candidate list and marks the source processed', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '没有值得记忆的内容', kind: 'text' });
    model.impl = async () => emptyOutput();
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    const job = await prisma.autoMemoryJob.findFirstOrThrow();
    expect(job.status).toBe('completed');
    expect(await prisma.proposal.count()).toBe(0);
    expect((await service.state(topicId)).pendingSourceCount).toBe(0);
    expect((await service.state(topicId)).state).toBe('idle');
  });

  it('reuses one pending proposal across organization and a repeated identical submission', async () => {
    const topicId = await topic();
    const source = await write('material.create', { topicId, title: '来源', content: '项目采用 SQLite。', kind: 'markdown' });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    const proposal = (await service.proposals(topicId)).items[0];
    const stored = (JSON.parse((await prisma.proposal.findUniqueOrThrow({ where: { id: proposal.id } })).commands) as Array<{ kind: string; input: Record<string, unknown> }>)[0];
    const command = { kind: stored.kind, input: stored.input };
    const organizations = new OrganizationService();
    const created = await organizations.create(ownerActor, { topicId, purpose: '定期回顾同一结论', provider: 'external', materialIds: [source.id] });
    const submitted = await organizations.submitCandidates(ownerActor, created.id, { summary: '同一结论', commands: [command] });
    expect(submitted.proposalIds).toEqual([proposal.id]);
    expect(await prisma.proposal.count({ where: { status: 'pending' } })).toBe(1);
    await commands.reject(ownerActor, proposal.id, { expectedRevision: proposal.revision });
    const again = await organizations.create(ownerActor, { topicId, purpose: '拒绝后相同来源', provider: 'external', materialIds: [source.id] });
    await organizations.submitCandidates(ownerActor, again.id, { summary: '同一结论', commands: [command] });
    expect(await prisma.proposal.count()).toBe(1);
    const revised = await write('material.update', { content: '项目改为保留本地 SQLite，并记录备份。' }, source.id, source.revision);
    model.impl = async (messages) => ({ text: JSON.stringify(candidateFrom(snapshotOf(messages), { title: '新的存储结论', content: '备份也需要保留。' })) });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(await prisma.proposal.count({ where: { status: 'pending' } })).toBe(1);
    const fresh = (await service.proposals(topicId)).items[0];
    expect(fresh.id).not.toBe(proposal.id);
    expect(JSON.parse((await prisma.proposal.findUniqueOrThrow({ where: { id: fresh.id } })).commands)[0].input.evidence[0].revision).toBe(revised.revision);
  });

  it('returns 409 when the target memory changes before approval and does not overwrite it', async () => {
    const topicId = await topic();
    const source = await write('material.create', { topicId, title: '来源', content: '采用 SQLite。', kind: 'text' });
    const memory = await write('memory.create', { topicId, title: '数据库', content: '使用 SQLite', kind: 'decision', evidence: [{ type: 'material', id: source.id, revision: source.revision, hash: source.contentHash }] });
    model.impl = async (messages) => {
      const snapshot = snapshotOf(messages);
      const current = snapshot.memories[0];
      return { text: JSON.stringify(candidateFrom(snapshot, { action: 'update', targetId: current.id, expectedRevision: current.revision, title: '数据库', content: '模型想改成的正文', kind: 'decision' })) };
    };
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(await prisma.memory.findUniqueOrThrow({ where: { id: memory.id } })).toMatchObject({ content: '使用 SQLite', revision: 1 });
    await write('memory.update', { content: '用户刚写的正文' }, memory.id, memory.revision);
    const proposal = (await service.proposals(topicId)).items[0];
    await expect(approveExistingProposal(proposal)).rejects.toMatchObject({ code: 'VERSION_CONFLICT', status: 409 });
    expect(await prisma.memory.findUniqueOrThrow({ where: { id: memory.id } })).toMatchObject({ content: '用户刚写的正文', revision: 2 });
  });

  it('covers every material instead of stopping at a page, and splits a 12001-character source into three parts', async () => {
    const topicId = await topic();
    const stamp = new Date(nowMs).toISOString();
    await prisma.$transaction(async (tx) => {
      for (let index = 0; index < 101; index += 1) {
        const id = `mat-${String(index).padStart(3, '0')}`;
        const content = `资料${index}`;
        await tx.material.create({ data: { id, topicId, kind: 'text', title: `资料${index}`, revision: 1, createdAt: stamp, updatedAt: stamp } });
        await tx.materialVersion.create({ data: { id: `ver-${id}`, materialId: id, revision: 1, content, contentHash: knowledgeHash(`${content}\0`), createdAt: stamp } });
      }
    });
    model.impl = async () => emptyOutput();
    await service.scan();
    const seen = new Set<string>();
    for (let turn = 0; turn < 20 && seen.size < 101; turn += 1) {
      nowMs += 60_000;
      await service.tick();
      for (const call of model.calls) for (const source of snapshotOf(call).sources) seen.add(source.sourceId);
    }
    expect(seen.size).toBe(101);
    expect(model.calls.length).toBe(13);
    expect((await service.state(topicId)).pendingSourceCount).toBe(0);
    const longTopic = await topic('长文');
    const content = `${'测'.repeat(12_000)}尾`;
    await write('material.create', { topicId: longTopic, title: '长文', content, kind: 'text' });
    model.calls = [];
    service = newService();
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    const parts = snapshotOf(model.calls[0]).sources.slice().sort((left, right) => left.part - right.part);
    expect(parts.map((part) => part.part)).toEqual([0, 1, 2]);
    expect(parts[2].text).toBe('尾');
    expect(parts.reduce((sum, part) => sum + part.text.length, 0)).toBe(12_001);
  }, 30_000); // 101 sources across 13 extraction turns on slower CI filesystems.

  it('stops distilling a deleted or moved source in the old scope and sees it in the new scope', async () => {
    const origin = await topic('原清单');
    const destination = await topic('新清单');
    const moved = await write('material.create', { topicId: origin, title: '会移动', content: '移动正文', kind: 'text' });
    const removed = await write('material.create', { topicId: origin, title: '会归档', content: '归档正文', kind: 'text' });
    await service.scan();
    await prisma.material.update({ where: { id: moved.id }, data: { topicId: destination } });
    await write('material.archive', { archived: true }, removed.id, removed.revision);
    await service.scan();
    expect(await prisma.autoMemorySource.findFirst({ where: { sourceId: moved.id, scopeKey: scopeKey(origin) } })).toMatchObject({ available: false });
    expect(await prisma.autoMemorySource.findFirst({ where: { sourceId: removed.id, scopeKey: scopeKey(origin) } })).toMatchObject({ available: false });
    expect(await prisma.autoMemorySource.findFirst({ where: { sourceId: moved.id, scopeKey: scopeKey(destination), available: true } })).toBeTruthy();
    model.impl = async () => emptyOutput();
    nowMs += 60_000;
    await service.tick();
    expect(snapshotOf(model.calls[0]).topicId).toBe(destination);
    expect(snapshotOf(model.calls[0]).sources.map((source) => source.sourceId)).toEqual([moved.id]);
  });

  it('continues with a new source while a failed source stays visible', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '失败来源', content: '旧资料', kind: 'text' });
    model.impl = async () => ({ text: '{' });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect((await service.state(topicId)).failedSourceCount).toBe(1);
    await write('material.create', { topicId, title: '新资料', content: '新的事实来源', kind: 'text' });
    model.impl = async (messages) => ({ text: JSON.stringify(candidateFrom(snapshotOf(messages))) });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(snapshotOf(model.calls.at(-1)!).sources.map((source) => source.title)).toEqual(['新资料']);
    expect((await service.state(topicId)).failedSourceCount).toBe(1);
    expect((await service.state(topicId)).pendingProposalCount).toBe(1);
  });

  it('distills an attachment only after readable text exists', async () => {
    const topicId = await topic();
    const source = await write('material.create', { topicId, title: '附件', content: '', kind: 'text' });
    await prisma.material.update({ where: { id: source.id }, data: { kind: 'attachment' } });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(0);
    expect((await service.state(topicId)).pendingSourceCount).toBe(1);
    const extraction = await prisma.materialExtraction.findUniqueOrThrow({ where: { materialId_revision: { materialId: source.id, revision: source.revision } } });
    await prisma.materialExtraction.update({ where: { id: extraction.id }, data: { status: 'ready', generation: 1, indexedGeneration: 1, updatedAt: new Date(nowMs).toISOString() } });
    const text = '附件里的已确认决定';
    await prisma.materialChunk.create({ data: { id: randomUUID(), extractionId: extraction.id, generation: 1, ordinal: 0, text, textHash: knowledgeHash(text), locatorJson: '{}', method: 'native', createdAt: new Date(nowMs).toISOString() } });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    expect(snapshotOf(model.calls[0]).sources[0].text).toBe(text);
  });

  it('does not treat task sort order or due date as a body change', async () => {
    const topicId = await topic();
    const task = await write('task.create', { topicId, title: '排序任务', description: '说明', resultSummary: '' });
    model.impl = async () => emptyOutput();
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    const evidenceHash = snapshotOf(model.calls[0]).sources[0].evidenceHash;
    const row = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(evidenceHash).toBe(knowledgeHash(JSON.stringify({ title: row.title, description: row.description, status: row.status, dueDate: row.dueDate, resultSummary: row.resultSummary })));
    await prisma.task.update({ where: { id: task.id }, data: { sortOrder: 9, dueDate: '2026-10-20' } });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    await write('task.update', { title: '标题变了' }, task.id, task.revision);
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(2);
  });

  it('keeps manual brief notes and their revision when the brief is regenerated', async () => {
    const topicId = await topic();
    const initial = await knowledge.brief(ownerActor, topicId);
    await knowledge.saveBrief(ownerActor, { topicId, expectedVersion: initial.revision, manualNotes: '本周只关注文档' });
    const saved = await prisma.workingBrief.findUniqueOrThrow({ where: { id: `topic:${topicId}` } });
    await write('task.create', { topicId, title: '完善文档' });
    model.impl = async () => emptyOutput();
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    const regenerated = await knowledge.brief(ownerActor, topicId);
    expect(regenerated.manualNotes).toBe('本周只关注文档');
    expect(regenerated.revision).toBe(saved.revision);
    expect(regenerated.content).toContain('完善文档');
  });

  it('persists proposals from a saved model output after a crash without calling the model again', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    service = newService({ afterOutputSaved: async () => { throw new AutoMemoryCrash(); } });
    await service.scan();
    nowMs += 60_000;
    await expect(service.tick()).rejects.toBeInstanceOf(AutoMemoryCrash);
    const running = await prisma.autoMemoryJob.findFirstOrThrow();
    expect(running.status).toBe('running');
    expect(running.modelOutput).toContain('candidates');
    expect(model.calls).toHaveLength(1);
    nowMs += 121_000;
    await service.tick();
    expect((await prisma.autoMemoryJob.findFirstOrThrow({ where: { id: running.id } })).errorCode).toBe('INTERRUPTED');
    await service.retry(ownerActor, running.id, randomUUID());
    expect(model.calls).toHaveLength(1);
    expect((await service.state(topicId)).pendingProposalCount).toBe(1);
    expect(await prisma.memory.count()).toBe(0);
  });

  it('saves API usage before rejecting invalid fields and reports a safe field path', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    service = new AutoMemoryService({ now: () => new Date(nowMs), hasModelConfig: async () => true, model: {
      async complete() { return { text: JSON.stringify({ summary: '', candidates: [{ action: 'secret-invalid-action' }] }), responseModel: 'actual', usage: readMemoryUsage({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }) }; },
    } });
    await service.scan(); nowMs += 60_000; await service.tick();
    const job = await prisma.autoMemoryJob.findFirstOrThrow();
    expect(job).toMatchObject({ errorCode: 'INVALID_MODEL_OUTPUT', inputTokens: 11, outputTokens: 7, totalTokens: 18, responseModel: 'actual' });
    expect(job.errorMessage).toContain('candidates.0.action');
    expect(job.errorMessage).not.toContain('secret-invalid-action');
    expect((await listMemoryJobs(ownerActor, { topicId })).summary.totalTokens).toBe(18);
  });

  it('recovers a legacy format failure once and never loops on a new failure', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    model.impl = async () => ({ text: 'invalid' });
    await service.scan(); nowMs += 60_000; await service.tick();
    const job = await prisma.autoMemoryJob.findFirstOrThrow();
    const snapshot = JSON.parse(job.snapshot); snapshot.promptVersion = 1;
    await prisma.autoMemoryJob.update({ where: { id: job.id }, data: { snapshot: JSON.stringify(snapshot), usageStatus: 'legacy' } });
    await prisma.autoMemorySource.updateMany({ data: { formatRecoveryVersion: 0 } });
    await service.scan();
    expect((await service.state(topicId)).pendingSourceCount).toBe(1);
    await service.scan(); nowMs += 60_000; await service.tick();
    expect(model.calls).toHaveLength(2);
    await service.scan(); nowMs += 300_000; await service.tick();
    expect(model.calls).toHaveLength(2);
    expect((await prisma.autoMemorySource.findFirstOrThrow()).formatRecoveryVersion).toBe(2);
  });

  it('defers legacy recovery for disabled scopes and rejects recovery of deleted sources', async () => {
    const topicId = await topic();
    const material = await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    model.impl = async () => ({ text: 'invalid' });
    await service.scan(); nowMs += 60_000; await service.tick();
    const job = await prisma.autoMemoryJob.findFirstOrThrow();
    const snapshot = JSON.parse(job.snapshot); snapshot.promptVersion = 1;
    await prisma.autoMemoryJob.update({ where: { id: job.id }, data: { snapshot: JSON.stringify(snapshot) } });
    await prisma.autoMemorySource.updateMany({ data: { formatRecoveryVersion: 0 } });
    await prisma.autoMemoryScope.update({ where: { id: scopeKey(topicId) }, data: { enabled: false } });
    await service.scan();
    expect((await prisma.autoMemorySource.findFirstOrThrow()).failedHash).not.toBeNull();
    await prisma.autoMemoryScope.update({ where: { id: scopeKey(topicId) }, data: { enabled: true } });
    await prisma.material.update({ where: { id: material.id }, data: { archivedAt: new Date(nowMs).toISOString() } });
    await service.scan(); nowMs += 60_000; await service.tick();
    expect(model.calls).toHaveLength(1);
    expect((await prisma.autoMemorySource.findFirstOrThrow()).available).toBe(false);
  });

  it('counts an interrupted saved model response once when its output is reused', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    service = new AutoMemoryService({ now: () => new Date(nowMs), hasModelConfig: async () => true, afterOutputSaved: async () => { throw new AutoMemoryCrash(); }, model: {
      async complete(messages) { return { text: JSON.stringify(candidateFrom(snapshotOf(messages))), usage: readMemoryUsage({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }) }; },
    } });
    await service.scan(); nowMs += 60_000;
    await expect(service.tick()).rejects.toBeInstanceOf(AutoMemoryCrash);
    const running = await prisma.autoMemoryJob.findFirstOrThrow();
    nowMs += 121_000; await service.tick();
    await service.retry(ownerActor, running.id, randomUUID());
    const data = await listMemoryJobs(ownerActor, { topicId });
    expect(data.total).toBe(2);
    expect(data.summary).toMatchObject({ inputTokens: 11, outputTokens: 7, totalTokens: 18, missingUsageCount: 0 });
    expect(data.items.find((item) => item.reusedFromJobId)).toMatchObject({ reusedFromJobId: running.id, usageStatus: 'reused', totalTokens: null });
  });

  it('does not reuse a truncated but valid JSON response after a crash', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    let calls = 0;
    service = new AutoMemoryService({ now: () => new Date(nowMs), hasModelConfig: async () => true,
      afterOutputSaved: async () => { if (calls === 1) throw new AutoMemoryCrash(); },
      model: { async complete(messages) { calls += 1; return { text: JSON.stringify(candidateFrom(snapshotOf(messages))), finishReason: calls === 1 ? 'length' : 'stop', usage: readMemoryUsage({ prompt_tokens: 10, completion_tokens: 5 }) }; } },
    });
    await service.scan(); nowMs += 60_000;
    await expect(service.tick()).rejects.toBeInstanceOf(AutoMemoryCrash);
    const saved = await prisma.autoMemoryJob.findFirstOrThrow();
    expect(saved.modelFinishReason).toBe('length');
    nowMs += 121_000; await service.tick();
    await service.retry(ownerActor, saved.id, randomUUID());
    expect(calls).toBe(2);
    expect((await listMemoryJobs(ownerActor, { topicId })).summary.totalTokens).toBe(30);
  });

  it('marks legacy non-format failures checked without retrying or rereading all history', async () => {
    const topicId = await topic();
    await write('material.create', { topicId, title: '来源', content: '正文', kind: 'text' });
    model.impl = async () => { throw new Error('upstream failure'); };
    await service.scan(); nowMs += 60_000; await service.tick();
    await prisma.autoMemorySource.updateMany({ data: { formatRecoveryVersion: 0 } });
    const source = await prisma.autoMemorySource.findFirstOrThrow();
    await service.scan(); await service.scan();
    expect(await prisma.autoMemorySource.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ formatRecoveryVersion: 2, failedHash: source.observedHash });
    expect(model.calls).toHaveLength(1);
  });

  it('rejects a connection actor on every new auto-memory route', async () => {
    const app = express();
    app.use(express.json());
    const actor: Actor = { id: 'connection:test', kind: 'connection', connectionId: 'test', topicIds: [], includeInbox: false, autoActions: [], revision: 1 };
    app.use((req, _res, next) => { (req as express.Request & { actor: Actor }).actor = actor; next(); });
    app.use('/api/v1/knowledge', createKnowledgeRouter());
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (error instanceof ZodError) return res.status(400).json({ error: 'invalid', code: 'VALIDATION_ERROR' });
      const failure = error as { status?: number; message?: string; code?: string };
      res.status(failure.status ?? 500).json({ error: failure.message, code: failure.code });
    });
    const requestId = randomUUID();
    for (const call of [
      request(app).get('/api/v1/knowledge/auto-memory').query({ topicId: 'inbox' }),
      request(app).patch('/api/v1/knowledge/auto-memory').send({ topicId: null, enabled: false, expectedRevision: 1 }),
      request(app).post('/api/v1/knowledge/auto-memory/run').send({ topicId: null, requestId }),
      request(app).post('/api/v1/knowledge/auto-memory/jobs/missing/retry').send({ requestId }),
      request(app).get('/api/v1/knowledge/auto-memory/jobs').query({ topicId: 'all' }),
      request(app).get('/api/v1/knowledge/auto-memory/proposals').query({ topicId: 'inbox' }),
    ]) expect((await call).status).toBe(403);
  });

  it('keeps chat chunking aligned with source chunking', () => {
    expect(CHAT_PART_CHARS).toBe(SOURCE_PART_CHARS);
  });

  it('extracts a completed work turn without creating a chat excerpt and cites the original messages', async () => {
    const topicId = await topic();
    const answer = '好的，按 SQLite 处理。'.repeat(40) + '\n完整原文的结尾';
    const turn = await chatTurn(topicId, '项目决定用 SQLite', answer);
    await service.scan();
    expect(await prisma.material.count()).toBe(0);
    expect((await prisma.autoMemoryTurn.findUniqueOrThrow({ where: { id: turn.user.id } })).materialIds).toBe('[]');
    const rows = await prisma.autoMemorySource.findMany({ where: { scopeKey: scopeKey(topicId) } });
    expect(rows.map((row) => [row.sourceType, row.sourceId])).toEqual([['turn', turn.user.id]]);
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    const sent = snapshotOf(model.calls[0]).sources[0];
    expect(sent).toMatchObject({ sourceType: 'turn', sourceId: turn.user.id, revision: 1 });
    expect(sent).not.toHaveProperty('messageRefs');
    expect(sent.text).toBe(chatTurnText(turn.user.content, [answer]));
    expect(sent.text).not.toContain('工具原文');
    const proposal = (await service.proposals(topicId)).items[0];
    const command = (proposal.commands as Array<{ input: { evidence: unknown[] } }>)[0];
    expect(command.input.evidence).toEqual([messageRef(turn.user), messageRef(turn.assistant)]);
    const summaries = (proposal.preview as StoredPreview)[0].detail.evidenceSummaries;
    expect(summaries.find((item) => item.id === turn.user.id)).toMatchObject({ type: 'message', revision: 1, title: '会话消息 · 用户', topicId, conversationId: turn.conversationId, messageIds: [turn.user.id], excerpt: '项目决定用 SQLite' });
    const href = chatEvidenceUrl({ ...messageRef(turn.assistant), topicId })!;
    const full = await ownerRequest(ownerApp).get(href);
    expect(full.status).toBe(200);
    expect(full.headers['content-type']).toContain('text/plain');
    expect(full.text).toBe(answer);
    expect(JSON.stringify(summaries)).not.toContain('完整原文的结尾');
    await approveExistingProposal(proposal);
    const memory = await prisma.memory.findFirstOrThrow({ where: { topicId } });
    expect((await knowledge.memory(ownerActor, memory.id)).health).toBe('current');
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    expect(await prisma.material.count()).toBe(0);
    await prisma.message.update({ where: { id: turn.assistant.id }, data: { content: '后来改过的回答' } });
    expect((await knowledge.memory(ownerActor, memory.id)).health).toBe('needs_review');
    await prisma.message.update({ where: { id: turn.assistant.id }, data: { content: turn.assistant.content } });
    expect((await knowledge.memory(ownerActor, memory.id)).health).toBe('current');
    await prisma.message.delete({ where: { id: turn.user.id } });
    expect((await knowledge.memory(ownerActor, memory.id)).health).toBe('source_unavailable');
  });

  it('keeps one proposal when the same turn is extracted again', async () => {
    const topicId = await topic();
    await chatTurn(topicId, '每周一同步进度', '记下了');
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    expect(await prisma.proposal.count()).toBe(1);
    await prisma.autoMemorySource.updateMany({ where: { scopeKey: scopeKey(topicId) }, data: { processedHash: null } });
    nowMs += 60_000;
    await service.run(ownerActor, topicId, randomUUID());
    expect(model.calls).toHaveLength(2);
    expect(await prisma.proposal.count()).toBe(1);
    expect((await service.proposals(topicId)).total).toBe(1);
    expect(await prisma.material.count()).toBe(0);
  });

  it('skips failed, unfinished, cancelled and study turns', async () => {
    const topicId = await topic();
    const normal = await chatTurn(topicId, '正常的一轮', '正常回答');
    const failed = await chatTurn(topicId, '失败的一轮', '半截回答', { finish: 'fail' });
    const open = await chatTurn(topicId, '还没结束', '还在写', { finish: 'none', runState: 'running' });
    const cancelled = await chatTurn(topicId, '取消的一轮', '被取消', { runState: 'cancelled' });
    const study = await chatTurn(topicId, '学习身份的话', '学习回答', { identityId: 'study' });
    const unknown = await chatTurn(topicId, '未知身份的话', '未知回答', { identityId: 'no-such-identity' });
    await service.scan();
    const rows = await prisma.autoMemorySource.findMany({ where: { scopeKey: scopeKey(topicId) } });
    expect(rows.map((row) => row.sourceId)).toEqual([normal.user.id]);
    for (const turn of [failed, open, cancelled, study, unknown]) expect(await readTurnSource(prisma, turn.user.id)).toBeNull();
    for (const turn of [study, unknown]) {
      await expect(knowledgeSource(prisma, ownerActor, { type: 'message', id: turn.user.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    const tool = await prisma.message.findFirstOrThrow({ where: { conversationId: normal.conversationId, role: 'tool' } });
    await expect(knowledgeSource(prisma, ownerActor, { type: 'message', id: tool.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await service.tick();
    expect((await prisma.autoMemoryTurn.findUniqueOrThrow({ where: { id: open.user.id } })).status).toBe('collecting');
    await prisma.agentRun.updateMany({ where: { sourceUserMessageId: open.user.id }, data: { state: 'failed' } });
    await service.prepareStartup();
    expect((await prisma.autoMemoryTurn.findUniqueOrThrow({ where: { id: open.user.id } })).status).toBe('failed');
    expect(await prisma.material.count()).toBe(0);
  });

  it('keeps each turn and its message evidence in its own list', async () => {
    const left = await topic('左清单');
    const right = await topic('右清单');
    const leftTurn = await chatTurn(left, '左清单的决定', '记下左清单');
    const rightTurn = await chatTurn(right, '右清单的问题', '记下右清单');
    await service.scan();
    expect((await prisma.autoMemorySource.findMany({ where: { scopeKey: scopeKey(left) } })).map((row) => row.sourceId)).toEqual([leftTurn.user.id]);
    expect((await prisma.autoMemorySource.findMany({ where: { scopeKey: scopeKey(right) } })).map((row) => row.sourceId)).toEqual([rightTurn.user.id]);
    const rightOnly: Actor = { id: 'connection:right', kind: 'connection', connectionId: 'right', topicIds: [right], includeInbox: false, autoActions: [], revision: 1 };
    await expect(knowledgeSource(prisma, rightOnly, { type: 'message', id: leftTurn.user.id })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(commands.submit(ownerActor, { requestId: randomUUID(), commands: [{ kind: 'memory.create', input: { topicId: right, title: '跨清单', content: '不行', evidence: [messageRef(leftTurn.user)] } }] })).rejects.toMatchObject({ code: 'SOURCE_SCOPE_MISMATCH' });
    expect(() => assertSingleMemoryScope([{ kind: 'memory.create', input: { topicId: right, title: '跨清单', content: '不行', evidence: [messageRef(leftTurn.user)] } }], left)).toThrow(DomainError);
    expect(await prisma.memory.count()).toBe(0);
  });

  it('pins a late proposal to its initiating turn after a new turn in another list', async () => {
    const left = await topic();
    const right = await topic('下一轮清单');
    const first = await chatTurn(left, '第一轮的完整依据', '好');
    nowMs += 1000;
    const next = await chatTurn(right, '另一份清单的原文', '另一答复', { conversationId: first.conversationId });
    const context = { conversationId: first.conversationId, sourceUserMessageId: first.user.id };
    const args = { title: '第一轮事实', content: '来自第一轮' };
    const [command] = await commandsFor('add', args, left, context);
    expect(command.input.evidence).toEqual([messageRef(first.user)]);
    await expect(commandsFor('add', { ...args, messageIds: [next.user.id] }, left, context)).rejects.toMatchObject({ code: 'SOURCE_SCOPE_MISMATCH' });
    await expect(commandsFor('add', args, null, context)).rejects.toMatchObject({ code: 'SOURCE_SCOPE_MISMATCH' });
    const study = await chatTurn(left, '学习专属原文', '学习答复', { identityId: 'study' });
    await expect(commandsFor('add', args, left, { conversationId: study.conversationId, sourceUserMessageId: study.user.id })).rejects.toMatchObject({ code: 'INVALID_MESSAGES' });
    expect(await prisma.material.count()).toBe(0);
  });

  it('keeps a waiting turn on restart and processes it once after completion', async () => {
    const topicId = await topic();
    const pending = await chatTurn(topicId, '等待审批', '稍后继续', { finish: 'none', runState: 'waiting_approval' });
    await newService().prepareStartup();
    await service.tick();
    expect(await prisma.autoMemorySource.count()).toBe(0);
    await completeAutoMemoryTurn(pending.user.id, new Date(nowMs).toISOString());
    await service.scan();
    expect(await prisma.autoMemorySource.count()).toBe(0);
    await prisma.agentRun.update({ where: { sourceUserMessageId: pending.user.id }, data: { state: 'completed' } });
    for (let attempt = 0; attempt < 3; attempt++) {
      const fresh = newService();
      await fresh.prepareStartup();
      await fresh.scan();
      nowMs += 60_000;
      await fresh.tick();
    }
    expect(model.calls).toHaveLength(1);
    expect(await prisma.proposal.count()).toBe(1);
    expect(await prisma.material.count()).toBe(0);
  });

  it('recovers a committed run when the process stopped before marking the turn complete', async () => {
    const topicId = await topic();
    const turn = await chatTurn(topicId, '已提交的轮次', '已完成的回复', { finish: 'none', runState: 'completed' });
    for (let attempt = 0; attempt < 2; attempt++) {
      const restarted = newService();
      await restarted.prepareStartup();
      await restarted.scan();
      nowMs += 60_000;
      await restarted.tick();
    }
    expect(model.calls).toHaveLength(1);
    expect(snapshotOf(model.calls[0]).sources.map(row => row.sourceId)).toEqual([turn.user.id]);
    expect(await prisma.material.count()).toBe(0);
  });

  it('keeps the pending legacy source and accepts its late approval across restarts', async () => {
    const topicId = await topic();
    const old = await chatTurn(topicId, '旧轮次待提炼', '旧答复');
    const id = await legacyExcerpt(old, topicId);
    const pending = await commands.submit(internalActor, { requestId: randomUUID(), commands: [
      { kind: 'material.create', clientRef: 'old-thread', input: { kind: 'thread', title: '旧提议内的摘录', topicId, content: '旧提议的完整依据', metadata: { completeness: 'excerpt' } } },
      { kind: 'memory.create', input: { topicId, title: '旧提议记忆', content: '旧结论', evidence: [{ type: 'material', id: { $ref: 'old-thread' }, revision: 1 }] } },
    ] });
    await service.scan();
    const [initial] = await prisma.autoMemorySource.findMany();
    expect(initial).toMatchObject({ sourceId: id, processedHash: null });
    const dry = await applyLegacyExcerptMigration();
    expect(dry).toMatchObject({ hide: 1, hidden: 0 });
    expect(await applyLegacyExcerptMigration()).toEqual(dry);
    await newService().prepareStartup();
    nowMs += 60_000;
    await newService().tick();
    expect(snapshotOf(model.calls[0]).sources.map(row => row.sourceId)).toEqual([id]);
    const fresh = await chatTurn(topicId, '新轮次', '新答复');
    await service.scan();
    nowMs += 60_000;
    await newService().tick();
    expect(snapshotOf(model.calls[1]).sources.map(row => row.sourceId)).toEqual([fresh.user.id]);
    // Early direct-scan builds could create a cursor on a legacy 'completed' row before its late archive.
    await legacyExcerpt(fresh, topicId);
    for (let restart = 0; restart < 2; restart++) {
      const restarted = newService();
      await restarted.prepareStartup();
      nowMs += 60_000;
      await restarted.tick();
    }
    expect(model.calls).toHaveLength(2);
    expect((await prisma.autoMemorySource.findMany({ where: { available: true } })).map(row => row.sourceId).sort()).toEqual([id, fresh.user.id].sort());
    await approveExistingProposal({ id: pending.proposalId as string, revision: pending.proposalRevision as number });
    const memory = await prisma.memory.findFirstOrThrow({ where: { title: '旧提议记忆' } });
    const [evidence] = JSON.parse(memory.evidence);
    expect((await knowledge.material(ownerActor, evidence.id)).versions[0].content).toBe('旧提议的完整依据');
  });

  it('rejects missing fingerprints, wrong scopes, external readers and ambiguous message owners', async () => {
    const topicId = await topic();
    const first = await chatTurn(topicId, '只引用这条', '同一回答');
    const second = await chatTurn(null, '另一轮', '另一条回答', { conversationId: first.conversationId });
    const ref = messageRef(first.user);
    await expect(readChatCitation(prisma, ownerActor, ref, null)).rejects.toMatchObject({ code: 'SOURCE_SCOPE_MISMATCH' });
    await expect(readChatCitation(prisma, internalActor, ref, topicId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(write('memory.create', { topicId, title: '空指纹', content: '等待核对', evidence: [{ type: 'message', id: ref.id, revision: 1 }] })).rejects.toBeTruthy();
    await prisma.autoMemoryTurn.update({ where: { id: second.user.id }, data: { assistantMessageIds: JSON.stringify([first.assistant.id]) } });
    expect(await readTurnSource(prisma, first.user.id)).toBeNull();
    expect(await readTurnSource(prisma, second.user.id)).toBeNull();
    await expect(readChatCitation(prisma, ownerActor, messageRef(first.assistant), topicId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('hides verified legacy excerpts reversibly and keeps old evidence, pending proposals and cursors', async () => {
    const topicId = await topic();
    const exact = await chatTurn(topicId, '旧摘录里的决定', '旧回答');
    const exactId = await legacyExcerpt(exact, topicId);
    const edited = await chatTurn(topicId, '另一段旧对话', '后来会被改');
    const editedId = await legacyExcerpt(edited, topicId);
    const oldMemory = await write('memory.create', { topicId, title: '旧记忆', content: '旧摘录支持的事实', evidence: [{ type: 'material', id: exactId, revision: 1 }] });
    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    // Legacy turns stay material sources; their turns are not offered a second time.
    expect((await prisma.autoMemorySource.findMany({ where: { scopeKey: scopeKey(topicId) } })).every((row) => row.sourceType === 'material')).toBe(true);
    const pending = (await service.proposals(topicId)).items[0];
    const cursorsOf = async () => (await prisma.autoMemorySource.findMany({ orderBy: { id: 'asc' } })).map((row) => [row.id, row.revision, row.observedHash, row.processedHash, row.available]);
    const cursors = await cursorsOf();
    await prisma.message.update({ where: { id: edited.assistant.id }, data: { content: '改过的原消息' } });

    const dry = await applyLegacyExcerptMigration();
    expect(dry).toMatchObject({ dryRun: true, hide: 1, keep: 1, alreadyHidden: 0, hidden: 0 });
    expect(dry.decisions.find((item) => item.materialId === editedId)).toMatchObject({ action: 'keep', reason: '正文与原消息不一致' });
    expect(dry.decisions.find((item) => item.materialId === exactId)).toMatchObject({ action: 'hide', conversationId: exact.conversationId, messageIds: [exact.user.id, exact.assistant.id] });
    expect(await prisma.material.count({ where: { managed: true } })).toBe(0);

    const applied = await applyLegacyExcerptMigration({ dryRun: false });
    expect(applied).toMatchObject({ dryRun: false, hidden: 1, hiddenIds: [exactId], skipped: [] });
    expect(await applyLegacyExcerptMigration({ dryRun: false })).toMatchObject({ hide: 0, keep: 1, alreadyHidden: 1, hidden: 0 });
    expect((await prisma.material.findUniqueOrThrow({ where: { id: exactId } })).managed).toBe(true);
    expect((await prisma.material.findUniqueOrThrow({ where: { id: editedId } })).managed).toBe(false);

    expect((await knowledge.materials(ownerActor, topicId)).items.map((row) => row.id)).toEqual([editedId]);
    expect((await knowledge.materials(ownerActor, topicId, { includeArchived: true })).items.map((row) => row.id).sort()).toEqual([exactId, editedId].sort());
    expect((await new LibraryService().materials(ownerActor, {})).items.map((row) => row.id)).not.toContain(exactId);
    expect((await knowledge.material(ownerActor, exactId)).versions[0].content).toContain('旧摘录里的决定');
    expect((await knowledge.memory(ownerActor, oldMemory.id)).health).toBe('current');

    const legacyRef = { type: 'material' as const, id: exactId, revision: 1 };
    const oldBody = await ownerRequest(ownerApp).get(chatEvidenceUrl(legacyRef)!);
    expect(oldBody.status).toBe(200);
    expect(oldBody.text).toBe(chatTurnText(exact.user.content, [exact.assistant.content]));
    expect(await readChatCitation(prisma, ownerActor, legacyRef, topicId)).toBe(chatTurnText(exact.user.content, [exact.assistant.content]));
    expect(await readChatCitation(prisma, ownerActor, { ...legacyRef, id: editedId }, topicId)).toBe(chatTurnText(edited.user.content, [edited.assistant.content]));

    const preview = await commands.preview(ownerActor, { commands: [{ kind: 'memory.create', input: { topicId, title: '复核旧依据', content: '旧摘录', evidence: [{ type: 'material', id: exactId, revision: 1 }, { type: 'material', id: editedId, revision: 1 }] } }] });
    const summaries = (preview.preview as StoredPreview)[0].detail.evidenceSummaries;
    expect(summaries.find((item) => item.id === exactId)).toMatchObject({ type: 'material', conversationId: exact.conversationId, messageIds: [exact.user.id, exact.assistant.id] });
    expect(summaries.find((item) => item.id === editedId)).not.toHaveProperty('conversationId');

    await service.scan();
    nowMs += 60_000;
    await service.tick();
    expect(model.calls).toHaveLength(1);
    expect(await cursorsOf()).toEqual(cursors);
    const memoriesBefore = await prisma.memory.count();
    await approveExistingProposal(pending);
    expect(await prisma.memory.count()).toBe(memoriesBefore + 1);

    expect(await revertLegacyExcerptMigration(applied.hiddenIds)).toEqual({ restored: 1 });
    expect(await revertLegacyExcerptMigration(applied.hiddenIds)).toEqual({ restored: 0 });
    expect((await knowledge.materials(ownerActor, topicId)).items.map((row) => row.id).sort()).toEqual([exactId, editedId].sort());
  });

  it('applies the auto-memory migration once and leaves existing business rows unchanged', async () => {
    const rehearsal = await rehearseAutoMemoryMigration();
    expect(rehearsal.afterFirst).toBe(rehearsal.before);
    expect(rehearsal.afterSecond).toBe(rehearsal.before);
    expect(rehearsal.migrationRows).toBe(1);
    expect(rehearsal.jobCount).toBe(0);
    expect(rehearsal.tables).toEqual(['AutoMemoryJob', 'AutoMemoryScope', 'AutoMemorySource', 'AutoMemoryTurn', 'MemorySuggestionKey']);
  }, 60_000);
});
