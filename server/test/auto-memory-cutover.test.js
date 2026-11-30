import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { assertTurnReplay, conversationId, seedLegacyTurns, seedNewTurns, turns, writeLatePart } from './fixtures/turn-replay.synthetic.js';

// Use the backlog bench's unchanged timeline and assertions with the product scanner.
let scratch, prisma, legacyDb;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'dovun-synthetic-cutover-'));
  vi.stubEnv('DOVUN_DATA_DIR', scratch);
  vi.stubEnv('KNOWLEDGE_STORAGE_ROOT', join(scratch, 'blobs'));
  vi.stubEnv('DATABASE_URL', 'file:' + join(scratch, 'replay.db'));
  const { migrateDatabase } = await import('../src/db-migrate.js');
  await migrateDatabase(process.env.DATABASE_URL);
  ({ prisma } = await import('../src/infrastructure/prisma.js'));
  const { PrismaClient } = await import('@prisma/client');
  legacyDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
}, 60_000);
afterAll(async () => {
  await legacyDb?.$disconnect();
  await prisma?.$disconnect();
  vi.unstubAllEnvs();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

it('allows overlapping runtime registrations but requires all writers to leave before taking the offline guard', async () => {
  const { registerDataWriter, exclusiveDataGuard } = await import('../src/shared/data-guard.js');
  const root = join(scratch, 'writer-leases');
  const releaseWriter = await registerDataWriter(root);
  try {
    // Run the normal registration in a second PID against the very same guard root.
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "import { registerDataWriter } from './src/shared/data-guard.ts'; (await registerDataWriter(process.argv[1]))();", root],
    { cwd: new URL('../', import.meta.url), stdio: 'pipe', timeout: 10_000 });
    await expect(exclusiveDataGuard([root])).rejects.toThrow('Writer lease');
  } finally { releaseWriter(); }
  const releaseGuard = await exclusiveDataGuard([root]);
  try { await expect(registerDataWriter(root)).rejects.toThrow('migration is in progress'); }
  finally { await releaseGuard(); }
});

