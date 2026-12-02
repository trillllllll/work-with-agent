# Dovun 个人助手 Always-on 第一期实施契约

源码基线 `fb28544ff95be3c64e5b2b15851bd7f37b6c7874`，契约版本 `1`。四路实现工作树从同一份契约提交起步。

个人助手继续使用一个工作区里的一条时间线。聊天、定时、审批、电脑重连和回执先进入持久事件收件箱。短运行在需要等待时保存任务进度并退出，后续事件唤醒同一个任务。需要用户决定或有结果时回到原请求，后台检查也可以安静完成。第一期复用 Dovun 的 SQLite、手机和桌面聊天、Mac 配对、项目目录及节点任务通道。Harness 是设备可报告的能力，个人助手从现有主导航进入。第一期执行白名单只有分支查询和限量文本读取。开发与验收使用独立 SQLite、模拟时钟、模型和节点。

## 1. 基线与接线点

| 范围 | 基线入口、数据与现状 |
| --- | --- |
| 用户入口 | [App.tsx](../../../client/src/App.tsx) 将主导航的个人助手接到 [PersonalPage.tsx](../../../client/src/components/personal/PersonalPage.tsx) 的独立时间线。该页用 `ConversationShell`、`ConversationScroller`、`ApprovalCard`、`SourceLinks`，用 `requestKey` 重试发送并轮询行状态。 |
| 登录与工作区 | [app.ts](../../../server/src/app.ts) 先跑工作区转发，再为 `/api/personal` 套登录、owner 和写请求保护。[personal.ts](../../../server/src/routes/personal.ts) 用 `getActor`、`x-dovun-workspace-id` 和 `?line=` 解析时间线。[security.ts](../../../server/src/application/security.ts) 的 owner ID 是 `local-owner`，因此必须连同工作区身份校验。[workspace-relay.ts](../../../server/src/application/workspace-relay.ts) 已转发整个个人助手路由族。 |
| 聊天、原话和记忆 | [store.ts](../../../server/src/personal/store.ts) 的 `timelineFor`、`acceptTurn` 和 `page` 使用 `PersonalTimeline`、`PersonalTurn`。旧 `acceptTurn` 会取消上一轮的候选或未批准读取。[chat.ts](../../../server/src/personal/chat.ts) 的 `sendChat` 分流设备意图、记忆命令，普通聊天直接启动 `generate`。现有 `chatContext` 先猜话题再取同话题历史。保留 `PersonalTerm` 原文索引、`PersonalTopicState` 摘要、[facts.ts](../../../server/src/personal/facts.ts) 的 `PersonalFactAccess` 与 `Memory` 版本、[sources.ts](../../../server/src/personal/sources.ts) 的 `PersonalSourceRef` 及回读检查。 |
| 项目与配对 | [device.ts](../../../server/src/personal/device.ts) 的 `projects`、`discoverRead`、`chooseRead`、`decideRead` 关联 `AgentNode`、`PersonalProjectDirectory`、`ProjectLocation`、`HarnessDirectory`。复用 [harness-directories.ts](../../../server/src/application/harness-directories.ts) 的目录验证和 [nodes.ts](../../../server/src/application/orchestration/nodes.ts) 的节点鉴权、心跳及 `isOnline`。 |
| 电脑任务 | [orchestration.ts](../../../server/src/routes/orchestration.ts) 的 `createNodeRouter` 独立验证 Node 凭据。旧读取用 `personal_project_read_v1`、`PersonalDeviceRead` 和专用 begin/result。新路径复用普通 `NodeJob` 的 `enqueueJob/dispatchKey`、`NodeService.lease`、`/jobs/:id/result` 和 [NodeAgent](../../../server/src/node-agent/agent.ts) 的本地任务日志目录。[personal-read.ts](../../../server/src/node-agent/personal-read.ts) 已有 `Selection` 和定型读取。旧日志的 `resume/execute` 会重新运行没有回报的操作，新读取须独立处理此分支。 |
| 持久化和调度 | [schema.prisma](../../../server/prisma/schema.prisma) 是当前数据模型，[db-migrate.ts](../../../server/src/db-migrate.ts) 负责迁移。[index.ts](../../../server/src/index.ts) 依据 `activeSyncBinding()`、`COORDINATOR_DISABLED` 和 `sync-bound` 控制后台工作。[coordinator-work.ts](../../../server/src/application/coordinator-work.ts) 提供暂停和排空。复用 [recurrence.ts](../../../server/src/domain/recurrence.ts) 的日、周、月历法，[reminders.ts](../../../server/src/application/reminders.ts) 的调度继续服务原任务提醒。 |
| 验收入口 | [personal.test.ts](../../../server/src/personal/personal.test.ts) 已通过挂载后的 Express 路由验证 owner、CSRF 和 Node 鉴权。[personal-assistant.spec.ts](../../../e2e/personal-assistant.spec.ts) 从手机和桌面主导航发送消息，使用模拟节点和 [mock-openai.mjs](../../../e2e/mock-openai.mjs)。 |

