// Adapter-neutral timeline for a migrated, empty synthetic Dovun database. The driver supplies
// the checkout's turn/material writers. No URLs, clock cutoffs or database discovery.
import assert from 'node:assert/strict';

export const turns = {
  done: 'syn-turn-done', waiting: 'syn-turn-waiting', late: 'syn-turn-late',
  raw: 'syn-turn-raw', manual: 'syn-turn-manual',
};
export const conversationId = 'syn-replay-conversation';
const stamp = '2026-11-20T00:00:00.000Z';
const excerptId = (turnId, part = 0) => `auto-chat:${turnId}:${part}`;

async function addTurn(driver, id, automatic = true) {
  const { prisma, topicId } = driver;
  await prisma.message.create({ data: { id, conversationId, role: 'user', content: id === turns.done ? '发布由小周负责。' : `合成决定 ${id}`, createdAt: stamp } });
  await prisma.message.create({ data: { id: id + '-a', conversationId, role: 'assistant', content: id === turns.done ? '我猜用户做后端。' : '合成答复', createdAt: stamp } });
  if (automatic) {
    await driver.begin({ conversationId, topicId, userMessageId: id, createdAt: stamp });
    await driver.append(id, id + '-a');
    await driver.complete(id, stamp);
  }
}

export async function seedLegacyTurns(driver) {
  await driver.prisma.conversation.create({ data: { id: conversationId } });
  await addTurn(driver, turns.done);
  await addTurn(driver, turns.waiting);
  await driver.archive();
  // The old writer owns this completed turn even while materialIds is still empty.
  await addTurn(driver, turns.late);
  return { doneMaterial: excerptId(turns.done), waitingMaterial: excerptId(turns.waiting) };
}

export async function seedNewTurns(driver) {
  await addTurn(driver, turns.raw);
  await addTurn(driver, turns.manual, false);
  const manual = await driver.createManual({
    topicId: driver.topicId, kind: 'thread', title: '合成手动摘录', content: '手动保留的原句',
    metadata: { provider: 'builtin', sessionId: conversationId, messageIds: [turns.manual, turns.manual + '-a'], completeness: 'excerpt' },
  });
  // A person can also save the new automatic turn as a thread. It remains usable as
  // material, but does not give that turn a second automatic extraction.
  await driver.createManual({
    topicId: driver.topicId, kind: 'thread', title: '合成手动保存的同回合', content: '保留这条新回合的原句',
    metadata: { provider: 'builtin', sessionId: conversationId, messageIds: [turns.raw, turns.raw + '-a'], completeness: 'excerpt' },
  });
  return manual.id;
}

// An old writer can commit material versions separately, before publishing its complete list.
export async function writeLatePart(driver, part) {
  const id = excerptId(turns.late, part);
  await driver.createAuto({ materialId: id, topicId: driver.topicId, title: '合成晚到摘录',
    content: part === 0 ? '用户的合成原句' : '助手的合成答复',
    metadata: { provider: 'builtin', sessionId: conversationId, messageIds: [turns.late, turns.late + '-a'],
      completeness: 'excerpt', autoMemoryTurnId: turns.late, part, partCount: 2 },
  });
  if (part === 1) await driver.prisma.autoMemoryTurn.update({ where: { id: turns.late },
    data: { materialIds: JSON.stringify([excerptId(turns.late), id]) } });
}

// Reusable assertions on actual durable work emitted by a scanner, including its source identity.
// Pass a fresh/restarted scanner on every call. The already-processed turn contributes zero new work.
export async function assertTurnReplay({ scan, writePart, manualId }) {
  const first = [
    { turnId: turns.waiting, route: 'legacy', sources: [excerptId(turns.waiting)] },
    { turnId: turns.raw, route: 'raw', sources: [turns.raw, turns.raw + '-a'] },
    { turnId: turns.manual, route: 'manual', sources: [manualId] },
  ];
  const sort = (rows) => [...rows].sort((a, b) => a.turnId.localeCompare(b.turnId));
  assert.deepEqual(sort(await scan()), sort(first));
  assert.deepEqual(await scan(), []);
  await writePart(0);
  assert.deepEqual(await scan(), []);
  await writePart(1);
  assert.deepEqual(await scan(), [{ turnId: turns.late, route: 'legacy', sources: [excerptId(turns.late), excerptId(turns.late, 1)] }]);
  assert.deepEqual(await scan(), []);
}
