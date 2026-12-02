import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { PersonalReadJournalEntry, PersonalReadPorts } from './index.js';

const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

async function list(path: string) {
  return readdir(path).catch(error => {
    if (missing(error)) return [] as string[];
    throw error;
  });
}

async function atomicFile(dir: string, target: string, value: string, replace = false) {
  const scratch = join(dir, randomUUID() + '.tmp');
  const file = await open(scratch, 'wx', 0o600);
  try {
    try {
      await file.writeFile(value);
      await file.sync();
    } finally {
      await file.close();
    }
    if (replace) await rename(scratch, target);
    else await link(scratch, target);
    const parent = await open(dir, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(scratch).catch(error => { if (!missing(error)) throw error; });
  }
}

export function personalReadFiles(dataDir: string) {
  const root = join(dataDir, 'jobs', 'personal-read-v2');
  const directory = (jobId: string) => {
    if (!idPattern.test(jobId)) throw new Error('Invalid personal read job ID');
    return join(root, jobId);
  };
  const revisionNames = (names: string[]) => names.filter(name => /^[1-9][0-9]*\.json$/.test(name));
  const latest = (names: string[]) => Math.max(0, ...revisionNames(names).map(name => Number(name.slice(0, -5))));
  const journal: PersonalReadPorts['journal'] = {
    async load(jobId) {
      const dir = directory(jobId);
      const revision = latest(await list(dir));
      if (!revision) return null;
      const entry = JSON.parse(await readFile(join(dir, revision + '.json'), 'utf8')) as PersonalReadJournalEntry;
      if (entry.jobId !== jobId || entry.revision !== revision || !entry.stage) throw new Error('Invalid personal read journal');
      return entry;
    },
    async compareAndSet(jobId, expected, next) {
      const dir = directory(jobId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (latest(await list(dir)) !== (expected ?? 0) || next.revision !== (expected ?? 0) + 1 || next.jobId !== jobId) return false;
      // An exclusive hard link publishes both the full record and its revision fence.
      const saved = await atomicFile(dir, join(dir, next.revision + '.json'), JSON.stringify(next));
      if (saved && next.stage === 'acknowledged') await clearSettled(jobId, next.revision);
      return saved;
    },
  };
  const leaseTokens: PersonalReadPorts['leaseTokens'] = {
    async remember(jobId, token) {
      const dir = directory(jobId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const ref = randomUUID();
      if (!await atomicFile(dir, join(dir, ref + '.lease'), token)) throw new Error('Could not store personal read lease');
      return ref;
    },
    async get(jobId, ref) {
      if (!idPattern.test(ref)) return null;
      return readFile(join(directory(jobId), ref + '.lease'), 'utf8').catch(error => {
        if (missing(error)) return null;
        throw error;
      });
    },
  };
  async function clearSettled(jobId: string, revision: number) {
    const dir = directory(jobId);
    const names = await list(dir);
    for (const name of revisionNames(names)) {
      if (Number(name.slice(0, -5)) < revision) {
        const path = join(dir, name);
        if (await readFile(path, 'utf8') !== '{}') await atomicFile(dir, path, '{}', true);
      }
    }
    for (const name of names.filter(name => /^[a-zA-Z0-9_-]+\.lease$/.test(name))) {
      await unlink(join(dir, name)).catch(error => { if (!missing(error)) throw error; });
    }
  }
  return {
    journal,
    leaseTokens,
    async pending() {
      const pending: string[] = [];
      for (const id of (await list(root)).filter(id => idPattern.test(id))) {
        const entry = await journal.load(id).catch(() => null);
        if (entry?.stage === 'acknowledged') await clearSettled(id, entry.revision);
        else if (entry) pending.push(id);
      }
      return pending;
    },
  };
}
