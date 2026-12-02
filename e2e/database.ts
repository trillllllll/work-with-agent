import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';

export const e2eDatabase = new PrismaClient({ datasourceUrl: process.env.E2E_DATABASE_URL ?? 'file:../../e2e/.data/agent-studio-e2e.db' });

// After heavy specs the API can hold the SQLite write lock for a while (indexing large documents);
// retry instead of failing the next spec on a socket timeout.
export async function resetE2eDatabase() {
  for (let attempt = 1; ; attempt += 1) {
    try { return await resetOnce(); }
    catch (error) {
      const timedOut = (error as { code?: string }).code === 'P1008' || String((error as Error)?.message).includes('Socket timeout');
      if (!timedOut || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

async function resetOnce() {
  // The normal startup always runs the personal worker. Reset its rows
  // together so a tick cannot create a receipt between table deletions.
  await e2eDatabase.$transaction(async tx => {
    for (const model of ['personalRuntimeRun', 'personalInbox', 'personalRuntimeTask', 'personalSchedule', 'personalRuntimeAuthority', 'personalTerm', 'personalDeviceRead', 'personalProjectDirectory', 'personalTopicState', 'personalFactAccess', 'personalTurn', 'personalTimeline'] as const) {
      await tx[model].deleteMany();
    }
  });
  await e2eDatabase.resourceReference.deleteMany();
  await e2eDatabase.resourceWriteReceipt.deleteMany();
  await e2eDatabase.resourceLegacyAlias.deleteMany();
  await e2eDatabase.planTimeBand.deleteMany();
  // 学习域：先动态后节点再地图，遵守外键顺序。
  await e2eDatabase.learningActivity.deleteMany();
  await e2eDatabase.learningNode.updateMany({ data: { parentId: null } });
  await e2eDatabase.learningNode.deleteMany();
  await e2eDatabase.learningMap.deleteMany();
  for (const name of ['worktreeCleanup', 'orchestrationEvent', 'nodeJob', 'orchestrationStep', 'orchestration', 'projectBinding', 'projectLocation', 'project', 'agentNode', 'memorySuggestionKey', 'autoMemoryJob', 'autoMemorySource', 'autoMemoryTurn', 'autoMemoryScope', 'librarySearchPosting', 'librarySearchNormMap', 'librarySearchDocument', 'materialChunk', 'materialExtraction', 'materialTag', 'materialTaskLink', 'libraryAnswer', 'libraryUpload', 'codeApplication', 'handoffReview', 'artifact', 'runEvent', 'run', 'handoff', 'reviewBatch', 'reviewRule', 'organizationRequest', 'workingBrief', 'graphLink', 'entity', 'memoryVersion', 'memory', 'materialVersion', 'material', 'requestReceipt', 'proposal', 'connection'] as const) await e2eDatabase[name].deleteMany();
  const folders = await e2eDatabase.libraryFolder.findMany({ select: { id: true, parentId: true } });
  const pending = new Map(folders.map((folder) => [folder.id, folder.parentId]));
  while (pending.size) {
    const leaves = [...pending].filter(([id]) => ![...pending.values()].includes(id)).map(([id]) => id);
    if (!leaves.length) break;
    await e2eDatabase.libraryFolder.deleteMany({ where: { id: { in: leaves } } });
    for (const id of leaves) pending.delete(id);
  }
  await e2eDatabase.libraryTag.deleteMany();
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const token = 'wwa-e2e-owner-session';
  await e2eDatabase.localSession.upsert({ where: { id: 'e2e-owner' }, create: { id: 'e2e-owner', tokenHash: hash(token), csrfHash: hash(hash(`csrf:${token}`)), expiresAt: '2099-01-01T00:00:00.000Z', createdAt: new Date().toISOString() }, update: {} });
  await e2eDatabase.changeRecord.deleteMany();
  await e2eDatabase.approval.deleteMany();
  await e2eDatabase.skillVersion.deleteMany();
  await e2eDatabase.skill.deleteMany();
  await e2eDatabase.message.deleteMany();
  await e2eDatabase.conversation.deleteMany();
  await e2eDatabase.taskTag.deleteMany();
  await e2eDatabase.taskTopicAssignment.deleteMany();
  await e2eDatabase.task.updateMany({ data: { parentId: null } });
  await e2eDatabase.task.deleteMany();
  await e2eDatabase.tag.deleteMany();
  await e2eDatabase.topic.deleteMany();
  await e2eDatabase.appSetting.deleteMany();
}
