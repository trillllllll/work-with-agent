# Always-on 个人助手上下文接线

从 `server/src/personal/context/index.ts` 导入 `buildPersonalContext(input, reads)`、`assertPersonalContextCurrent(input, context, reads)` 和 `PersonalContextReads`。模块输出最终 `messages`、完整 `sourceRefs`、升序 `recentSeqs` 和预算证据。

## 调用位置

- 普通聊天消费 `chat.accepted` 时传 `{ mode: 'foreground', scope, originSeq, cutoffAt: event.acceptedAt, quoteSeq }`。从接受事务中的事件和原行读取这几个字段。
- 后台用该次领取的 `{ mode: 'background', scope, event, checkpoint }`。上下文消费运行时字段的结构子集。`goalRef` 投影为 `{ kind: 'turn', originSeq }` 或 `{ kind: 'schedule', scheduleId, scheduleRevision }`。如运行时采用其他字段名，在接线处转成该形状。定时后续分配通知行时继续用定时版本作为目标。
- `trustedInstructions` 接应用代码中的 `appKnowledgePrompt('personal', 'personal')`。按本次实际选中的模型提供 `modelWindowTokens`，可设置 `outputReserveTokens`，已知窗口的默认预留为 1024。
- 模型调用用 `model.stream(context.messages, signal, false, [], 'personal')`。启动调用前执行 `await assertPersonalContextCurrent(input, context, reads)`，结果提交前用同一个校验函数和本次事务绑定的 `sourcesStillCurrent` 再查一次。输出存完整的 `context.sourceRefs`，包括正文未引用的依赖。处理模型空响应和不支持的工具请求时沿用可诊断失败，由 worker 将任务结果推进到契约定义的输出类型。

## 生产读接口

- 按真实关联核对 owner、workspace、timeline。前台读取普通聊天时，按接受时间和排他序号上、下界过滤，再按序号倒序取至多 12 行。`ContextTurn.visibleAt` 是用户原话的接受时间。`answer.visibleAt` 是最终答复提交时间。同毫秒且能证明答复或摘要在当前接受前已提交时，提供 `visibleAtCutoff: true`，否则该段正文会省略。
- `readOlder` 复用 `PersonalTopicState` 和 `PersonalTerm`，在查索引时就应用给定上下界，再返回最相关的候选。摘要须能证明完整的 `firstSeq..seq`、可见时间和来源依赖。旧数据缺其中任何一项时可以仅回读已验证的原文。
- `readFacts` 使用个人助手 audience、`PersonalFactAccess` 和当前有效 `Memory` 版本。以事实访问行的变更序号和版本可见时间为界。工作和学习助手继续沿各自入口的共享授权读取。
- `readQuote` 只读取精确选中的历史行，遵守保护下界。`conversation` 与 `personal_read` 的 ID 使用既有的序号。已接受但尚无最终答复的对话来源也需要可校验，允许回读的正文限于其可见部分。
- `readTaskGoal` 只读取原行或固化的定时版本。`readTaskSources` 只查询已存 checkpoint 中精确固定的来源，验证每条记录和当前任务的绑定。设备回执提供原动作的 `approvalId`、`grantRevision`、`dispatchKey`、`jobId` 和原行序号；同一提交中的回执可与该回执事件时间相同。
- `answer.dependencies`、摘要和任务资料的 `dependencies` 要包含所有决定正文可见性的引用，包括引用链里的可撤销来源。生产 `sourcesStillCurrent` 复用现有来源检查并核对当前详情，包括保护下界、历史范围、事实授权和版本、任务与回执绑定、撤销和配对状态。空的来源列表也需要复查任务或定时定义本身的有效性。该检查可能针对单条来源，也可能针对整组。
- 未显式引用时，近期和较早对话中依赖设备回执的答复会省略。最近原话保持原样，超预算的连续窗口可以带有 `clipped` 的摘录。资料块里的 `source` 从 1 开始，对应 `sourceRefs` 的位置。

## 验证

依赖已安装时，在仓库根目录可以用独立 Vitest 配置跑模拟读接口与模型参数断言。此方式无需 SQLite。

```sh
context_test_config=$(mktemp -d /tmp/dovun-context-vitest.XXXXXX)
printf 'export default {}\n' > "$context_test_config/vitest.config.mjs"
npm exec --offline -- vitest run --root server/src/personal/context --config "$context_test_config/vitest.config.mjs"
```

已有生成的 Prisma Client 时，可以用仓库原配置在独立 SQLite 上同时跑既有 HTTP 回归。

```sh
context_test_data=$(mktemp -d /tmp/dovun-context-test.XXXXXX)
(
  export DATABASE_URL="file:$context_test_data/test.db" DOVUN_DATA_DIR="$context_test_data" COORDINATOR_DISABLED=1
  (cd server && node --import tsx src/db-migrate.ts) &&
    npm run test -w server -- src/personal/personal.test.ts src/personal/context/context.test.ts
)
npm exec --offline -- tsc --noEmit -p server/tsconfig.json
```

V2 的 `/api/personal/send`、真实读取端口、提交事务和后台重启恢复的 provider 输入由集成工作树验证。
