import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BenchError } from './util.js';

export const CORE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(CORE_DIR, '../../..');

/** Default data path lives outside the repository. */
export function defaultDataPath() {
  return process.env.MEMORY_BENCH_DATA || join(homedir(), '.dovun-memory-bench', 'bench.sqlite');
}

function realOrResolved(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Refuse to put review data inside the repo checkout (it would be one `git add` away from leaking). */
export function assertOutsideRepo(file) {
  if (file === ':memory:') return;
  const dir = dirname(resolve(file));
  const targets = new Set([dir, realOrResolved(dir)]);
  const roots = new Set([REPO_ROOT, realOrResolved(REPO_ROOT)]);
  for (const t of targets) {
    for (const root of roots) {
      if (t === root || t.startsWith(root + sep)) {
        throw new BenchError('DATA_PATH_IN_REPO', '数据路径不能位于仓库内，请改到仓库外目录', 400);
      }
    }
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS snapshots (
  version TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  exported_at TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  case_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  snapshot_version TEXT NOT NULL REFERENCES snapshots(version),
  question TEXT NOT NULL,
  as_of TEXT NOT NULL,
  scope_label TEXT NOT NULL,
  context_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  labels_ready INTEGER NOT NULL DEFAULT 0,
  disagreement INTEGER NOT NULL DEFAULT 0,
  review_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS label_jobs (
  case_id TEXT NOT NULL REFERENCES cases(id),
  lane TEXT NOT NULL CHECK (lane IN ('a','b')),
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  provider TEXT,
  result_json TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (case_id, lane)
);

CREATE TABLE IF NOT EXISTS label_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL,
  lane TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  provider TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded','failed')),
  error TEXT,
  worker_pid INTEGER,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS review_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  request_id TEXT NOT NULL UNIQUE,
  payload_hash TEXT NOT NULL,
  revision_before INTEGER NOT NULL,
  revision_after INTEGER NOT NULL,
  review_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS frozen_datasets (
  version TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  case_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS frozen_cases (
  dataset_version TEXT NOT NULL REFERENCES frozen_datasets(version),
  case_id TEXT NOT NULL,
  case_revision INTEGER NOT NULL,
  question TEXT NOT NULL,
  as_of TEXT NOT NULL,
  scope_label TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('answerable','unanswerable')),
  gold_json TEXT NOT NULL,
  PRIMARY KEY (dataset_version, case_id)
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  dataset_version TEXT NOT NULL REFERENCES frozen_datasets(version),
  retriever TEXT NOT NULL,
  k INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL,
  results_hash TEXT NOT NULL,
  precision_at_k REAL,
  recall_at_k REAL,
  no_evidence_fp_rate REAL,
  duplicate_rate_at_k REAL,
  p95_ms REAL,
  case_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS run_case_results (
  run_id TEXT NOT NULL REFERENCES runs(id),
  case_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  group_count INTEGER NOT NULL,
  groups_hit INTEGER NOT NULL,
  relevant_in_k INTEGER NOT NULL,
  duplicates_in_k INTEGER NOT NULL,
  returned_in_k INTEGER NOT NULL,
  latency_ms REAL NOT NULL,
  PRIMARY KEY (run_id, case_id)
);

-- Top-K IDs that were outside the case's labeled candidate pool, or later than asOf. Kept, never dropped.
CREATE TABLE IF NOT EXISTS run_pool_findings (
  run_id TEXT NOT NULL REFERENCES runs(id),
  case_id TEXT NOT NULL,
  out_of_pool_json TEXT NOT NULL,
  ineligible_json TEXT NOT NULL,
  PRIMARY KEY (run_id, case_id)
);
`;

const IMMUTABLE_TABLES = ['label_attempts', 'review_events', 'frozen_datasets', 'frozen_cases', 'runs', 'run_case_results', 'run_pool_findings'];

function immutabilityTriggers() {
  return IMMUTABLE_TABLES.map(
    (t) => `
CREATE TRIGGER IF NOT EXISTS ${t}_no_update BEFORE UPDATE ON ${t}
BEGIN SELECT RAISE(ABORT, '${t} is immutable'); END;
CREATE TRIGGER IF NOT EXISTS ${t}_no_delete BEFORE DELETE ON ${t}
BEGIN SELECT RAISE(ABORT, '${t} is immutable'); END;`,
  ).join('\n');
}

export function openDb(file = defaultDataPath()) {
  assertOutsideRepo(file);
  if (file !== ':memory:') mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 });
  const isNew = file !== ':memory:' && !existsSync(file);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  db.exec(immutabilityTriggers());
  if (isNew) {
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  }
  return db;
}

/** Run fn inside a write transaction; node:sqlite is synchronous so fn must be too. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
