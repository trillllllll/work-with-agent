// Current-retrieval baseline runner (offline).
//
// Input:  an explicit Dovun SQLite snapshot + the query file from `export-queries` (caseId, question, asOf, scopeLabel).
//         Any line carrying gold, decision, evidence, labels or review is refused, so frozen answers cannot leak in.
// Per case: rebuild the memory state at asOf, apply buildMemoryContext's scope filter and order, then run the
//         ported selection (core → trivial skip → all-fit → rank/floor/top-K/budget → title index).
// Output: NDJSON {caseId, retrieved, latencyMs, coreIds, recallIds, indexIds, skipped, candidates} for `evaluate`,
//         plus a meta object (retriever version, source hash, snapshot sha256, equivalence scope).
//   retrieved = injected memories in prompt order of relevance: recallIds (ranked) then coreIds not already listed.
//   This matches the plan's recall metric (injected = core ∪ recall). Title-index IDs are visible but not injected,
//   so they are reported separately and never counted as retrieved.
// Refuses to run when parity.js finds drift between the port and the TS source.
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { CORE_DIR } from '../db.js';
import { BenchError, isId, isIsoTime, nowIso } from '../util.js';
import { checkParity } from './parity.js';
import { CONSTANTS, PORT_VERSION, selectMemoryContext } from './recall.js';
import { candidatePool, inScope, parseScopeLabel } from './scope.js';
import { memoryStateLoader } from './source.js';

export const REPO_ROOT = resolve(CORE_DIR, '../../..');
const QUERY_KEYS = new Set(['datasetVersion', 'caseId', 'question', 'asOf', 'scopeLabel']);

export const EQUIVALENCE = Object.freeze({
  claim: '离线等价：同一快照、同一 asOf 状态下，与生产 buildMemoryContext 选出的记忆 ID 相同；不是线上实测。',
  covered: [
    'memory-recall.ts 的 rankMemories / renderCore / renderRecall / renderIndex / isTrivialPrompt 与 buildMemoryContext 的选择逻辑（常量、停用词、阈值、预算、排序逐项核对）',
    '候选范围：同一 identityId、status=active、收集箱 + 当前清单；scope=all 或清空上下文时只有收集箱（assemble.ts）',
    'study 等 domain 身份不走记忆召回，导出阶段已排除',
  ],
  notCovered: [
    'asOf 状态由 MemoryVersion 重建；没有历史行且正文在 asOf 后改过的记忆无法确定，默认整题拒绝',
    '生产在 run 开始时读库，可能比消息 created_at 晚几毫秒；这段时间内的记忆写入不会反映',
    '只比较选中的 ID，不比较注入文本；提示词其它段落、模型行为、memory_read 工具调用都不在范围内',
    'latencyMs 是本进程内对已加载候选做选择的耗时，不含 Prisma 读库和网络，不能当线上延时',
    'normalizeQuery 依赖运行时的 Intl.Segmenter / NFKC；Node 版本与生产不同时，极少数字符的归一化可能不同',
  ],
});

export function parseQueries(text) {
  const queries = [];
  const errors = [];
  const seen = new Set();
  let datasetVersion = null;
  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = idx + 1;
    if (!raw.trim()) return;
    let q;
    try {
      q = JSON.parse(raw);
    } catch {
      errors.push({ line, message: '不是合法 JSON' });
      return;
    }
    if (!q || typeof q !== 'object' || Array.isArray(q)) return errors.push({ line, message: '每行必须是对象' });
    const extra = Object.keys(q).filter((k) => !QUERY_KEYS.has(k));
    if (extra.length) {
      throw new BenchError('GOLD_INPUT_REFUSED', `第 ${line} 行含有查询以外的字段（${extra.join(',')}）；基线只接受 export-queries 的输出，不接受金答案或标注`, 400);
    }
    if (!isId(q.caseId)) return errors.push({ line, message: 'caseId 缺失或格式不对' });
    if (seen.has(q.caseId)) return errors.push({ line, message: `caseId 重复：${q.caseId}` });
    if (typeof q.question !== 'string' || !q.question) return errors.push({ line, caseId: q.caseId, message: 'question 缺失' });
    if (!isIsoTime(q.asOf)) return errors.push({ line, caseId: q.caseId, message: 'asOf 必须为 ISO 时间' });
    const scope = parseScopeLabel(q.scopeLabel);
    if (!scope) return errors.push({ line, caseId: q.caseId, message: 'scopeLabel 不是 dovun:<identity>:inbox|topic:<id>，无法还原检索范围' });
    if (q.datasetVersion !== undefined) {
      if (datasetVersion !== null && q.datasetVersion !== datasetVersion) return errors.push({ line, message: '同一文件里 datasetVersion 不一致' });
      datasetVersion = q.datasetVersion;
    }
    seen.add(q.caseId);
    queries.push({ caseId: q.caseId, question: q.question, asOf: q.asOf, scope });
  });
  return { queries, errors, datasetVersion };
}