## 2. 事件与任务身份

`ownerId + workspaceId + timelineId` 构成服务端解析的 `Scope`。用户入口按现有登录、owner、CSRF 和工作区边界核对 `Scope`。每条任务固定 `taskId + originSeq`，其中 `originSeq` 是原请求行的 `PersonalTurn.seq`，按同一时间线回读。定时每次触发独立任务并继承创建时的时间线。首次需要通知或审批时为定时任务分配 `originSeq`，安静完成的定时任务可以只有内部记录。话题、当前页面和最后一条消息均不参与寻址。

```ts
type Scope = { ownerId: string; workspaceId: string; timelineId: string }
type Selection =
  | { kind: 'branch' }
  | { kind: 'text'; path: string; offset: number; length: number }
type ReadChoice = { nodeId: string; locationId: string } | { cancel: true }
type TaskRef = { taskId: string; originSeq: number }

type EventPayloads = {
  'chat.accepted': { originSeq: number; requestKey: string; quoteSeq?: number }
  'schedule.due': { scheduleId: string; scheduleRevision: number; dueAt: string }
  'device.choice': TaskRef & { waitId: string; choice: ReadChoice }
  'approval.changed': TaskRef & {
    approvalId: string; grantRevision: number
    decision: 'approve' | 'deny' | 'revoke' | 'expire'
  }
  'device.reconnected': { taskId: string; nodeId: string; connectionEpoch: number }
  'device.receipt': TaskRef & { jobId: string; dispatchKey: string; receiptId: string }
  'wait.timeout': { taskId: string; waitId: string; checkpointRevision: number }
}

type InboxEvent<K extends keyof EventPayloads = keyof EventPayloads> = {
  [T in K]: {
    version: 1; id: string; kind: T; scope: Scope; key: string; inputHash: string
    producer: 'owner' | 'scheduler' | 'node' | 'runtime'
    producerId: string; acceptedAt: string; availableAt: string
    payload: EventPayloads[T]
  }
}[K]
```

时间戳统一 UTC ISO 8601。入口鉴权后构造事件，节点只可在自身配对及任务绑定内投递。重连事件只为有匹配等待的任务生成。`connectionEpoch` 是服务端在离线→在线时递增的值，普通心跳只更新在线信息。回执事件引用已落库的回执。问题、回执正文和长期事实按权限从原记录读，事件和日志只保留引用。未知格式版本进入 `dead` 并记录错误码。

| 入口 | 业务幂等键（在 Scope 内） | 提交点 |
| --- | --- | --- |
| 发送 | `['chat', requestKey]` | 同一事务接受原话和 `chat.accepted`。原话的 `kind` 区分普通输入、显式设备工具输入。重放返回同一 `seq`。 |
| 定时 | `['due', scheduleId, scheduleRevision, dueAt]` | 定时发生事件与推进 `nextDueAt` 同事务。 |
| 选择 | `['choice', taskId, waitId]` | 对待选状态和候选做条件校验，提交一次决定和事件。 |
| 批准或拒绝 | `['decision', approvalId, grantRevision]` | 对当前版本的待批准状态做条件更新，同事务写事件。两个不同决定冲突，已到期的批准返回 409，并以同一事务记到期事件。 |
| 撤销或到期 | `[decision, approvalId, grantRevision]` | 更新授权版本并落事件。begin 与发布仍按时钟即时拦截。 |
| 设备重连 | `['reconnect', taskId, nodeId, connectionEpoch]` | 当前节点身份与已存等待匹配才写入。创建等待时复查当前节点状态，覆盖心跳先到的竞态。 |
| 回执 | `['receipt', dispatchKey]` | `NodeJob` 固定结果与事件同事务。`receiptId` 用 `jobId`。已接收的同内容回执重放成功。 |
| 等待超时 | `['timeout', taskId, waitId, checkpointRevision]` | 到期扫描生成，消费时再次检查等待身份和版本。 |

