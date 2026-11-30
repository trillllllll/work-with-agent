// Read-only access to a Dovun SQLite snapshot file that the caller names explicitly.
// - Never opens the live data dir (macOS default ~/Library/Application Support/dovun, or DOVUN_DATA_DIR).
// - Refuses a snapshot with a -wal/-journal sidecar (not a consistent backup).
// - Copies the file into a private temp dir and opens the copy with query_only, so the caller's file is never
//   touched (not even -shm creation). The copy is deleted on close().
// - Records the snapshot's sha256 so every export / run is traceable to the exact input.
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { BenchError, sha256 } from '../util.js';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024 * 1024;

function real(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function liveRoots() {
  const roots = [join(homedir(), 'Library', 'Application Support', 'dovun')];
  if (process.env.DOVUN_DATA_DIR) roots.push(process.env.DOVUN_DATA_DIR);
  return roots.map(real);
}

export function assertSnapshotPath(file) {
  if (typeof file !== 'string' || !file) throw new BenchError('BAD_OPTION', '需要显式提供 Dovun SQLite 快照路径');
  const target = real(file);
  for (const root of liveRoots()) {
    if (target === root || target.startsWith(root + sep)) {
      throw new BenchError('LIVE_DATA_REFUSED', '快照路径位于 Dovun 正在使用的数据目录；请先用 sqlite3 ".backup" 做只读副本，再传副本路径', 400);
    }
  }
  if (!existsSync(target) || !statSync(target).isFile()) throw new BenchError('NOT_FOUND', '快照文件不存在', 404);
  for (const suffix of ['-wal', '-journal']) {
    if (existsSync(target + suffix)) {
      throw new BenchError('SNAPSHOT_NOT_CONSISTENT', `快照旁有 ${suffix} 文件，说明不是一致的备份；请用 sqlite3 ".backup" 重新导出`, 400);
    }
  }
  if (statSync(target).size > MAX_SNAPSHOT_BYTES) throw new BenchError('FILE_TOO_LARGE', '快照超过 2GB', 400);
  return target;
}

const REQUIRED = {
  Memory: ['id', 'identity_id', 'topicId', 'kind', 'title', 'content', 'status', 'importance', 'labels', 'revision', 'createdAt', 'updatedAt'],
  MemoryVersion: ['memoryId', 'revision', 'title', 'content', 'kind', 'status', 'importance', 'labels', 'createdAt'],
  conversations: ['id', 'identity_id'],
  messages: ['id', 'conversation_id', 'role', 'content', 'status', 'tool_calls', 'created_at'],
  agent_runs: ['source_user_message_id', 'context_json'],
};

/** Open a snapshot copy. Returns { db, sha256, close }. */
export function openDovunSnapshot(file) {
  const target = assertSnapshotPath(file);
  const digest = sha256(readFileSync(target));
  const dir = mkdtempSync(join(tmpdir(), 'mb-dovun-'));
  const copy = join(dir, 'snapshot.db');
  let db;
  try {
    copyFileSync(target, copy);
    db = new DatabaseSync(copy);
    // Only the private copy is affected; DELETE mode avoids creating -wal/-shm next to it.
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA query_only = ON;');
    const missing = [];
    for (const [table, cols] of Object.entries(REQUIRED)) {
      const have = new Set(db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table).map((r) => r.name));
      if (!have.size) missing.push(`表 ${table}`);
      else for (const c of cols) if (!have.has(c)) missing.push(`${table}.${c}`);
    }
    if (missing.length) throw new BenchError('SNAPSHOT_SCHEMA', `快照不是受支持的 Dovun 库结构，缺少：${missing.join('，')}`, 400);
  } catch (err) {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  let closed = false;
  return {
    db,
    sha256: digest,
    close() {
      if (closed) return;
      closed = true;
      try { db.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

const ms = (iso) => Date.parse(iso);

/**
 * Memory state as of `asOfIso`, reconstructed from MemoryVersion (every Dovun memory write appends one version row
 * with createdAt = the write's updatedAt). identity_id and topicId come from the Memory row: Dovun never moves a
 * memory between scopes (persistMemory keeps existing.topicId).
 * Returns { rows, unknown } where rows are the state at asOf for memories that existed, and `unknown` lists
 * {id, identityId, topicId} whose state at asOf cannot be determined (no version ≤ asOf, yet the body changed after).
 */
export function memoryStateLoader(db) {
  const bodies = db.prepare('SELECT id, identity_id, topicId, kind, title, content, status, importance, labels, revision, createdAt, updatedAt FROM "Memory"').all();
  const versions = new Map();
  for (const v of db.prepare('SELECT memoryId, revision, title, content, kind, status, importance, labels, createdAt FROM "MemoryVersion" ORDER BY memoryId, revision').all()) {
    if (!versions.has(v.memoryId)) versions.set(v.memoryId, []);
    versions.get(v.memoryId).push(v);
  }
  return function stateAt(asOfIso) {
    const t = ms(asOfIso);
    const rows = [];
    const unknown = [];
    for (const m of bodies) {
      if (ms(m.createdAt) > t) continue; // did not exist yet
      const hist = (versions.get(m.id) ?? []).filter((v) => ms(v.createdAt) <= t);
      let state = null;
      if (hist.length) {
        const v = hist[hist.length - 1];
        state = { revision: v.revision, kind: v.kind, title: v.title, content: v.content, status: v.status, importance: v.importance, labels: v.labels, updatedAt: v.createdAt };
      } else if (ms(m.updatedAt) <= t) {
        // No history row, but the body has not changed since before asOf: the current row is the asOf state.
        state = { revision: m.revision, kind: m.kind, title: m.title, content: m.content, status: m.status, importance: m.importance, labels: m.labels, updatedAt: m.updatedAt };
      } else {
        unknown.push({ id: m.id, identityId: m.identity_id, topicId: m.topicId });
        continue;
      }
      rows.push({ id: m.id, identityId: m.identity_id, topicId: m.topicId, ...state });
    }
    return { rows, unknown };
  };
}
