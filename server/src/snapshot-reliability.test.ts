import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let scratch = '';
let databaseUrl = '';
let snapshots: typeof import('./application/snapshots.js');
let prisma: typeof import('./infrastructure/prisma.js').prisma;
let executeRaw: typeof prisma.$executeRawUnsafe;
const previousEnvironment = new Map<string, string | undefined>();

function setEnvironment(name: string, value: string) {
  if (!previousEnvironment.has(name)) previousEnvironment.set(name, process.env[name]);
  process.env[name] = value;
}

function isSqliteBusy(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError
    && error.code === 'P2010'
    && (error.meta as { code?: unknown } | undefined)?.code === '5';
}

async function lockDatabaseExclusively() {
  const client = new PrismaClient({ datasourceUrl: `${databaseUrl}?connection_limit=1` });
  await client.$executeRawUnsafe('BEGIN EXCLUSIVE');
  return async () => {
    try {
      await client.$executeRawUnsafe('ROLLBACK');
    } finally {
      await client.$disconnect();
    }
  };
}

async function runScheduledSnapshot() {
  const originalSetTimeout = globalThis.setTimeout;
  let scheduled: (() => void) | undefined;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, milliseconds, ...args) => {
    if (milliseconds === 60_000) {
      scheduled = callback as () => void;
      return { unref: () => {} } as NodeJS.Timeout;
    }
    return originalSetTimeout(callback, milliseconds, ...args);
  });
  const stop = snapshots.startSnapshotScheduler();
  timer.mockRestore();
  stop();
  expect(scheduled).toBeTypeOf('function');

  let finish!: (result: { error?: unknown }) => void;
  const completed = new Promise<{ error?: unknown }>((resolve) => { finish = resolve; });
  const errorLog = vi.spyOn(console, 'error').mockImplementation((...args) => {
    if (args[0] === '定时快照失败：') finish({ error: args[1] });
  });
  const infoLog = vi.spyOn(console, 'log').mockImplementation((...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('已创建定时快照 ')) finish({});
  });
  const startedAt = Date.now();
  let timeout: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('定时快照未在测试期限内结束')), 25_000);
  });
  try {
    scheduled!();
    const result = await Promise.race([completed, expired]);
    return { ...result, elapsedMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timeout);
    errorLog.mockRestore();
    infoLog.mockRestore();
  }
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'dovun-snapshot-reliability-'));
  databaseUrl = `file:${join(scratch, 'source.db')}`;
  setEnvironment('DATABASE_URL', databaseUrl);
  setEnvironment('DOVUN_DATA_DIR', join(scratch, 'data'));
  setEnvironment('KNOWLEDGE_STORAGE_ROOT', join(scratch, 'blobs'));
  setEnvironment('DOVUN_SNAPSHOT_KEEP', '1');
  const { migrateDatabase } = await import('./db-migrate.js');
  await migrateDatabase(databaseUrl);
  snapshots = await import('./application/snapshots.js');
  ({ prisma } = await import('./infrastructure/prisma.js'));
  executeRaw = prisma.$executeRawUnsafe.bind(prisma);
  await prisma.topic.create({ data: { id: 'snapshot-reliability-topic', name: '快照锁测试' } });
}, 180_000);

afterEach(() => {
  prisma.$executeRawUnsafe = executeRaw;
  vi.useRealTimers();
});

