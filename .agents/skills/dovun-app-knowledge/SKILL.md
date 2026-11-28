---
name: dovun-app-knowledge
description: Check and update the built-in assistant's app manual (appKnowledge in server/src/agent/app-knowledge.ts) so it matches shipped behavior. Use when 用户可见的页面、入口、交互或助手工具有变化、功能验收、或打包/部署前核对「应用内手册与实际行为一致」。
---

# Dovun 应用功能手册同步

内置助手的版本使用手册是 `server/src/agent/app-knowledge.ts` 里的 `appKnowledge`。助手用 `read_app_knowledge` 按页面读取，提示词带上 `package.json` 的版本（`applicationVersion`）。手册写错，助手就会对用户讲错功能。

## 什么时候用

- 用户可见的页面、入口、交互或助手工具有变化时：在本次任务的验收标准里加上「应用内手册与实际行为一致」，手册随功能一起交付。
- 每次打包或部署前：确认目标提交的手册与待发布功能一致。手册没跟上就先补齐并提交，不打包、不部署。
- 手册无须改动时，在验收里注明原因。不为过关改手册。

## 条目结构

每条是 `{ id, title, content, identities? }`：

- `id` 对应页面或能力（如 `plan`、`library`、`runs`、`assistant-layout`）。`appKnowledgePrompt(page)` 按当前页 `id` 把对应 `content` 放进提示词，其他条目只列标题。
- 没写 `identities` 的条目只对工作助手可见。工作、学习助手都能看到的功能（例如共用的对话布局）要写 `identities: ['work', 'study']`；只属于学习助手的写 `['study']`。
- 版本号沿用 `applicationVersion`，不要写死在条文里。

## 核对步骤

1. 列出本次改动：`git diff <上次发布提交>..<目标提交> --stat`，挑出 `client/` 下用户可见的改动和 `server/src/agent/` 下工具注册的改动。上次发布提交看最近的发布记录（`docs/design/dovun/release-*.md`）或线上回执，不凭版本号猜。
2. 把每项改动对到条目 `id`。一项改动可能涉及多条，例如侧栏入口变了，`assistant`、`runs`、`more`（手机导航）都可能要改。
3. 以代码和实际界面为准写条文：
   - 新的写进去，行为变了就改原文，拿掉的删掉。
   - 只写已经能用的行为。计划文档、设计稿里还没做的不要抄进来。
   - 检查 `identities`：改动对哪个助手可见，条目就对哪个助手可见。
   - 密钥、令牌、连接凭据不写进说明。
4. 跑相关测试：
   - `server/src/learning-prompt-snapshot.test.ts` 把学习助手系统提示词和 `server/test/fixtures/learning-system-prompt.txt` 逐字节比较。改了学习助手可见的条目或改了版本号，这个快照会变。删掉夹具重跑会按当前输出重新生成；生成后逐行看 diff，确认只多了预期的改动再提交。
   - `server/src/assistant-context.test.ts`、`server/src/assistant-identity-context.test.ts` 覆盖按身份和页面读取。
   - 用 `npm test`（会建临时库并跑 server、client 单测）。Node 用 22：`export PATH="/Users/byc/.volta/tools/image/node/22.13.0/bin:$PATH"`。
5. 手册改动单独成一条提交或随功能提交，提交信息写明对应的功能，例如 `docs(app-knowledge): describe ...`。

## 发版时核对编译产物

打包或部署后，手册必须真的进了产物：

- 本机安装包：在 `/Applications/Dovun.app/Contents/Resources/server/dist/agent/app-knowledge.js` 里 grep 本次新增条文中的一个独特短语，确认存在（旧包里应为 0）。
- 服务器镜像：在容器内同一路径做同样的 grep。

在验收或发布记录里写下用了哪个短语、两端的结果。