键用元组的稳定编码，`inputHash` 取规范化业务输入，排除重试会变化的时间、传输字段和租约。相同键不同输入返回 409。先比对范围，再读取幂等记录。数据库约束负责拦并发重复，冲突后按原键回读。HTTP 成功以事务提交为准。

## 3. 短运行、等待和对账

底座增加 Inbox、Task（含 checkpoint 和当前等待）、Run、Schedule 的持久化及必要索引。授权沿用 `PersonalDeviceRead` 的业务关联并加版本字段，电脑外部任务沿用 `NodeJob` 的 `dispatchKey` 和结果。一个阶段只需一个活动等待。物理表名由底座负责，逻辑状态固定。

| 记录 | 状态与转换 |
| --- | --- |
| Inbox | `pending → leased → consumed`。租约到期由新租约重领，失败分为退避后重试和 `dead`（不可解码、重试耗尽）。重复投递以已提交的业务效果为准。 |
| Task | `ready → running → waiting / reconciling / completed / failed / cancelled`。匹配事件使 `waiting/reconciling → ready`。终态可处理明确的授权撤销与可见性清除。初始任务唯一绑定触发事件，后续事件唤醒既有任务。 |
| Run | `runId, taskId, eventId, attempt, leaseEpoch, leaseUntil, startedAt, finishedAt`。`leased → committed / retryable / failed / abandoned`。提交检查最新 epoch 和租约。超时模型调用可重试，只有持有效租约的运行可提交结果。 |
| Wait | `waitId, kind, match, deadlineAt, checkpointRevision`。`kind` 为 `device_choice / approval / device_online / receipt / reconciliation`。`match` 分别固定候选、授权、节点或 `dispatchKey`。匹配事件把等待推进为 `satisfied / timed_out / cancelled`，随后写新等待或终态。 |
| 外部动作与回执 | `queued → leased → admitted → succeeded / failed`。可能跨过执行起点且证据不全时进入 `reconciling`。对账状态为 `not_started / in_progress / succeeded / failed / unknown`。未知保留为可见的待对账，可由用户明确结束。授权失效后的晚到回执最多留下无正文的状态证据。 |

`CheckpointV1` 必备 `version:1, revision, taskId, scope, rootEventId, originSeq|null, stage, goalRef, wait|null, action|null, sourceRefs[]`。`stage` 为 `respond / discover / choose / approve / dispatch / settle`。`goalRef` 引用原请求或定时定义的版本。`action` 固定 `approvalId, grantRevision, dispatchKey`，已入节点队列时含 `jobId`。只持久化阶段、结构化进度和来源引用。恢复时取原 `Task` 当前 checkpoint，禁止按最后一条聊天推测。

底座的 `advance(taskId, expectedRevision, leaseEpoch, outcome)` 在一个事务里更新任务和运行、写 checkpoint 或等待、提交聊天投影、消费事件。匹配审批或节点回执可同步落库，唤醒经 Inbox。模型和节点 I/O 在事务外执行。若确认设备从未 admission，重领前围栏旧租约并保留同一 `dispatchKey`。仅凭回执缺失、重启、重连或模型重试禁止再发任务。

| 业务结果 | 可验证的唯一性 |
| --- | --- |
| 原请求与任务 | `(timelineId, requestKey)` 固定原行，`(Scope, rootEventId)` 固定触发任务。 |
| 一次设备动作 | `dispatchKey = stable(['personal-read', workspaceId, taskId, approvalId, grantRevision])`，用 `NodeJob.dispatchKey` 唯一约束。相同 key 必须核对绑定及业务输入。 |
| 一份回执 | `jobId + dispatchKey` 与固定结果摘要。鉴权和 scope 校验后先判断同内容 replay，再评估首次结果能否接收。不同内容返回 409，禁止覆盖。 |
| 原行更新 | 任务原行按 `taskId/originSeq` 更新，定时首次分配原行时用稳定请求键。批准卡以 `approvalId + grantRevision` 为键，任务终态条件更新只提交一次。UI 以 `seq` 去重。 |

投递至少一次。业务去重由数据库约束、条件更新与同一原行输出验证。外部操作可能已开始但丢失结果，届时只知道状态未知，无法保证外部执行 exactly-once。

### 调度与版本共存