it('replays an already-selected legacy writer and a new direct scan on the same migrated database', async () => {
  const { CommandService, executeInTransaction } = await import('../src/application/commands.js');
  const { AutoMemoryService } = await import('../src/application/auto-memory.js');
  const { KnowledgeService, registerKnowledgeCommands, readChatCitation } = await import('../src/application/knowledge.js');
  const { internalActor, ownerActor } = await import('../src/application/security.js');
  const { beginAutoMemoryTurn, appendAutoMemoryAssistant, completeAutoMemoryTurn } = await import('../src/application/auto-memory-chat.js');
  const { chatTurnText } = await import('../src/application/conversation-evidence.js');
  registerKnowledgeCommands();
  const commands = new CommandService();
  const knowledge = new KnowledgeService();
  const submit = (actor, command) => commands.submit(actor, { requestId: randomUUID(), commands: [command] });
  const topicId = (await submit(ownerActor, { kind: 'topic.create', input: { name: '合成切换验收' } })).results[0].id;
  const versionOf = materialId => prisma.materialVersion.findUniqueOrThrow({ where: { materialId_revision: { materialId, revision: 1 } } });
  const evidenceOf = (id, hash) => ({ type: 'material', id, revision: 1, hash });
  const fields = id => ({ kind: 'fact', title: '合成 ' + id, content: '合成结论 ' + id, importance: 3, labels: [] });
  let clock = Date.parse('2026-11-21T00:00:00Z');
  const scanner = () => new AutoMemoryService({
    now: () => new Date(clock), hasModelConfig: async () => true,
    model: {
      async complete(messages) {
        const { sources } = JSON.parse(messages[1].content);
        const candidates = sources.map(s => ({
          action: 'create', targetId: null, expectedRevision: null, ...fields(s.sourceId), reason: '合成来源',
          evidence: [{ type: s.sourceType, id: s.sourceId, revision: s.revision, hash: s.evidenceHash }],
        }));
        return { text: JSON.stringify({ summary: '合成', candidates }) };
      },
    },
  });

  // The retired writer took this SELECT result into memory, committed each version,
  // then published the manifest. An empty list alone was never a release of ownership.
  const selectLegacy = () => legacyDb.autoMemoryTurn.findMany({ where: { status: 'completed', materialIds: '[]' }, orderBy: { createdAt: 'asc' } });
  const createAuto = ({ materialId, ...input }) => legacyDb.$transaction(tx => executeInTransaction(tx, internalActor, {
    kind: 'material.create', entityId: materialId, input: { ...input, kind: 'thread' },
  }));
  const manualCopies = [];
  const driver = {
    prisma: legacyDb, topicId, begin: input => beginAutoMemoryTurn(input, legacyDb), append: appendAutoMemoryAssistant,
    complete: (id, completedAt) => legacyDb.autoMemoryTurn.updateMany({ where: { id, status: 'collecting' }, data: { status: 'completed', completedAt } }),
    createAuto, createManual: async input => {
      const saved = (await submit(ownerActor, { kind: 'material.create', input })).results[0];
      manualCopies.push({ id: saved.id, input });
      return saved;
    },
    archive: async () => {
      for (const turn of await selectLegacy()) {
        const ids = [turn.userMessageId, ...JSON.parse(turn.assistantMessageIds)];
        const [user, ...assistants] = await Promise.all(ids.map(id => legacyDb.message.findUniqueOrThrow({ where: { id } })));
        const materialId = 'auto-chat:' + turn.id + ':0';
        await createAuto({ materialId, topicId, title: '聊天摘录 · ' + turn.id + ' · 1', content: chatTurnText(user.content, assistants.map(m => m.content)),
          metadata: { provider: 'builtin', sessionId: conversationId, messageIds: ids, completeness: 'excerpt', autoMemoryTurnId: turn.id, part: 0, partCount: 1 } });
        await legacyDb.autoMemoryTurn.updateMany({ where: { id: turn.id, materialIds: '[]' }, data: { materialIds: JSON.stringify([materialId]) } });
      }
      // Seed the historical processed cursor from an actual scan of both published versions.
      await scanner().scan();
    },
  };
  const { doneMaterial, waitingMaterial } = await seedLegacyTurns(driver);
  const done = await prisma.autoMemorySource.findFirstOrThrow({ where: { sourceId: doneMaterial } });
  await prisma.autoMemorySource.update({ where: { id: done.id }, data: { processedHash: done.observedHash } });
  const legacyCommand = async id => ({ kind: 'memory.create', input: { ...fields(id), topicId, evidence: [evidenceOf(id, (await versionOf(id)).contentHash)] } });
  const saved = (await submit(ownerActor, await legacyCommand(doneMaterial))).results[0];
  const pending = await submit(internalActor, await legacyCommand(waitingMaterial));
  const oldCard = await prisma.proposal.findUniqueOrThrow({ where: { id: pending.proposalId } });

  const heldByOldWriter = await selectLegacy();
  expect(heldByOldWriter.map(row => row.id)).toEqual([turns.late]);
  expect(await prisma.material.count({ where: { id: { startsWith: 'auto-chat:' + turns.late + ':' } } })).toBe(0);
  const manualId = await seedNewTurns({ ...driver, prisma, begin: beginAutoMemoryTurn, complete: completeAutoMemoryTurn });
  expect((await selectLegacy()).map(row => row.id)).toEqual([turns.late]);
  const lateWriter = { ...driver, createAuto: spec => {
    expect(heldByOldWriter.map(row => row.id)).toContain(spec.metadata.autoMemoryTurnId);
    return createAuto(spec);
  } };
  const seenJobs = new Set();
  const workPerRestart = [];
  await assertTurnReplay({
    manualId,
    writePart: async part => {
      await writeLatePart(lateWriter, part);
      const late = await prisma.autoMemoryTurn.findUniqueOrThrow({ where: { id: heldByOldWriter[0].id } });
      expect(JSON.parse(late.materialIds)).toEqual(part === 0 ? [] : [0, 1].map(i => 'auto-chat:' + late.id + ':' + i));
      expect(await prisma.materialVersion.count({ where: { materialId: { startsWith: 'auto-chat:' + late.id + ':' } } })).toBe(part + 1);
    },
    scan: async () => {
      await prisma.$disconnect();
      const service = scanner();
      await service.prepareStartup();
      await service.scan();
      clock += 60_000;
      await service.tick();
      const jobs = (await prisma.autoMemoryJob.findMany()).filter(job => !seenJobs.has(job.id));
      workPerRestart.push(jobs.length);
      const rows = [];
      for (const job of jobs) {
        seenJobs.add(job.id);
        expect(job.status, job.errorMessage).toBe('proposed');
        const sources = JSON.parse(job.snapshot).sources;
        const cards = await prisma.proposal.findMany({ where: { id: { in: JSON.parse(job.proposalIds) } } });
        expect(cards).toHaveLength(sources.length);
        // Group only within one real job. Extra jobs, routes, parts and citations stay visible.
        const routes = new Map();
        for (const s of sources) {
          const cursor = await prisma.autoMemorySource.findUniqueOrThrow({ where: { id: s.rowId } });
          expect(cursor.processedHash).toBe(s.observedHash);
          const card = cards.find(row => JSON.parse(row.commands)[0].input.title === fields(s.sourceId).title);
          expect(card).toBeDefined();
          const refs = JSON.parse(card.commands)[0].input.evidence;
          let turnId, route;
          if (s.sourceType === 'turn') {
            turnId = s.sourceId;
            route = 'raw';
            for (const ref of refs) {
              const msg = await prisma.message.findUniqueOrThrow({ where: { id: ref.id } });
              const hash = createHash('sha256').update(JSON.stringify({ role: msg.role, content: msg.content })).digest('hex');
              expect(ref).toEqual({ type: 'message', id: msg.id, revision: 1, hash });
              expect(await readChatCitation(prisma, ownerActor, ref, topicId)).toBe(msg.content);
            }
          } else {
            expect(s.sourceType).toBe('material');
            const v = await versionOf(s.sourceId);
            const metadata = JSON.parse(v.metadata);
            expect(refs).toEqual([evidenceOf(s.sourceId, v.contentHash)]);
            expect(metadata.sessionId).toBe(conversationId);
            turnId = metadata.autoMemoryTurnId ?? metadata.messageIds[0];
            route = metadata.autoMemoryTurnId ? 'legacy' : 'manual';
            if (route === 'legacy') expect(await readChatCitation(prisma, ownerActor, refs[0], topicId)).toBe(v.content);
          }
          const key = route + ':' + turnId;
          const row = routes.get(key) ?? { turnId, route, sources: [] };
          row.sources.push(...refs.map(ref => ref.id));
          routes.set(key, row);
        }
        for (const row of routes.values()) {
          if (row.route === 'legacy') {
            const turn = await prisma.autoMemoryTurn.findUniqueOrThrow({ where: { id: row.turnId } });
            const manifest = JSON.parse(turn.materialIds);
            expect(row.sources.toSorted()).toEqual(manifest.toSorted());
            row.sources.sort((a, b) => manifest.indexOf(a) - manifest.indexOf(b));
          }
          rows.push(row);
        }
      }
      return rows;
    },
  });
  expect(workPerRestart).toEqual([1, 0, 0, 1, 0]);
  expect(await selectLegacy()).toEqual([]);
  expect(await prisma.autoMemorySource.count()).toBe(6); // done, waiting, both late parts, raw, independent manual
  expect(await prisma.proposal.count()).toBe(5); // includes the reused pending card
  expect(await prisma.proposal.findUnique({ where: { id: oldCard.id } })).toEqual(oldCard);
  expect(await prisma.material.count()).toBe(6); // four legacy parts, two deliberate manual saves
  for (const { id, input } of manualCopies) {
    const material = await knowledge.material(ownerActor, id);
    expect(material.versions).toHaveLength(1);
    expect(material.versions[0]).toMatchObject({ content: input.content, metadata: input.metadata });
  }
  const approval = await commands.approve(ownerActor, oldCard.id, { requestId: randomUUID(), expectedRevision: oldCard.revision });
  for (const [id, material] of [[saved.id, doneMaterial], [approval.results[0].id, waitingMaterial]]) {
    const memory = await prisma.memory.findUniqueOrThrow({ where: { id } });
    const version = await versionOf(material);
    const refs = JSON.parse(memory.evidence);
    expect(refs).toEqual([evidenceOf(material, version.contentHash)]);
    expect(await readChatCitation(prisma, ownerActor, refs[0], topicId)).toBe(version.content);
  }
}, 60_000);
