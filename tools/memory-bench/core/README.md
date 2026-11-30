# memory-bench core

离线评测台核心：NDJSON 快照导入、SQLite、双路标注作业、人审 API、冻结题集、检索计分。合同见 `../DESIGN.md`（本目录不改它）。只用 Node 22.13+ 内建模块（`node:sqlite`、`node:http`、`node:child_process`），无依赖、无网络、无 telemetry。

## 操作

```sh
cd tools/memory-bench/core
npm run smoke                     # 全链路离线自检：临时库，用完即删
npm run cli -- import fixtures/synthetic-snapshot.ndjson
npm run cli -- label --provider-config fixtures/synthetic-provider.json --timeout-ms 1500 --max-attempts 2
npm run cli -- label --retry-failed   # 把耗尽重试的作业重新排队
npm run cli -- status
npm run serve                     # http://127.0.0.1:4317/ ，同源提供 ../web
npm run cli -- freeze
npm run cli -- export-queries --dataset <version> > /path/outside/repo/queries.ndjson
npm run cli -- evaluate --dataset <version> --retriever baseline@1 --k 3 --results fixtures/retrieval-baseline.ndjson
npm run cli -- compare --run <runA> --run <runB>
```

数据库默认在 `~/.dovun-memory-bench/bench.sqlite`，可用 `--data` 或 `MEMORY_BENCH_DATA` 改；路径落在仓库内会直接报错。

## 快照格式（schemaVersion 1）

第一行为头部：`{"type":"snapshot","schemaVersion":1,"snapshotVersion","exportedAt","readOnly":true}`。之后每行一题：`{"type":"case","id","question","asOf","scopeLabel","context":[{id,phase,seq,occurredAt?,text}],"evidence":[{id,text,occurredAt,locator:{source,ref}}]}`。

- 有任何错误就整批不写入；报告只给行号、ID 和重复项（`case_id`、`question`、`evidence_text`、`existing_case`），不回显原文。
- 同一 `snapshotVersion` 内容不同会拒绝；内容相同则返回 `unchanged`。
- `eligible = occurredAt <= asOf`。晚于 asOf 的证据只用于理解意图，不能被标注引用，也不能作为金证据。

## 标注作业

- 每题两路，A 和 B。A 只看到问题和候选；B 看到同一组候选，外加前后文。输入由 `src/labeling/adapter.js` 的 `buildTask` 构造。
- 每次尝试都起一个新的 `node` 进程（`src/labeling/worker.js`），`env={}`，cwd 是用完即删的临时空目录。超时会 SIGKILL。
- provider 只能从注册表 `PROVIDERS` 里选，本轮只注册了 `synthetic`，CLI 不接受任意模块路径或凭据。合成 provider 支持 `scripts`、`failures`、`invalid`、`hang`、`delayMs` 几种配置，用来模拟固定输出、失败、非法输出、超时和延时。
- 输出经过 `validateLabel` 校验。结构不对、引用了候选以外的证据、引用了不可用（晚于 asOf）的证据，都算一次失败的尝试。每次尝试都追加写入 `label_attempts`。
- 已审核的题不会再写入模型结果。两路都成功后，`revision` 加 1，并计算 `disagreement`：verdict 不同，或 evidenceIds 集合不同，即为分歧。

## 审核 API（`/api/v1`）

`GET /cases`（默认 `filter=disagreement`）、`GET /cases/:id`、`PUT /cases/:id/review`、`GET /runs`，形状同合同。双路标注未完成的题不在 API 中出现。

| 情况 | 返回 |
|---|---|
| 同 requestId、同内容重试 | 200，返回当前 Case，不新增事件 |
| 同 requestId、不同内容 | 422 `IDEMPOTENCY_KEY_REUSED` |
| expectedRevision 过期 | 409 `REVISION_CONFLICT`，附带 `current` |
| 金证据不属于本题、晚于 asOf、重复，或与 decision 不符 | 422 `INVALID_GOLD_EVIDENCE` |
| 字段格式错误 | 400 `BAD_REQUEST` |
| 非 loopback Host、跨源 Origin | 403 |
| 写请求不是 JSON | 415 |
| 请求体超过 64KB | 413 |

每次成功写入都会追加一条 `review_events`。所有响应带 `Cache-Control: no-store`，同时设置 CSP、nosniff 和 no-referrer。监听地址只允许 `127.0.0.1`、`::1`、`localhost`，其它地址直接拒绝。

## 冻结与计分

- `freeze` 只收录已审核、decision 为 `answerable` 或 `unanswerable` 的题，并记录各题当时的 revision 和内容哈希。`label_attempts`、`review_events`、`frozen_*`、`runs`、`run_case_results` 由触发器禁止 UPDATE 和 DELETE。
- `export-queries` 只导出问题、asOf 和 scopeLabel，不含金证据，供待测检索器使用。`evaluate` 只读取检索器产出的 `{caseId, retrieved: id[], latencyMs}`，必须覆盖冻结集里的每一题，且只接受 ID，不接受原文。
- 计分口径见 `src/evaluate.js` 文件头：
  - Precision@K = 新命中的证据组数 / K；Recall@K = 命中组数 / 组数。两者对可回答题取平均。
  - 重复返回同一 ID，或命中已命中组的另一成员，都算重复，不计入 precision 和 recall，单独统计为 `duplicateRateAtK`（只在 CLI 输出，不进 HTTP 合同）。
  - 无证据误命中：不可回答题的 top-K 非空即算一次。
  - p95 延时用 nearest-rank 计算。
- `compare` 要求两次运行用同一冻结集、同一 K。它逐题比较 recall 的胜/负/平，给出精确双侧符号检验 p 值，以及不可回答题上的不一致误命中。

## 边界（本轮不做）

真实模型 provider 与凭据配置、远程访问与认证网关、生产导出与拉取、web UI（由 `../web` 负责）、离线手机统计同步、HTTP 侧的导入/标注/冻结/评估入口（目前只有 CLI）。