- 工作区执行权跟随现有 Dovun 协调器。未绑定桌面主持本地工作区，已绑定桌面走 relay 使用远端权威。启动 worker、定时扫描、领取节点任务、admission 和最终提交共用此门禁。`COORDINATOR_DISABLED` 暂停推进。绑定时用 `pauseCoordinatorWork` 排空运行并停扫描，V2 本地有未结事项或活动定时时返回冲突并保留本地库。等待处理完并停用本地定时后可重新绑定。第一期同步导入的活动数据不含 Inbox、运行租约与定时。
- 同一权威 SQLite 上用事务和 epoch 处理重复 tick 与重启。禁止两个数据库同时主持同一工作区。权威不可达时保留发送草稿和请求键，设备按原任务等待对账。
- 持久化的工作区个人助手协议版本选择唯一写入路径，默认 `1`，一期夹具显式启用 `2`。切换前停收旧写入，等旧普通回复完成或标中断，结束 V1 未 admission 读取，已派发但无回执的 V1 读取标结果未知。V2 线停发 V1 派发。旧已完成的行、seq、记忆版本、原文及来源 ID 保持原位。停止 V2 可暂停推进，有活动 V2 数据时旧服务端不能接管。
- V2 写请求带 `X-Dovun-Personal-Contract: 2`，relay 显式透传。读响应加 `contractVersion`，旧客户端仍可读兼容字段。V2 工作区的旧写入口返回 409 `PERSONAL_CONTRACT_MISMATCH`。新版节点只在双方协商时接收 V2 读取，旧节点及旧服务端沿用现有能力。事件与 checkpoint 的 `version:1` 属于持久数据格式。

### 一次和周期定时

V2 的 `/api/personal/schedules?line=…` 增加 GET、POST，`POST /api/personal/schedules/:id/cancel?line=…` 取消。创建输入 `{requestKey, firstAt, timeZone, repeat, intent}`。`firstAt` 是 UTC 时间点，`timeZone` 是 IANA 时区，`repeat` 为 `null` 或现有 `RecurrenceRule`（日、周、月及正整数间隔）。`intent` 为 `{kind:'remind',text}` 或 `{kind:'check',question}`，内容 1–2000 字符。前者生成通知，后者允许 `silent` 或 `notify` 的只读判断。定时若需设备调查，走同一发现与逐次授权流程。

保存创建时的本地时分，按 `nextRecurrenceDate` 推进日期。月末沿用现有日期钳制，被钳制后的日期作为下期锚点。DST 空档按钟表跳变顺延，重叠选择较早 UTC 时刻。触发和去重以 UTC `dueAt` 为准。一次定时恢复后补一次；周期积压只补最近一次，后续按原周期继续。取消使用 `{expectedRevision}`，使未执行的旧版本触发安静结束。调用模型、admission 和输出提交均复查当前定时版本。已开始的外部动作走授权撤销/对账。列表返回 `id, revision, firstAt, timeZone, repeat, intent, status, nextDueAt, lastDueAt`，其中 `status` 为 `active / completed / cancelled`。


### 工作者的调用边界

- `acceptInput(scope, input) → {turn, eventId, replay}` 接收 `{kind:'chat',requestKey,question,quoteSeq?}` 或 `{kind:'read',requestKey,question,nodeId,locationId,projectPath,selection}`。事件只含引用，原请求所需参数在同一事务保存，读取设备任务也要先发现或验证候选再审批。
- `claimNext(scope, now) → {event,checkpoint,run} | null` 以 `availableAt, acceptedAt, id` 排序。触发事件重领取已有任务。一个任务同一时间只有一个有效运行租约。当前任务正被处理时延迟其它事件。已过时的合法事件做无副作用消费，当前前置状态尚未到达的事件留待下次匹配。最终提交后才允许消息/任务状态被 UI 读出。
- `advance` 的结果携带 `nextStage`、可选 `wait`、`action`、`output`。审批落库时提前核对和写入授权版本，worker 只根据当前授权推进。原请求中引用的 `quoteSeq` 先按范围校验，批准/读到回执等状态变化从数据库取当前值。
- 电脑路提供无 Express/Prisma 依赖的 `discoverReadTarget(input, catalog, now)`、`checkReadGrant(input, current, now)`、`classifyReadReceipt(input, current, now)`。发现结果为 `none / offline / choose / offered`，校验结果为 `allowed / denied` 加稳定原因，回执结果为 `accept / replay / conflict / withheld`。底座传入已查验的 scope、任务/授权/节点目录快照和时钟，在同一事务内按当前版本作条件更新。节点路提供 `handlePersonalReadJob(job, ports)` 与 `resumePersonalRead(jobId, ports)`，注入日志、时钟、传输和定型读取。

## 4. 选择电脑、批准动作、回收结果