/**
 * snapshot: {db, sha256} from openDovunSnapshot. Returns { meta, results }.
 * opts.repoRoot (tests only) points parity at another checkout; opts.allowIncompleteHistory keeps cases with
 * unknown asOf state (marked per case) instead of failing.
 */
export function runBaseline(snapshot, queriesText, opts = {}) {
  const parity = checkParity(opts.repoRoot ?? REPO_ROOT);
  if (!parity.ok) {
    throw new BenchError('RETRIEVER_DRIFT', `移植的检索逻辑与 Dovun 源码不一致，拒绝运行（${parity.problems.length} 项）`, 409, { errors: parity.problems });
  }
  const { queries, errors, datasetVersion } = parseQueries(queriesText);
  if (errors.length) throw new BenchError('INVALID_QUERIES', `查询文件无效：${errors.length} 个错误`, 400, { errors });
  if (!queries.length) throw new BenchError('INVALID_QUERIES', '查询文件为空', 400);

  const stateAt = memoryStateLoader(snapshot.db);
  const results = [];
  const uncertain = [];
  for (const q of queries) {
    const { rows, unknown } = stateAt(q.asOf);
    const unknownInScope = unknown.filter((u) => inScope(u, q.scope)).map((u) => u.id);
    if (unknownInScope.length) {
      if (!opts.allowIncompleteHistory) {
        throw new BenchError('MEMORY_STATE_UNKNOWN', `题 ${q.caseId} 的 asOf 记忆状态无法确定（${unknownInScope.length} 条缺历史）；加 --allow-incomplete-history 才继续`, 409);
      }
      uncertain.push({ caseId: q.caseId, memoryIds: unknownInScope });
    }
    const t0 = performance.now();
    const pool = candidatePool(rows, q.scope);
    const sel = selectMemoryContext(pool, q.question);
    const latencyMs = Math.round((performance.now() - t0) * 1000) / 1000;
    const poolIds = new Set(pool.map((p) => p.id));
    const retrieved = [...sel.recallIds, ...sel.coreIds.filter((id) => !sel.recallIds.includes(id))];
    const stray = [...retrieved, ...sel.indexIds].filter((id) => !poolIds.has(id));
    if (stray.length) throw new BenchError('INTERNAL', `题 ${q.caseId} 返回了候选池之外的 ID：${stray.join(',')}`, 500);
    results.push({ caseId: q.caseId, retrieved, latencyMs, coreIds: sel.coreIds, recallIds: sel.recallIds, indexIds: sel.indexIds, skipped: sel.skipped, candidates: pool.length });
  }
  const meta = {
    retriever: `dovun-recall@port${PORT_VERSION}+src.${parity.sourceHash}`,
    sourceHash: parity.sourceHash,
    snapshotSha256: snapshot.sha256,
    datasetVersion,
    caseCount: results.length,
    suggestedK: CONSTANTS.RECALL_TOP_K,
    generatedAt: nowIso(),
    uncertainCases: uncertain,
    equivalence: EQUIVALENCE,
  };
  return { meta, results };
}

export function resultsNdjson(results) {
  return `${results.map((r) => JSON.stringify(r)).join('\n')}\n`;
}
