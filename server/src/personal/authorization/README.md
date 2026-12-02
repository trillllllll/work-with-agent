# 个人助手 V2 电脑读取接线

## 底座调用

服务端从 `personal/authorization/index.ts` 导入纯函数。传入已鉴权的 `Scope`、当前事务快照和 UTC 时钟。任务快照的 `canAct` 由底座核对协调器、定时版本和当前 checkpoint 的动作后设置。回执核对和历史回读仍需提供原任务的身份字段。

- **发现与授权。** `discoverReadTarget(input, catalog, now)` 读取已校验的项目位置和已协商的节点快照。显式请求的 `projectPath` 只参与相等校验。把候选和选定操作持久化到当前等待。选取时用 `chooseReadTarget(input, wait, now)` 验证原任务和等待。重连时取原等待的候选，仅读取已匹配节点的当前快照。调用 `offerReadGrant(input, catalog, now)` 生成 60 秒授权。目录验证沿用项目和 Harness 目录验证，节点在线期限沿用 `isOnline` 的时限。
- **决定与调度。** `decideReadGrant(input, currentRecord, now)` 返回条件更新所需的新授权记录。若返回 `GRANT_EXPIRED` 并带新记录，同事务保存到期记录和事件，返回 `PERSONAL_APPROVAL_EXPIRED`。决定重放、事件去重和版本条件由底座处理。入队前调用 `checkReadGrant(grant, authorization, now)`，用 `personalReadJobPayload(grant)` 生成 `kind: 'personal_read'` 的 V2 payload。重复入队时用 `sameReadJobBinding` 校验原任务和完整授权。保留原版本的绑定，以便授权版本前进后还能对账。
- **协商与执行许可。** 在 `X-Dovun-Personal-Read`、`capabilities.personalRead` 和响应 `accepts` 完成 `personal_project_read_v2` 的双向协商之后提供 V2 工作。节点鉴权后调用 `authorizeReadBegin({ actor, jobId, leaseToken, dispatchKey, grantRevision }, current, now, admissionId)`。按当前租约、授权和未执行条件原子保存 `admission`，事务提交后返回 `response`。返回 `status` 时只有状态。节点鉴权必须从真实配对记录取配对版本，租约凭据存于受保护的任务状态中。
- **对账。** `getReadStatus({ actor, jobId, leaseToken, dispatchKey }, current)` 只回状态及可能存在的回执 ID。单凭心跳或有效租约不能把 `running` 设为真。仅当 `canRequeueReadJob(current, now)` 通过，且事务围栏旧租约后，才重领同一 job 和 dispatchKey。已有 admission 的任务保留原 lease token 的认证能力，用于状态查询和晚到回执。
- **接收结果。** V2 `/jobs/:id/result` 先走 `classifyReadReceipt({ actor, jobId, leaseToken, report: { ok, result } }, current, now)`。首次 `accept` 或 `withheld` 以当前租约绑定和结果为空为条件固定摘要与结果，同事务写 `device.receipt`。重放、接收和保留状态三种情况均给节点返回 `{ state, receiptId }`。鉴权与绑定失败按现有路由规则拒绝，结果内容冲突返回 409。用 jobId 作为 receiptId。当前租约已过期的情况下核对原 admission 的租约身份。
- **发布和回读。** 首次把正文发给模型和提交原行投影前调用 `checkReadPublication(current, now)`。已发布来源回读用 `checkPublishedReadGrant(originalGrant, currentAuthorization)`，授权到期的已发布结果保留为历史。主动撤销时更新授权，尽力发取消信号，并按原来源 ID 清除正文和依赖投影的可见性。对账状态独立于可见性，撤销后的晚到回执可能只有状态。

## 节点调用

```ts
handlePersonalReadJob(job: unknown, ports: PersonalReadPorts): Promise<PersonalReadExecution>
resumePersonalRead(jobId: string, ports: PersonalReadPorts): Promise<PersonalReadExecution>
```

从 `node-agent/personal-read-v2/index.ts` 导入。租约入口把 `personal_read` 交给 `handlePersonalReadJob`，恢复入口把保存的 jobId 交给 `resumePersonalRead`。此 kind 需要从节点通用执行和恢复分支分流。两个入口共用同一份持久日志与受保护的租约存储。

- `journal.load` 区分缺失与损坏，损坏时抛错。`journal.compareAndSet` 按 jobId 和修订号跨进程原子提交，保留 dispatchKey 绑定。活动记录需保留至结算。待报正文仅存在本地受保护的任务状态中，确认后由状态记录替代。租约凭据通过 `leaseTokens` 持久化，日志只存引用。
- `transport.begin/status/report` 分别接 begin、status 和 result 路由，解包业务响应。报告返回固定状态及 jobId。连接异常或同键异内容可以抛错，节点随后从对账入口恢复。
- `sharedRoots` 取 Mac 当前 canonical 共享根。`read(root, selection, sharedRoots, signal?)` 接现有 `executePersonalRead` 的定型读操作，保留它的真实路径、文件类型、软硬链接和大小检查。本路夹具给该端口传假读操作。取消信号支持尽力停止和拦截正文，已发生的读取通过回执对账。

## 独立验证

在仓库根目录用 Node 22.17 或兼容版本运行。测试只通过合成目录、内存 CAS、模拟设备传输和固定时钟访问两个入口。

```sh
node --experimental-strip-types \
  --import 'data:text/javascript,import{registerHooks}from"node:module";registerHooks({resolve(specifier,context,next){try{return next(specifier,context)}catch(error){if(error.code==="ERR_MODULE_NOT_FOUND"%26%26specifier.startsWith(".")%26%26specifier.endsWith(".js"))return next(specifier.slice(0,-3)%2B".ts",context);throw error}}});' \
  --test server/src/node-agent/personal-read-v2/contract.node-test.ts
```

实际 HTTP、SQLite 原子性、真实节点日志持久化、Mac 文件系统、旧协议共存以及原聊天行的投影，在底座接通后验收。