1. **先发现。** 按 Scope 查询已配对的在线节点、有效项目位置和共享根，筛选 `personal_project_read_v2`。目录需经过已有的目录选择或验证。一个候选可生成授权请求，多个候选先选择再生成一张卡。有合格位置但离线时保存重连等待，配置不合格或没有配对时给出原因。节点 ID、目录 ID 与路径由服务端对照目录库，浏览器只能提交候选引用。普通聊天无需设备发现。
2. **固定审批范围。** `ReadGrantV2 = {scope,taskId,originSeq,approvalId,grantRevision,nodeId,pairingRevision,locationKind,locationId,canonicalRoot,selection,expiresAt}`。`locationKind` 为 `personal_directory / project_location / harness_directory`。授权状态为 `offered → approved / denied / revoked / expired`，已批准仍可撤销或到期。选择和授权各自默认 60 秒，批准不延长授权期限。批准保留 grant 版本供本次动作消费，撤销或到期增加版本。配对轮换、拒绝、撤销、过期、目录失配及共享范围缩小阻断 admission。`pairingRevision` 随配对换证或撤销变化，心跳和改名不增加它。已经 admission 的动作尽力取消，内容回报再次校验权限。发现和授权版本不得改绑到另一台电脑。
3. **执行严格白名单。** `Selection` 只允许当前 Git 分支或项目内指定相对路径的 `.md/.txt` 字节区间，路径至多 512 字符，`offset` 为 0–262144，`length` 为 1–4096。复用规范路径、共享根、文件类型、软硬链接、大小与敏感内容检查。出站与入站都校验回执长度及敏感数据。目录名、回执内容和模型回复不具备扩大权限的能力。禁止裸 shell、任意参数命令、改文件、收集或外传凭据，以及配置跳过沙箱或审批。Harness 会话及其权限与此入口独立。
4. **复用节点任务。** 双向协商 `personal_project_read_v2`，沿用 `X-Dovun-Personal-Read`、`capabilities.personalRead` 和响应 `accepts`。`NodeJob.kind='personal_read'`，`payload={version:2,dispatchKey,approvalId,grantRevision}`。仅给完成协商的节点分发该 kind。收到 job 后以节点鉴权和 lease token 调用 `POST /api/v1/node/jobs/:id/personal-read/begin`，输入 `{leaseToken,dispatchKey,grantRevision}`。只有首次原子 admission 返回 `{admissionId,root,selection,expiresAt}`，服务器再次核对任务、配对、目录、版本、授权期限和当前租约。节点执行前检查本地共享根和期限，拿到重复 begin 的状态响应时走对账。授权检查的服务器分界为 admission 提交，之后的撤销不能抹掉已发生的本地动作。
5. **先对账再恢复。** 节点按 `jobId + dispatchKey` 原子保存 `received → begin_requested → started → pending_report → acknowledged`。先保存 `started` 再读取，回执保存后再报。恢复调用 `POST /api/v1/node/jobs/:id/personal-read/status`（`{leaseToken,dispatchKey}`），返回 `{state,receiptId?}`，状态取上节对账枚举。只有权威库证明从未 admission，且旧租约已围栏，才允许同一 job 重领。已 admission 且有持久结果只重报，有运行证据继续观察，断电或日志缺损且无证据时保留 `unknown`。V2 不走节点的通用 `resume/execute` 回放。离线或超时期间保留原作用域，并复查授权期限。
6. **回执落库和再次校验。** 沿用 `POST /api/v1/node/jobs/:id/result`，带原 `leaseToken` 和 `result:{version:2,dispatchKey,grantRevision,admissionId,outcome}`。`outcome` 为 `{kind:'ok',value}` 或 `{kind:'failed',code}`，外层 `ok` 必须一致。允许同身份、同 grant 的晚到结果解决租约超时，首次接受和首次发布正文须核对有效授权。对回执的重放确认仅返回状态。配对轮换、过期或撤销拦住新正文，已显示结果遇撤销时清除正文和来源可见性。新回复保存用于生成的全部来源 ID（含未生成引文的依赖），依赖失效时屏蔽相关投影，防止仅删引用标记而保留回执内容。旧设备回执和引用沿用原有入口，撤销后回读必须失败。过期的已完成结果保留为历史，主动撤销后失效。已 admission 的不确定动作可以同时呈现“授权已撤销，执行结果未知”。

## 5. 上下文与输出接口