afterAll(async () => {
  await prisma?.$disconnect();
  for (const [name, value] of previousEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(scratch, { recursive: true, force: true });
});

describe('application snapshot reliability', () => {
  it('retries after the default SQLite busy wait and atomically publishes a valid snapshot', async () => {
    const busyTimeout = await prisma.$queryRawUnsafe<Array<Record<string, number>>>('PRAGMA busy_timeout');
    expect(Number(Object.values(busyTimeout[0])[0])).toBe(5_000);
    const target = join(scratch, 'short-lock-snapshots');
    setEnvironment('DOVUN_SNAPSHOT_DIR', target);
    await mkdir(target, { recursive: true });
    writeFileSync(join(target, 'dovun-snapshot-2000-01-01T00-00-00-000Z.zip'), 'superseded-snapshot');
    const releaseLock = await lockDatabaseExclusively();
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await releaseLock();
    };
    const execute = executeRaw;
    const query = vi.spyOn(prisma, '$executeRawUnsafe').mockImplementation((async (sql, ...values) => {
      try {
        return await execute(sql, ...values);
      } catch (error) {
        if (isSqliteBusy(error)) await release();
        throw error;
      }
    }) as typeof prisma.$executeRawUnsafe);

    let result: Awaited<ReturnType<typeof runScheduledSnapshot>>;
    try {
      result = await runScheduledSnapshot();
    } finally {
      await release();
    }

    expect(query).toHaveBeenCalledTimes(2);
    expect(result!.error).toBeUndefined();
    expect(result!.elapsedMs).toBeLessThan(12_000);
    const names = readdirSync(target);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^dovun-snapshot-.*\.zip$/);

    const zip = await JSZip.loadAsync(readFileSync(join(target, names[0])));
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
    expect(manifest.schemaVersion).toBe(snapshots.localSchemaVersion());
    const restoredPath = join(scratch, 'short-lock-restored.db');
    writeFileSync(restoredPath, await zip.file('dovun.db')!.async('nodebuffer'));
    const restored = new PrismaClient({ datasourceUrl: `file:${restoredPath}` });
    try {
      expect(await restored.topic.findUnique({ where: { id: 'snapshot-reliability-topic' } })).toMatchObject({ name: '快照锁测试' });
    } finally {
      await restored.$disconnect();
    }
  }, 30_000);

  it('bounds a continuous default-config lock to two attempts without changing the old snapshot', async () => {
    const target = join(scratch, 'permanent-lock-snapshots');
    setEnvironment('DOVUN_SNAPSHOT_DIR', target);
    await mkdir(target, { recursive: true });
    const oldName = 'dovun-snapshot-2000-01-01T00-00-00-000Z.zip';
    const oldBytes = Buffer.from('original-snapshot-bytes');
    writeFileSync(join(target, oldName), oldBytes);
    const releaseLock = await lockDatabaseExclusively();
    const execute = executeRaw;
    let busyErrors = 0;
    const query = vi.spyOn(prisma, '$executeRawUnsafe').mockImplementation((async (sql, ...values) => {
      try {
        return await execute(sql, ...values);
      } catch (error) {
        if (isSqliteBusy(error)) busyErrors += 1;
        throw error;
      }
    }) as typeof prisma.$executeRawUnsafe);

    let result: Awaited<ReturnType<typeof runScheduledSnapshot>>;
    try {
      result = await runScheduledSnapshot();
    } finally {
      await releaseLock();
    }

    expect(query).toHaveBeenCalledTimes(2);
    expect(busyErrors).toBe(2);
    expect(result!.error).toMatchObject({ code: 'SNAPSHOT_DATABASE_BUSY' });
    expect(result!.elapsedMs).toBeLessThan(20_000);
    expect(readdirSync(target)).toEqual([oldName]);
    expect(readFileSync(join(target, oldName))).toEqual(oldBytes);
  }, 30_000);

  it.each([
    ['disk I/O', '10'],
    ['corrupt database', '11'],
    ['disk full', '13'],
  ])('does not retry a Prisma SQLite %s error', async (_label, sqliteCode) => {
    const execute = vi.spyOn(prisma, '$executeRawUnsafe').mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
      'simulated non-lock SQLite failure',
      { code: 'P2010', meta: { code: sqliteCode }, clientVersion: '6.19.3' },
    ));

    await expect(snapshots.createSnapshot()).rejects.toMatchObject({ code: 'P2010' });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
