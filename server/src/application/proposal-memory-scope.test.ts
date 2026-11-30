import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../app.js';
import { prisma } from '../infrastructure/prisma.js';
import { ownerSession } from '../test-auth.js';
import { CommandService, isMemoryOnlyProposal } from './commands.js';
import { actorFromConnection, ownerActor } from './security.js';
import { TaskService, TopicService } from './workspace.js';

// The regular 待确认 entry lists only memory-only proposals. Every other kind keeps its
// original review path through the unscoped API and the single-proposal endpoint.
const service = new CommandService();
const taskIds: string[] = [], topicIds: string[] = [], connectionIds: string[] = [], proposalIds: string[] = [];
const materialIds: string[] = [], memoryIds: string[] = [];

async function owner(method: 'get' | 'post', path: string, body?: Record<string, unknown>) {
  const session = await ownerSession(app);
  const query = request(app)[method](path).set('Cookie', session.cookie).set('X-CSRF-Token', session.csrf);
  return body === undefined ? query : query.send(body);
}
const submit = (commands: unknown[]) => ({ requestId: randomUUID(), commands });
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

/** A stored proposal row for kinds a connection cannot submit directly (skills). Listing does not re-run validation. */
async function rawProposal(commands: unknown[], createdAt = new Date().toISOString()) {
  const row = await prisma.proposal.create({ data: { actorId: ownerActor.id, commands: JSON.stringify(commands), preconditions: JSON.stringify({ actor: ownerActor, inspections: [] }), preview: '[]', createdAt, updatedAt: createdAt } });
  proposalIds.push(row.id);
  return row.id;
}