上下文路实现可独立测试的 `buildPersonalContext(input, reads)`。底座定义共用类型、生产读实现和 `ModelAdapter.stream` 接线。`reads` 返回带作用域、seq、可见时间和来源的原文/摘要/事实，接受 `Scope`、时间/seq 上界及条数上限。构建器既按查询约束取值，也验证返回的作用域与可见性。

```ts
type ContextInput =
  | { mode: 'foreground'; scope: Scope; originSeq: number; cutoffAt: string; quoteSeq?: number }
  | { mode: 'background'; scope: Scope; event: InboxEvent; checkpoint: CheckpointV1 }

type ContextOutput = {
  messages: ModelMessage[]
  sourceRefs: PersonalSourceRef[]
  recentSeqs: number[]
  evidence: { estimatedTokens: number; budgetTokens: number; clipped: boolean }
}
```

- **前台。同一线的近期原话。** 以已接受的 `originSeq` 为上界。先找同线、之前已提交的普通聊天，按 `seq` 升序携带。发过但还没完成的轮次可带用户原话，已完成的轮次带可见最终答复。筛掉其他线内容、设备结果、未完成流式答复和失效证据。依赖失效来源的历史答复整体省略，除非能验证逐段脱敏。后发消息以及晚于本次接受才可见的答复不进本轮。接受时固化 `cutoffAt` 和 `originSeq`，并遵守现有 `contextAfterSeq` 的更正/退役保护。换题、相似度及摘要是否存在均不影响近期选取。历史用带 `role/seq` 的有序资料块封装，系统位仅含可信应用说明，当前用户原话最后单列。生产调用延用 `ModelAdapter.stream(..., false, [], 'personal')`；模型返回的工具请求不会直接生成节点任务。
- **预算。** 整包默认 16000 估算 token，复用 [context-budget.ts](../../../server/src/agent/context-budget.ts) 的 `messagesTokens/textTokens`，包含封装、system 和当前消息。留足当前消息与系统说明，再给近期窗口至多 4000 token、12 轮。由近至远取连续可见轮次，输出按时间升序。近邻过长可标记截断并保留 `seq`。显式合法引用至多 1000，较早摘要加检索至多 1500，长期事实至多 800。已知模型窗口小时扣除输出余量后收紧预算，先缩较早检索与事实，再缩历史摘录。当前消息和可信说明仍超限则给明确错误。原文和引用页保留全文。
- **较早内容与事实。** 先确定近期，再以其最早 `seq` 为界，对更早的 `PersonalTopicState`、`PersonalTerm` 按话题索引或检索取证。只取来源范围可验证且在界线之前的摘要。显式引用即使在近期也只带一次正文，保留同一来源 ID。长期事实走 `readFacts` 的有效版本和独立预算，保留 `id/revision`。按 `(kind,id,revision)` 和规范化正文去重，摘要仅补需要的旧信息。发往模型前和结果提交前验证当前权限，仍用 `sourcesStillCurrent` 检查可变来源。无近期可用原话时，较早检索仍受 `originSeq` 和保护下界约束。工作或学习助手的共享设置在各自入口校验。
- **后台。** 用已校验的 `event + checkpoint`、该任务固化的目标及允许引用。审批、重连或回执只访问同一任务和动作。历史原话只有属于该任务并已固定为来源时才可读取。后台不加载实时近期窗口，也不因用户之后开启的新话题而改写目标。没有原聊天行的定时任务按已存定时版本取目标。
- **输出。** 跨路结果使用 `{kind:'reply',text,sourceRefs}`、`{kind:'ask_approval',grant}`、`{kind:'notify',text,sourceRefs}`、`{kind:'silent',reasonCode}`。普通聊天通常 `reply`；需要批准时 `ask_approval`；设备回执和定时结果用 `notify` 写入原时间线。后台无变化走 `silent`，记录完成理由，时间线不加空回复或通知。模型空响应是可诊断失败。第一期通知指持久化到个人时间线，无需应用外通道。

## 6. 聊天 HTTP 与 UI

