#!/usr/bin/env node
// memory-bench core CLI. All commands are offline; `serve` binds loopback only.
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { assertOutsideRepo, defaultDataPath, openDb } from './db.js';
import { resultsNdjson, runBaseline } from './dovun/baseline.js';
import { buildExport, toNdjson } from './dovun/export.js';
import { openDovunSnapshot } from './dovun/source.js';
import { compareRuns, evaluateRun } from './evaluate.js';
import { exportQueries, freezeDataset, listDatasets } from './freeze.js';
import { labelingStatus, runLabeling } from './labeling/runner.js';
import { importSnapshot } from './snapshot.js';
import { startServer } from './server.js';
import { BenchError } from './util.js';

const USAGE = `用法: node src/cli.js <命令> [选项]   （全局: --data <sqlite 路径>，默认 ${defaultDataPath()}）
  import <snapshot.ndjson>                       导入只读 NDJSON 快照，输出校验/重复报告
  dovun-export --dovun-snapshot <copy.db> (--preview | --out <file>) [--identity work] [--topic <id>|inbox]
               [--since ISO] [--until ISO] [--limit 50] [--context-before 2] [--context-after 2]
               [--max-candidates 200] [--min-question-chars 2] [--include-attachments] [--allow-incomplete-history]
               [--snapshot-version v]           从 Dovun SQLite 副本只读出题；--preview 只给计数和 ID
  label [--provider synthetic|claude-code] [--provider-config f.json] [--concurrency 2] [--timeout-ms 5000]
        [--max-attempts 3] [--retry-failed]
        claude-code 另需: --allow-external-send --claude-cli <绝对路径> --claude-cli-sha256 <hex> --model <id>
                          [--pass-env ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN]
                                                 运行双路标注作业
  status                                         标注作业和审核进度
  freeze [--version v]                           冻结当前已审核且可评的题
  datasets                                       列出冻结版本
  export-queries --dataset v                     导出待测检索的查询（不含金证据）
  dovun-baseline --dovun-snapshot <copy.db> --queries q.ndjson --out r.ndjson [--allow-incomplete-history]
                                                 用移植的当前检索逻辑离线跑基线（写 r.ndjson 和 r.ndjson.meta.json）
  evaluate --dataset v --retriever name@ver --k 5 --results r.ndjson [--strict-pool]
  compare --run A --run B                        成对比较两次运行
  serve [--host 127.0.0.1] [--port 4317]         启动审核 API 和同源 web`;

const MAX_FILE = 50 * 1024 * 1024;

function readInput(path) {
  if (statSync(path).size > MAX_FILE) throw new BenchError('FILE_TOO_LARGE', '输入文件超过 50MB');
  return readFileSync(path, 'utf8');
}

function int(v, name) {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) throw new BenchError('BAD_OPTION', `${name} 必须是整数`);
  return Number(v);
}

/** Write data files outside the repo only, never over an existing file, readable by the owner only. */
function writePrivate(path, text) {
  assertOutsideRepo(path);
  writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
}