describe('memory-scoped proposal list and count', () => {
  let topicId = '';
  let materialId = '';
  let token = '';
  let link: ReturnType<typeof actorFromConnection>;
  const made = { memory: '', task: '', skill: '', mixed: '' };

  beforeAll(async () => {
    const list = await new TopicService().create({ name: '记忆范围测试清单' });
    topicId = list.id; topicIds.push(list.id);
    const item = await new TaskService().create({ title: '记忆范围测试任务', topicId });
    taskIds.push(item.id);
    const source = await service.submit(ownerActor, submit([{ kind: 'material.create', input: { topicId, title: '依据材料', content: '团队采用本地存储' } }]));
    materialId = source.results[0].id; materialIds.push(materialId);
    const created = await owner('post', '/api/v1/connections', { name: '记忆范围测试连接', host: 'codex', topicIds: [topicId], autoActions: [], includeInbox: false });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    connectionIds.push(created.body.data.id); token = created.body.data.token;
    link = actorFromConnection(await prisma.connection.findUniqueOrThrow({ where: { id: created.body.data.id } }));

    const memory = await service.submit(link, submit([{ kind: 'memory.create', input: { topicId, title: '纯记忆提议', content: '采用本地存储', evidence: [{ type: 'material', id: materialId, revision: 1 }] } }]));
    const task = await service.submit(link, submit([{ kind: 'task.update', targetId: item.id, expectedRevision: item.revision, input: { title: '任务提议' } }]));
    const mixed = await service.submit(link, submit([
      { kind: 'material.create', clientRef: 'note', input: { topicId, title: '混合方案材料', content: '决定使用 SQLite' } },
      { kind: 'memory.create', input: { topicId, title: '混合方案记忆', content: '使用 SQLite', evidence: [{ type: 'material', id: { $ref: 'note' }, revision: 1 }] } },
    ]));
    for (const row of [memory, task, mixed]) expect(row.status).toBe('pending_approval');
    made.memory = memory.proposalId; made.task = task.proposalId; made.mixed = mixed.proposalId;
    made.skill = await rawProposal([{ kind: 'skill.create', input: { name: 'scope-test-skill', description: '技能提议', instructions: '只用于列表测试' } }]);
    proposalIds.push(made.memory, made.task, made.mixed);
  });

  afterAll(async () => {
    await prisma.proposal.deleteMany({ where: { id: { in: proposalIds } } });
    await prisma.memoryVersion.deleteMany({ where: { memoryId: { in: memoryIds } } });
    await prisma.memory.deleteMany({ where: { id: { in: memoryIds } } });
    if (materialIds.length) {
      await prisma.librarySearchPosting.deleteMany({ where: { document: { materialId: { in: materialIds } } } });
      await prisma.librarySearchDocument.deleteMany({ where: { materialId: { in: materialIds } } });
      await prisma.materialChunk.deleteMany({ where: { extraction: { materialId: { in: materialIds } } } });
      await prisma.materialExtraction.deleteMany({ where: { materialId: { in: materialIds } } });
      await prisma.materialTag.deleteMany({ where: { materialId: { in: materialIds } } });
      await prisma.materialTaskLink.deleteMany({ where: { materialId: { in: materialIds } } });
    }
    await prisma.materialVersion.deleteMany({ where: { materialId: { in: materialIds } } });
    await prisma.material.deleteMany({ where: { id: { in: materialIds } } });
    await prisma.taskTopicAssignment.deleteMany({ where: { taskId: { in: taskIds } } });
    await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
    await prisma.topic.deleteMany({ where: { id: { in: topicIds } } });
    await prisma.connection.deleteMany({ where: { id: { in: connectionIds } } });
  });

  it('classifies only non-empty all-memory command lists as memory-only', () => {
    expect(isMemoryOnlyProposal(JSON.stringify([{ kind: 'memory.create' }, { kind: 'memory.update' }, { kind: 'memory.retire' }, { kind: 'memory.crystallize' }]))).toBe(true);
    expect(isMemoryOnlyProposal(JSON.stringify([{ kind: 'memory.create' }, { kind: 'task.update' }]))).toBe(false);
    expect(isMemoryOnlyProposal(JSON.stringify([{ kind: 'material.create' }, { kind: 'memory.create' }]))).toBe(false);
    expect(isMemoryOnlyProposal('[]')).toBe(false);
    expect(isMemoryOnlyProposal('not json')).toBe(false);
    expect(isMemoryOnlyProposal(JSON.stringify([{ kind: 'memory.create' }, null]))).toBe(false);
    // The chat excerpt the assistant attaches as evidence for its own memory counts as part of the memory change.
    const excerpt = { kind: 'material.create', entityId: 'm-thread', input: { kind: 'thread', title: '聊天摘录' } };
    const cites = { kind: 'memory.create', input: { title: '记忆', evidence: [{ type: 'material', id: 'm-thread', revision: 1 }] } };
    expect(isMemoryOnlyProposal(JSON.stringify([excerpt, cites]))).toBe(true);
    expect(isMemoryOnlyProposal(JSON.stringify([excerpt]))).toBe(false);
    expect(isMemoryOnlyProposal(JSON.stringify([excerpt, { kind: 'memory.create', input: { evidence: [] } }]))).toBe(false);
    expect(isMemoryOnlyProposal(JSON.stringify([{ ...excerpt, input: { kind: 'note' } }, cites]))).toBe(false);
    expect(isMemoryOnlyProposal(JSON.stringify([excerpt, cites, { kind: 'task.create', input: {} }]))).toBe(false);
  });

  it('lists only the pure memory proposal in the memory scope, and every kind without it', async () => {
    const scoped = await owner('get', '/api/v1/proposals?status=pending&scope=memory');
    expect(scoped.status, JSON.stringify(scoped.body)).toBe(200);
    const scopedIds = ids(scoped.body.data);
    expect(scopedIds).toContain(made.memory);
    for (const id of [made.task, made.skill, made.mixed]) expect(scopedIds).not.toContain(id);
    for (const row of scoped.body.data as Array<{ commands: Array<{ kind: string }> }>) expect(row.commands.every((command) => command.kind.startsWith('memory.'))).toBe(true);

    const all = ids((await owner('get', '/api/v1/proposals?status=pending')).body.data);
    for (const id of Object.values(made)) expect(all).toContain(id);
    expect(ids((await owner('get', '/api/v1/proposals?status=pending&scope=all')).body.data)).toEqual(all);
    expect((await owner('get', '/api/v1/proposals?scope=tasks')).status).toBe(400);
  });

  it('counts memory-only and other pending proposals so they add up to the unscoped count', async () => {
    const plain = await owner('get', '/api/v1/proposals/count');
    expect(plain.body).toEqual({ data: { pending: expect.any(Number) }, error: null });
    const scoped = await owner('get', '/api/v1/proposals/count?scope=memory');
    expect(scoped.body).toEqual({ data: { pending: expect.any(Number), otherPending: expect.any(Number) }, error: null });
    expect(scoped.body.data.pending + scoped.body.data.otherPending).toBe(plain.body.data.pending);
    expect(scoped.body.data.pending).toBeGreaterThanOrEqual(1);
    expect(scoped.body.data.otherPending).toBeGreaterThanOrEqual(3);

    // A connection still only sees its own proposals; the raw skill row belongs to the owner.
    const mine = await request(app).get('/api/v1/proposals/count?scope=memory').set('Authorization', `Bearer ${token}`);
    expect(mine.body.data).toEqual({ pending: 1, otherPending: 2 });
    const mineList = await request(app).get('/api/v1/proposals?status=pending&scope=memory').set('Authorization', `Bearer ${token}`);
    expect(ids(mineList.body.data)).toEqual([made.memory]);
  });

  it('applies the memory filter before the 100-row limit, so older memory proposals are not dropped', async () => {
    const future = Date.now() + 365 * 24 * 3600_000;
    const crowd = await Promise.all(Array.from({ length: 101 }, (_, index) => rawProposal([{ kind: 'task.create', input: { title: `挤占 ${index}` } }], new Date(future + index * 1000).toISOString())));
    try {
      const unscoped = ids((await owner('get', '/api/v1/proposals?status=pending')).body.data);
      expect(unscoped).toHaveLength(100);
      expect(unscoped).not.toContain(made.memory);
      const scoped = ids((await owner('get', '/api/v1/proposals?status=pending&scope=memory')).body.data);
      expect(scoped).toContain(made.memory);
      for (const id of crowd) expect(scoped).not.toContain(id);
    } finally {
      await prisma.proposal.deleteMany({ where: { id: { in: crowd } } });
    }
  });

  it('pages past 100 rows with a stable cursor, filters memory and source before each page, and keeps the old array response', async () => {
    const future = Date.now() + 2 * 365 * 24 * 3600_000;
    // 130 rows in one future window: tasks, memory-only, mixed; several share a timestamp so the id breaks ties.
    const crowd: string[] = [];
    const memoryRows: string[] = [];
    for (let index = 0; index < 130; index += 1) {
      const at = new Date(future + Math.floor(index / 3) * 1000).toISOString();
      const kind = index % 5;
      const commands = kind === 0 ? [{ kind: 'memory.create', input: { title: `页记忆 ${index}` } }]
        : kind === 1 ? [{ kind: 'material.create', input: { title: `混合 ${index}` } }, { kind: 'memory.create', input: { title: `混合记忆 ${index}` } }]
          : [{ kind: 'task.create', input: { title: `页任务 ${index}` } }];
      const id = await rawProposal(commands, at);
      crowd.push(id);
      if (kind === 0) memoryRows.push(id);
    }
    // A connection-sourced row older than the whole crowd: it sits past the first 100 unfiltered rows.
    const fromLink = await service.submit(link, submit([{ kind: 'memory.create', input: { topicId, title: '来源分页记忆', content: '后面一页', evidence: [{ type: 'material', id: materialId, revision: 1 }] } }]));
    proposalIds.push(fromLink.proposalId);
    await prisma.proposal.update({ where: { id: fromLink.proposalId }, data: { createdAt: new Date(future - 1000).toISOString() } });
    const readAll = async (path: string) => {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 50; guard += 1) {
        const response = await owner('get', `${path}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        const page = response.body.data as { items: Array<{ id: string; commands: Array<{ kind: string }> }>; nextCursor: string | null };
        expect(page.items.length).toBeLessThanOrEqual(40);
        seen.push(...ids(page.items));
        cursor = page.nextCursor;
        if (!cursor) return { seen, pages: guard + 1 };
      }
      throw new Error('cursor did not end');
    };
    try {
      const all = await readAll('/api/v1/proposals?status=pending&limit=40');
      expect(new Set(all.seen).size).toBe(all.seen.length);
      const window = all.seen.filter((id) => crowd.includes(id));
      expect(window).toHaveLength(130);
      // Newest first, ties broken by id, no gaps: the 101st crowd row is reachable.
      const ordered = await prisma.proposal.findMany({ where: { id: { in: crowd } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
      expect(window).toEqual(ids(ordered));
      expect(window[100]).toBe(ordered[100].id);
      expect(all.seen).toContain(fromLink.proposalId);

      const memory = await readAll('/api/v1/proposals?status=pending&scope=memory&limit=40');
      expect(new Set(memory.seen).size).toBe(memory.seen.length);
      for (const id of memoryRows) expect(memory.seen).toContain(id);
      for (const id of crowd.filter((row) => !memoryRows.includes(row))) expect(memory.seen).not.toContain(id);
      expect(memory.seen).toContain(fromLink.proposalId);

      // Source filter runs on the server, so the older connection row comes back on the first page.
      const bySource = await owner('get', `/api/v1/proposals?status=pending&source=${encodeURIComponent(`connection:${link.connectionId}`)}&limit=5`);
      expect(bySource.status, JSON.stringify(bySource.body)).toBe(200);
      expect(ids(bySource.body.data.items)).toContain(fromLink.proposalId);
      for (const row of bySource.body.data.items as Array<{ actorId: string }>) expect(row.actorId.startsWith('connection:')).toBe(true);
      const owned = await readAll('/api/v1/proposals?status=pending&source=owner&limit=40');
      expect(owned.seen).not.toContain(fromLink.proposalId);
      for (const id of crowd) expect(owned.seen).toContain(id);

      // Approving a row between pages does not shift the next page.
      const first = (await owner('get', '/api/v1/proposals?status=pending&limit=40')).body.data as { items: Array<{ id: string; revision: number }>; nextCursor: string };
      const target = first.items[0];
      const rejected = await owner('post', `/api/v1/proposals/${target.id}/reject`, { expectedRevision: target.revision, reason: '' });
      expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
      const second = (await owner('get', `/api/v1/proposals?status=pending&limit=40&cursor=${encodeURIComponent(first.nextCursor)}`)).body.data as { items: Array<{ id: string }> };
      const fresh = await readAll('/api/v1/proposals?status=pending&limit=40');
      expect(fresh.seen).not.toContain(target.id);
      expect(ids(second.items)).toEqual(fresh.seen.slice(39, 79));
      const stale = await owner('post', `/api/v1/proposals/${target.id}/reject`, { expectedRevision: target.revision, reason: '' });
      expect(stale.status).toBe(409);

      // Old callers without paging parameters still get the plain array of 100.
      const legacy = await owner('get', '/api/v1/proposals?status=pending');
      expect(Array.isArray(legacy.body.data)).toBe(true);
      expect(legacy.body.data).toHaveLength(100);
      // A cursor from another filter, a broken cursor and a bad limit are rejected.
      expect((await owner('get', `/api/v1/proposals?status=pending&scope=memory&cursor=${encodeURIComponent(first.nextCursor)}`)).body.code).toBe('INVALID_CURSOR');
      expect((await owner('get', '/api/v1/proposals?status=pending&cursor=not-a-cursor')).body.code).toBe('INVALID_CURSOR');
      expect((await owner('get', '/api/v1/proposals?status=pending&limit=500')).status).toBe(400);
      expect((await owner('get', '/api/v1/proposals?status=pending&source=bogus')).status).toBe(400);
    } finally {
      await prisma.proposal.deleteMany({ where: { id: { in: crowd } } });
    }
  });

  it('keeps task and mixed proposals reviewable by id and approves the mixed one as one unit', async () => {
    const taskRow = await owner('get', `/api/v1/proposals/${made.task}`);
    expect(taskRow.status).toBe(200);
    const taskApplied = await owner('post', `/api/v1/proposals/${made.task}/approve`, { expectedRevision: taskRow.body.data.revision, requestId: randomUUID() });
    expect(taskApplied.status, JSON.stringify(taskApplied.body)).toBe(200);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: taskIds[0] } })).title).toBe('任务提议');

    const mixedRow = await owner('get', `/api/v1/proposals/${made.mixed}`);
    expect(mixedRow.body.data.commands.map((command: { kind: string }) => command.kind)).toEqual(['material.create', 'memory.create']);
    const applied = await owner('post', `/api/v1/proposals/${made.mixed}/approve`, { expectedRevision: mixedRow.body.data.revision, requestId: randomUUID() });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const [material, memory] = applied.body.data.results as Array<{ id: string }>;
    materialIds.push(material.id); memoryIds.push(memory.id);
    expect(await prisma.material.findUnique({ where: { id: material.id } })).not.toBeNull();
    expect(await prisma.memory.findUnique({ where: { id: memory.id } })).not.toBeNull();
    expect((await prisma.proposal.findUniqueOrThrow({ where: { id: made.mixed } })).status).toBe('executed');

    // Approved proposals stay out of the memory history unless they are memory-only.
    const history = ids((await owner('get', '/api/v1/proposals?status=applied&scope=memory')).body.data);
    expect(history).not.toContain(made.mixed);
    expect(history).not.toContain(made.task);
  });

  it('approves the pure memory proposal from the scoped list unchanged', async () => {
    const row = (await owner('get', '/api/v1/proposals?status=pending&scope=memory')).body.data.find((item: { id: string }) => item.id === made.memory);
    const applied = await owner('post', `/api/v1/proposals/${made.memory}/approve`, { expectedRevision: row.revision, requestId: randomUUID() });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    memoryIds.push(applied.body.data.results[0].id);
    expect(ids((await owner('get', '/api/v1/proposals?status=applied&scope=memory')).body.data)).toContain(made.memory);
  });
});