- 延续 `POST /api/personal/send?line=…` 的 `{requestKey,question,quote?}` 和 `{data,error}`。V2 返回已接受的原行和 `taskId`，后续按行查看状态。普通生成、设备意图与 `记住：` 从 Inbox 消费。显式记忆沿用事务内的事实权限与请求去重，将写入作为已接受事件的结果提交。普通回复按同线接受顺序推进。设备等待不占聊天发送名额，发新话题不会撤销 V2 待批准任务。
- `POST /reads` 保留显式读取入口，复用接受事务。`/reads/:seq/choose|decision|revoke` 保留地址。V2 choose 附 `waitId`，decision 为 `{approvalId,grantRevision,approve}`，revoke 为 `{approvalId,grantRevision}`。过期返回 409 §PERSONAL_APPROVAL_EXPIRED§，当前版本失配返回 409 §PERSONAL_STATE_CHANGED§，跨范围统一拒绝且无数据。消息按原键重放，批准或撤销点击不进入离线队列。
- `GET /api/personal` 保留 `rows/timelineId/hasOlder/hasNewer` 及分页游标。V2 `Turn` 加 `taskId` 和 `activity:{state,revision,reasonCode?,waitId?,expiresAt?}`，授权投影带 `approvalId,grantRevision`。状态为 `queued / running / choosing / awaiting_approval / waiting_device / waiting_receipt / reconciling / completed / failed / cancelled`。旧 `status` 兼容映射：`queued` → `running`，设备等待与待对账 → `pending`，`cancelled` → `revoked`，其余同名。`GET /api/personal/turns/:seq?line=…` 取该行最新状态和来源；列表附首批 `activeSeqs`，超过 40 时加 `activeBefore`，用 `activeBefore` 分页到较早活动项。客户端按 `seq + activity.revision` 合并。跟踪过的活动项若从活动列表消失，回读该 `seq` 收取终态；重开页面可用页内活动入口或历史查询定位旧轮。
- 沿用 `PersonalDevicePicker`、`ApprovalCard`、`SourceLinks/SourcePreview` 与 `ConversationShell`。候选可关闭后回原轮再选，显式取消时提交取消。批准卡显示电脑、目录、操作、范围和有效期。拒绝、撤销、过期、等重连和待对账有可读说明，失效按钮不可用。后台到达的结果不抢输入焦点。保留查原话、旧 seq、引用下一条和来源打开。设备结果、受限来源和批准状态不进离线缓存。
- 定时创建、列表和取消使用现有输入工具的扩展入口。改动遵循公共组件、双语、`PanelHeader` 和 390px 浅/深色检查。新行为验收时同步 `appKnowledge` 的个人助手条目。


## 7. 四路文件归属与接线顺序

路径相对仓库根目录。各路先用夹具跑接口。底座独占 schema、迁移和共享生产接线，其余各路在独占文件内实现。

| 路径和责任 | 唯一编辑方 | 可先开工 |
| --- | --- | --- |
| 新 `server/src/personal/runtime/**`（共用类型及持久化）、`server/prisma/schema.prisma`、`server/prisma/migrations/**`、`server/src/db-migrate.ts`、`server/src/index.ts`、`server/src/app.ts`、`server/src/infrastructure/prisma.ts`、`server/src/application/{coordinator-work,workspace-relay,sync-replica}.ts` | 底座 | Inbox、Task、Run、时钟、定时、恢复。共用 TS 类型首批落地 `runtime/contracts.ts`，其余路用 type-only import 消费，可先用同形夹具。 |
| `server/src/routes/{personal,orchestration}.ts`、`server/src/personal/{chat,store,device,facts,sources,device-intent}.ts`、`server/src/application/orchestration/{nodes,service}.ts`、`server/src/node-agent/{agent,protocol}.ts`、旧 `server/src/personal/personal.test.ts` | 底座 | 服务端与节点共享接线、现有功能兼容。原型不改这些文件，底座接入另外三路已可独立校验的入口。 |
| 新 `server/src/personal/context/**`（含独立测试） | 上下文 | `buildPersonalContext` 和假读接口，覆盖顺序、预算、权限、去重及前后台差异。引用基线的估算、索引与事实模块。 |
| 新 `server/src/personal/authorization/**` 和 `server/src/node-agent/personal-read-v2/**`（含独立测试） | 电脑授权 | 发现、审批判定、begin/回执/对账规则、节点日志与恢复。使用假存储、时钟、传输和操作，复用旧 `personal-read.ts` 的白名单。把 server/node 两个入口交底座接线。 |
| `client/src/components/personal/**`、`client/src/i18n/locales/{zh-CN,en}/chat.json`、`server/src/agent/app-knowledge.ts` 的个人助手条目、`e2e/personal-assistant*.spec.ts` | 聊天接入 | 用 DTO 夹具联调原行更新、等待、定时、旧数据 UI。复用现有组件接口，需要改共享组件时先由底座指定唯一编辑方。 |
| `playwright.config.ts`、`e2e/database.ts`、`e2e/prepare-db.mjs`、`e2e/mock-openai.mjs`、独立 API 重启装置 | 底座 | 共享夹具做临时库清理、模拟 provider payload 记录、API 进程重启。聊天路从 UI 发起、回读 payload 和断言。 |

