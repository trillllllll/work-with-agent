# 个人助手 V2 运行底座接线

`contracts.ts` 定义共享类型。HTTP 接收、worker、节点路线统一使用工作区解析后的 `Scope`，以及持久化的 `taskId / originSeq`。事件 key 和动作 dispatch key 用 `encoding.ts` 里的稳定元组编码。

| 接线点 | 调用 |
| --- | --- |
| 工作区协议 | 新工作区直接使用 V2。升级加载 Prisma 迁移，保留旧原话和回执，中断未完成的旧聊天，关闭尚未派发的读取，标记已派发无回执为未知。 |
| HTTP | 从现有 owner、CSRF、relay 中间件进入 `personalRouter(runtime)`。V2 写请求带 `X-Dovun-Personal-Contract: 2`。`/send`、`/reads` 和 `/schedules` 可用注入对象验证。列表和原行查询在同一个读事务里读取投影与 activity revision。 |
| 模型与上下文 | `claimNext` 领取 lease 后，用 `inspectWork` 在调用模型前读取原文或定时意图，并核对租约和定时版本。前台的 `cutoffAt` 取根事件 `acceptedAt`。后台以事件和 checkpoint 为入口。生产需接 `buildPersonalContext`、授权证据复核、显式记忆事务和 `ModelAdapter.stream(messages, signal, false, [], 'personal')`。 |
| worker | `startPersonalWorker({ runtime, scopes, process, onError })` 只处理当前工作区的本地权威 scope。短运行由 `advance` 或 `retry` 收尾。绑定和关闭时停 worker。生产启动点在 `server/src/index.ts`。 |
| 选择、审批、重连、回执 | 适配器先验证 producer 身份，调用 `acceptEvent(scope, event, commit, businessInputHash?)`。首次事件和 durable effect 同事务。设备回执传结果的规范摘要；回执正文只写结果记录。过期批准应写独立 `expire` 事件，等事务提交后再返回 409。 |
| 节点与授权 | `applyOutcome` 接同一 Prisma 事务里的 grant 和 NodeJob 写入，`validateDeviceEvent` 校验当前状态，`validateSources` 校验首次发布，`connectionEpoch` 复查节点早于等待上线的情形。首次 begin 在运行时写事务内校验 scope、动作绑定、协议、协调器、定时版本、当前配对、grant 与租约，并原子记录 admission。定时取消后保留已排队动作的绑定，节点适配器负责撤销和对账。通用 NodeJob lease、report、过期和撤销流程把 `personal_read` 留给专用适配器。 |
| 降级和双权威 | 已绑定桌面经 relay 交远端权威，暂停或绑定时本机 V2 拒绝推进。绑定前检查本地未结任务、事件及活动定时。协议标记保留在权威库，供识别已迁移工作区。 |

正式 API、定时 worker 和节点协议共用 `integration.ts`。个人助手统一执行 V2。旧客户端可读历史，写操作需要版本 2 的请求头。设备读取进入原时间线，浏览器与桌面共用待办和回执投影。没有注册测试专用接口到应用。

## 用合成数据复跑

先生成 Prisma Client。单测的全局收尾钩子需要一个已经迁移的测试库。

```sh
npm run prisma:generate
scratch=$(mktemp -d /tmp/dovun-personal-test.XXXXXX)
export DATABASE_URL="file:$scratch/test.db"
export DOVUN_DATA_DIR="$scratch"
node --import tsx server/src/db-migrate.ts
npm run build -w server
npm run test -w server -- src/personal/runtime src/personal/personal.test.ts
node --test e2e/personal-runtime-api.test.mjs
```

最后一条使用独立数据库和子进程，在本机回环可用时走 HTTP。禁止监听的沙箱运行 `PERSONAL_FIXTURE_TRANSPORT=ipc node --test e2e/personal-runtime-api.test.mjs`，使用同样的 Express 和 provider handler。测试会更换 API PID，复用同一数据库和会话，在重启后继续原事件。另有用例启动正式 `index.ts`，验证空库、已有数据迁移、重复启动，以及绑定桌面经真实认证中间件转发给权威库。HTTP 版本固定监听回环，默认端口为 32971 和 32972，可用 `PERSONAL_FIXTURE_HUB_PORT`、`PERSONAL_FIXTURE_REPLICA_PORT` 改。

独立 provider 用 `MOCK_OPENAI_PERSONAL_CAPTURE=1 node e2e/mock-openai.mjs` 启动，可用 `MOCK_OPENAI_PORT` 固定测试端口。先 POST 注册 `/personal-capture/<case-id>`，合成问题内放 `[personal-e2e:<case-id>]`。GET 读取并清空该用例的 `model/messages/tools`，DELETE 注销。没有 case 标记的请求不记录。未发送 tools 字段时按空列表回读。

独立 API 由 `e2e/personal-runtime-api.ts` 运行，父进程设置专用数据库目录、模拟模型回环地址、临时会话、测试时钟，并通过 IPC 控制 `clock / tick / claim / run`。重启把就绪消息中的端口传回 `PERSONAL_FIXTURE_PORT`，浏览器可继续使用同一个地址。该进程使用生产上下文、模型适配器、节点路由和 worker，调用合成 provider 与合成节点。测试输出包含原行、任务、事件、租约 epoch、dispatchKey 和回执的合成标识。


浏览器从原有主导航开始，浏览器测试用独立资料目录、数据库和合成模型。三个端口必须可监听。

```sh
E2E_MOCK_PORT=24110 E2E_API_PORT=23115 E2E_UI_PORT=25115 \
E2E_DATABASE_FILE=personal-v2-mobile-isolated.db \
npx playwright test e2e/personal-assistant.spec.ts --project=chromium --project=mobile --project=webkit-chat
```
