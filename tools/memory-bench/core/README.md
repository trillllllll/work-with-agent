# memory-bench core

离线评测台核心：NDJSON 快照导入、SQLite、双路标注作业、人审 API、冻结题集、检索计分。合同见 `../DESIGN.md`（本目录不改它）。只用 Node 22.13+ 内建模块（`node:sqlite`、`node:http`、`node:child_process`），无依赖、无网络、无 telemetry。

## 操作

```sh
cd tools/memory-bench/core
npm test                          # = npm run smoke && npm run test:pipeline
npm run smoke                     # 全链路离线自检：临时库，用完即删
npm run test:pipeline             # 合成 Dovun SQLite + 仿真 Claude CLI 的端到端自检（不联网，不碰真实 CLI）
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
- provider 只能是注册表 `PROVIDERS` 里的 `synthetic`，或下文单独开关的 `claude-code`；CLI 不接受任意模块路径。合成 provider 支持 `scripts`、`failures`、`invalid`、`hang`、`delayMs` 几种配置，用来模拟固定输出、失败、非法输出、超时和延时。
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

## 真实数据链路（Dovun 快照 → 出题 → 标注 → 当前检索基线）

### 只读出题 `dovun-export`

- 输入只能是调用者显式给的 Dovun SQLite **副本**。路径落在 `~/Library/Application Support/dovun` 或 `DOVUN_DATA_DIR` 下会报 `LIVE_DATA_REFUSED`；旁边有 `-wal`/`-journal` 说明不是一致备份，报 `SNAPSHOT_NOT_CONSISTENT`。工具先记录输入的 sha256，再复制到私有临时目录、以 `query_only` 打开副本，原文件不被修改，也不会生成 `-shm`。
- 一题 = 一条已完成的用户消息，且有对应的 `agent_runs.context_json`。asOf = 消息 `created_at`；scopeLabel = `dovun:<身份>:inbox` 或 `dovun:<身份>:topic:<清单 ID>`，规则同 `assemble.ts`：scope 为 all/inbox 或清空上下文时只有收集箱；`study` 身份不走记忆召回，整题排除。
- 候选池 = 该 asOf、该范围内全部 active 记忆（按 `MemoryVersion` 重建当时版本），不经过当前检索排序，所以标注不继承基线的偏差。证据 locator 为 `dovun:Memory` / `<记忆 ID>@r<修订号>`。
- 排除：tool/system 消息、工具调用内容、空消息、内部标记（`<system-reminder>` 等）、像凭据的文本（上下文里单条丢弃；候选里出现则整题排除并列出记忆 ID）、带附件的题（默认）、asOf 状态无法确定的题（缺历史行且之后改过，默认排除）、候选池超过 `--max-candidates` 的题。
- 前后文：前 N 条、后 N 条用户/助手消息。后文只用于理解意图，标注规则禁止当证据。
- `--preview` 只输出计数、ID、长度和排除原因，不含原文。`--limit` 默认 50、上限 500，按时间从早到晚截取。`--out` 只能写仓库外的新文件（权限 600，不覆盖）。

### Claude Code 标注（可选，默认拒绝外发）

`label --provider claude-code` 必须同时给：`--allow-external-send`、`--claude-cli <绝对路径>`、`--claude-cli-sha256 <hex>`、`--model <id>`。缺任何一项、哈希不符、文件对所有人可写、`--pass-env` 不在白名单（只允许 `ANTHROPIC_API_KEY`、`CLAUDE_CODE_OAUTH_TOKEN`），都在启动任何进程前报 `EXTERNAL_SEND_REFUSED`。

每题每路每次尝试（含重试）都是一个新进程：

- 参数固定带 `--print --output-format json --no-session-persistence --tools "" --strict-mcp-config --mcp-config '{"mcpServers":{}}' --setting-sources "" --disable-slash-commands`，外加 `--model`、`--system-prompt`、`--json-schema`；从不 `--resume`/`--continue`。
- cwd 和 HOME 都是一个新建的空临时目录，用完即删，看不到 `~/.claude` 的设置、记忆、技能、MCP 和历史会话。环境变量重建，只带 PATH、临时目录、关 telemetry 的开关和白名单里的凭据名。
- 题目只经 stdin 传入，只含本路任务（A 路无上下文），不含题 ID。stderr 不收集，防止原文进库。
- 结果按 `validateLabel` 校验；超时、并发、重试与 synthetic 相同。`provider` 记为 `claude-code@<model>+cli.<sha 前 12 位>`。

自检用 `fixtures/fake-claude-cli.mjs` 仿真 CLI：它记录每次调用看到的参数、环境变量名、cwd/HOME 和输入，缺隔离参数就拒绝运行。测试据此验证隔离、错误、超时、重试和拒绝外发，从不调用真实 CLI。

### 当前检索基线 `dovun-baseline`

- 输入：同一个 Dovun 副本 + `export-queries` 的输出。查询行只能有 `datasetVersion/caseId/question/asOf/scopeLabel`，带金证据、decision 或任何其它字段都报 `GOLD_INPUT_REFUSED`。
- 逻辑：`src/dovun/recall.js` 逐行移植 `server/src/application/memory-recall.ts` 的 `buildMemoryContext` 选择（核心约束 → 寒暄跳过 → 全部放得下 → 排序/0.2 下限/Top 5/预算 → 标题索引）。每次运行前 `parity.js` 核对常量、停用词、正则、索引头和逻辑锚点行，任何漂移报 `RETRIEVER_DRIFT` 拒绝运行。
- 输出：`retrieved` = 召回正文的 ID（按相关度）加核心约束 ID，即实际注入正文的记忆；只出现在标题索引里的 ID 单列在 `indexIds`，不算检索结果。另有 `latencyMs`、`skipped`、候选数。`<out>.meta.json` 记录检索器版本 `dovun-recall@port1+src.<源码哈希>`、快照 sha256、冻结集版本和等价范围。
- `evaluate` 会把 top-K 和该题标注时的候选池比对：池外或晚于 asOf 的 ID 不丢弃，照常算未命中，并写入 `run_pool_findings`、在输出的 `poolCheck` 里列出；加 `--strict-pool` 则直接报 `OUT_OF_POOL`。

**等价范围**：离线等价，指同一快照、同一 asOf 状态下与生产选出相同的记忆 ID，**不是线上实测**。不覆盖：没有历史行的记忆的 asOf 状态（默认整题拒绝）；生产读库与消息时间之间几毫秒内的写入；注入文本、提示词其它部分、模型行为和 `memory_read` 工具调用；真实延时（`latencyMs` 只是本进程内的选择耗时）；Node 与生产运行时 `Intl.Segmenter`/NFKC 的差异。

### 真实试跑前需要你决定的事

1. **快照**：在 Dovun 退出或空闲时做一致副本，放在仓库外，例如 `sqlite3 "$HOME/Library/Application Support/dovun/<库文件>" ".backup /secure/dir/dovun-copy.db"`。不要直接复制正在写的文件。
2. **出题范围**：身份（默认 `work`）、清单（`--topic <id>` 或 `inbox`）、时间窗（`--since/--until`）、题数上限、前后文条数、是否 `--include-attachments`、是否 `--allow-incomplete-history`。先跑 `--preview` 看计数和排除原因，确认后再 `--out`。
3. **是否外发**：Claude Code 标注会把题目和候选原文发给 Anthropic。不外发就只用人工审核或 synthetic。外发时确定：
   - CLI 路径：`realpath "$(which claude)"`；哈希：`shasum -a 256 "$(realpath "$(which claude)")"`。CLI 升级后哈希会变，需要重新确认。
   - 先用 `claude --help` 核对上面的隔离参数在已装版本上都存在（参数名按编写时的文档；未知参数会让 CLI 在发请求前退出，标注记为失败）。
   - 模型 ID（`--model`）和凭据变量（`--pass-env ANTHROPIC_API_KEY` 或 `CLAUDE_CODE_OAUTH_TOKEN`）。
   - 并发、超时、重试次数（每次重试都是一次新的外发）。
4. **评测参数**：K（基线建议 5，与生产 RECALL_TOP_K 一致）；是否 `--strict-pool`。
5. **数据存放**：bench 库、导出、查询、结果都放仓库外（工具会拒绝写进仓库），用完自行删除。

示例（路径换成你自己的仓库外目录）：

```sh
D=/secure/dir
npm run cli -- dovun-export --dovun-snapshot $D/dovun-copy.db --preview --limit 30
npm run cli -- dovun-export --dovun-snapshot $D/dovun-copy.db --out $D/snap.ndjson --limit 30
npm run cli -- --data $D/bench.sqlite import $D/snap.ndjson
npm run cli -- --data $D/bench.sqlite label --provider claude-code --allow-external-send \
  --claude-cli "$(realpath "$(which claude)")" --claude-cli-sha256 <hex> --model <模型 ID> \
  --pass-env ANTHROPIC_API_KEY --concurrency 2 --timeout-ms 120000 --max-attempts 2
npm run serve -- --data $D/bench.sqlite          # 人工审核
npm run cli -- --data $D/bench.sqlite freeze
npm run cli -- --data $D/bench.sqlite export-queries --dataset <版本> > $D/queries.ndjson
npm run cli -- dovun-baseline --dovun-snapshot $D/dovun-copy.db --queries $D/queries.ndjson --out $D/base.ndjson
npm run cli -- --data $D/bench.sqlite evaluate --dataset <版本> --retriever "$(node -p "require('$D/base.ndjson.meta.json').retriever")" --k 5 --results $D/base.ndjson
```

## 边界（本轮不做）

远程访问与认证网关、从生产拉取数据（只接受本地副本）、web UI（由 `../web` 负责）、离线手机统计同步、HTTP 侧的导入/标注/冻结/评估入口（目前只有 CLI）、线上检索实测。