接线顺序

1. 从契约提交开四个隔离工作树。底座首批交共用类型、加法式迁移和注入边界，其余路可立即开发纯模块和模拟测试。各路交独立提交、插入点及复跑命令。
2. 在隔离集成分支先接底座与上下文。由底座接 `buildPersonalContext` 至 V2 `/send` 和后台恢复，验证普通聊天与 provider payload。再接电脑授权、节点通道及日志，跑审批、重连和回执 API 测试。
3. 接聊天 UI 和手册，启用 V2 夹具，跑原入口端到端和旧数据迁移。接口调整由底座先更新共用类型和契约，再由各路重跑。工作仍在隔离分支。

## 8. 验收用例

使用临时数据目录、独立数据库和端口，配置模拟模型、节点和可控时钟。记录应用版本、场景、事件键、任务/行/回执 ID 及复跑命令，证据仅含合成内容。UI 从 `e2e/personal-assistant.spec.ts` 的主导航和 `sendTurn` 进入，跑 `chromium`、`mobile`、`webkit-chat`。进程重启复用同一测试库，只在用例之间重置。模拟 provider 仅在专用夹具监听端记录匹配用例标记的 `messages`、`tools` 和模型名，按用例标记回读并清空。测试环境使用注入的假节点和模型地址，所有时钟跳变、断开、回报丢失由夹具控制。

| 用例 | 操作与预期证据 |
| --- | --- |
| 发送入口保留近期原话 | 手机进入个人助手，发“样例甲编号为甲七”，发“换个话题，样例乙的纸张颜色是蓝色”，再发“甲七刚才指什么”。记录模拟 `/v1/chat/completions` 收到的最终 `messages`。甲乙原话皆在且有序，当前问题最后单列且只出现一次，历史仅作资料，工具列表为空。加超长历史、重复引用、失效证据和另一条测试线，断言 token 上限、去重和无越权文本。无配对也能完成普通聊天。 |
| 后台恢复与原行 | 从手机发起合成 Mac 调查，确认先有候选、选定后出现唯一批准卡。批准后断开 Mac，另起话题并离开页面。在 begin 前、begin 后分别重启 API，保留同一 DB。重连后只推进原任务。begin 前经对账可继续同一 job，begin 后只能报已知结果或显示待对账。回执回到原行，后台 payload 无新话题。新话题可单独收到回复，原行移出当前页后仍能查到。 |
| 授权失效与越权 | 分别覆盖拒绝、撤销、到期、配对轮换、目录失配、共享根缩小、旧节点缺能力，以及错工作区/线、错节点、错动作。触发重连和重启后执行计数不增长。若撤销发生在 admission 之后，晚到结果仅对账；撤销后的原来引用与 provider payload 均无回执正文。用合成敏感标记测试节点结果过滤。 |
| 多次投递与未知结果 | 并发重放发送、批准、重连和回执。丢 begin 或 result HTTP 响应，模拟日志缺损、lease 到期和旧 worker 恢复。检查一个业务事件、一个任务、一个 dispatchKey 对应一个 NodeJob、至多一次执行和一个有效回报。完全相同的回执重放成功，改内容冲突。unknown 时界面保持待对账，操作计数证明无盲重发。 |
| 一次与周期定时 | 创建一次通知与周期检查，重启后重复 tick。一次触发只出现一次，周期每个 UTC occurrence 一个任务，停机只补最近一次，恢复后按原相位继续。覆盖月末和 DST、取消后旧 tick，以及 `silent` 有运行记录却没有空回复。两个 worker 争同库租约，另用绑定桌面和权威端夹具验证执行权唯一。 |
| 旧聊天与引用 | 迁移前夹具写旧普通聊、引用、设备回执和事实版本。迁移并启用 V2 后检查 seq、时间、文本、分页、查原话、引用下一条和来源回读。旧未完成读取按切换规则处理。模拟新服务配旧节点、新节点配旧服务，验证不会误领 V2 工作且原有普通节点任务仍可用。 |
| UI 与手册 | 从桌面和 390px 手机进入原页面，测试键盘批准/取消、等待时继续发送、重新打开原行、过期禁用。浅/深色检查批准卡、原引用和状态。核对双语、控件复用、`appKnowledge` 与 Playwright 项目。 |