function print(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      data: { type: 'string' },
      'provider-config': { type: 'string' },
      concurrency: { type: 'string' },
      'timeout-ms': { type: 'string' },
      'max-attempts': { type: 'string' },
      'retry-failed': { type: 'boolean' },
      version: { type: 'string' },
      dataset: { type: 'string' },
      retriever: { type: 'string' },
      k: { type: 'string' },
      results: { type: 'string' },
      run: { type: 'string', multiple: true },
      host: { type: 'string' },
      port: { type: 'string' },
      'strict-pool': { type: 'boolean' },
      provider: { type: 'string' },
      'allow-external-send': { type: 'boolean' },
      'claude-cli': { type: 'string' },
      'claude-cli-sha256': { type: 'string' },
      model: { type: 'string' },
      'pass-env': { type: 'string', multiple: true },
      'dovun-snapshot': { type: 'string' },
      preview: { type: 'boolean' },
      out: { type: 'string' },
      queries: { type: 'string' },
      identity: { type: 'string' },
      topic: { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      limit: { type: 'string' },
      'context-before': { type: 'string' },
      'context-after': { type: 'string' },
      'max-candidates': { type: 'string' },
      'min-question-chars': { type: 'string' },
      'include-attachments': { type: 'boolean' },
      'allow-incomplete-history': { type: 'boolean' },
      'snapshot-version': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, arg] = positionals;
  if (!cmd || values.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  // Commands that read a Dovun snapshot do not touch the bench DB.
  if (cmd === 'dovun-export' || cmd === 'dovun-baseline') {
    if (!values['dovun-snapshot']) throw new BenchError('BAD_OPTION', '需要 --dovun-snapshot <Dovun SQLite 副本>');
    const snapshot = openDovunSnapshot(values['dovun-snapshot']);
    try {
      if (cmd === 'dovun-export') {
        if (!values.preview && !values.out) throw new BenchError('BAD_OPTION', '需要 --preview 或 --out <文件>');
        const built = buildExport(snapshot, {
          identity: values.identity,
          topic: values.topic,
          since: values.since,
          until: values.until,
          limit: int(values.limit, 'limit'),
          contextBefore: int(values['context-before'], 'context-before'),
          contextAfter: int(values['context-after'], 'context-after'),
          maxCandidates: int(values['max-candidates'], 'max-candidates'),
          minQuestionChars: int(values['min-question-chars'], 'min-question-chars'),
          includeAttachments: values['include-attachments'] ?? false,
          allowIncompleteHistory: values['allow-incomplete-history'] ?? false,
        }, { snapshotVersion: values['snapshot-version'] });
        if (!values.preview) writePrivate(values.out, toNdjson(built));
        print({ mode: values.preview ? 'preview' : 'written', out: values.preview ? null : values.out, ...built.report });
      } else {
        if (!values.queries || !values.out) throw new BenchError('BAD_OPTION', '需要 --queries 和 --out');
        const { meta, results } = runBaseline(snapshot, readInput(values.queries), { allowIncompleteHistory: values['allow-incomplete-history'] ?? false });
        writePrivate(values.out, resultsNdjson(results));
        writePrivate(`${values.out}.meta.json`, `${JSON.stringify(meta, null, 2)}\n`);
        print(meta);
      }
    } finally {
      snapshot.close();
    }
    return;
  }

  const db = openDb(values.data ?? defaultDataPath());

  switch (cmd) {
    case 'import': {
      if (!arg) throw new BenchError('BAD_OPTION', '需要快照文件路径');
      const report = importSnapshot(db, readInput(arg));
      print(report);
      if (report.status === 'rejected') process.exitCode = 1;
      break;
    }
    case 'label': {
      const providerConfig = values['provider-config'] ? JSON.parse(readInput(values['provider-config'])) : {};
      print(await runLabeling(db, {
        provider: values.provider ?? 'synthetic',
        providerConfig,
        claude: {
          externalSend: values['allow-external-send'] === true,
          cli: values['claude-cli'],
          cliSha256: values['claude-cli-sha256'],
          model: values.model,
          passEnv: values['pass-env'] ?? [],
        },
        concurrency: int(values.concurrency, 'concurrency'),
        timeoutMs: int(values['timeout-ms'], 'timeout-ms'),
        maxAttempts: int(values['max-attempts'], 'max-attempts'),
        retryFailed: values['retry-failed'] ?? false,
      }));
      break;
    }
    case 'status': {
      const c = db.prepare(`SELECT
        COUNT(*) AS total,
        SUM(labels_ready) AS labeled,
        SUM(CASE WHEN labels_ready=1 AND review_json IS NULL AND disagreement=1 THEN 1 ELSE 0 END) AS disagreementQueue,
        SUM(CASE WHEN labels_ready=1 AND review_json IS NULL THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN review_json IS NOT NULL THEN 1 ELSE 0 END) AS reviewed FROM cases`).get();
      print({ cases: c, labelJobs: labelingStatus(db) });
      break;
    }
    case 'freeze':
      print(freezeDataset(db, { version: values.version }));
      break;
    case 'datasets':
      print(listDatasets(db));
      break;
    case 'export-queries': {
      if (!values.dataset) throw new BenchError('BAD_OPTION', '需要 --dataset');
      for (const q of exportQueries(db, values.dataset)) process.stdout.write(`${JSON.stringify(q)}\n`);
      break;
    }
    case 'evaluate': {
      if (!values.dataset || !values.retriever || !values.results) throw new BenchError('BAD_OPTION', '需要 --dataset --retriever --results');
      print(evaluateRun(db, {
        datasetVersion: values.dataset,
        retriever: values.retriever,
        k: int(values.k ?? '5', 'k'),
        resultsText: readInput(values.results),
        strictPool: values['strict-pool'] ?? false,
      }));
      break;
    }
    case 'compare': {
      if (values.run?.length !== 2) throw new BenchError('BAD_OPTION', '需要两个 --run');
      print(compareRuns(db, values.run[0], values.run[1]));
      break;
    }
    case 'serve': {
      const host = values.host ?? '127.0.0.1';
      const server = await startServer({ db, host, port: int(values.port ?? '4317', 'port') });
      const { port } = server.address();
      const shown = host.includes(':') ? `[${host}]` : host;
      process.stdout.write(`memory-bench 审核服务：http://${shown}:${port}/  （仅 loopback，Ctrl+C 退出）\n`);
      const stop = () => server.close(() => { db.close(); process.exit(0); });
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }
    default:
      throw new BenchError('BAD_OPTION', `未知命令：${cmd}\n${USAGE}`);
  }
  db.close();
}

main(process.argv.slice(2)).catch((err) => {
  const msg = err instanceof BenchError ? `${err.code}: ${err.message}` : String(err?.message ?? err);
  process.stderr.write(`${msg}\n`);
  if (err?.extra?.errors) process.stderr.write(`${JSON.stringify(err.extra.errors, null, 2)}\n`);
  process.exitCode = 1;
});
