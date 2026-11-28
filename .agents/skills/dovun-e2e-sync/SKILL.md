---
name: dovun-e2e-sync
description: Run and align Dovun Playwright e2e specs after UI changes without weakening them. Use when 界面改动后 e2e 变红、需要跑受影响的 e2e、给新交互补 e2e、或 CI 上 e2e 偶发失败。
---

# Dovun e2e 同步

界面改了，e2e 要跟着实际行为改，但不能为了变绿放松断言。

## 环境

- Node 用 22：`export PATH="/Users/byc/.volta/tools/image/node/22.13.0/bin:$PATH"`。本机 Volta 默认 16。
- 主配置 `playwright.config.ts` 自己起三套服务：mock OpenAI `127.0.0.1:4010`、API `127.0.0.1:3015`、Vite `127.0.0.1:5175`，并且 `reuseExistingServer: false`。这些端口被占用时会失败，先查明占用进程，不要停掉别的应用。端口可用 `E2E_API_PORT`、`E2E_UI_PORT` 改。
- 测试库在 `e2e/.data/`，由 `e2e/prepare-db.mjs` 重置。`workers: 1`、不并行。本地 `retries: 0`，CI 重试 1 次。
- 断言默认中文界面（`locale: 'zh-CN'`）。

## 项目和配置

主配置里的项目：

| 项目 | 范围 |
| --- | --- |
| `chromium` | 全部 spec（PR 的 CI 必跑） |
| `mobile` | 全部 spec，Pixel 7（CI 每晚跑） |
| `webkit-editor` | 任务编辑器、任务资料相关 |
| `webkit-html` | `assistant-html-blocks` |
| `webkit-svg` | `svg-chat`（macOS 桌面用 WebKit） |
| `webkit-chat` | `chat-conversation`、`harness-sessions` |
| `webkit-controls` | 控件表面、控件复用、任务行内编辑、上下文用量、回复风格、`plan-porcelain` 等 |

以下 spec 只在自己的配置下跑，不要用主配置跑它们：离线 `playwright.offline.config.ts`、学习助手 `playwright.learning-assistant.config.ts`、学习流程 `playwright.learning-workflow.config.ts`、文档 `playwright.documents*.config.ts`、编排 `playwright.orchestration.config.ts`、流式 `playwright.production-streaming.config.ts` 与 `playwright.streaming-render.config.ts`。

## 做法

1. **找受影响的 spec**：按改动的组件和页面 grep `e2e/`（文案、`aria-label`、`data-testid`、类名）。再看改动的页面在哪些 WebKit 项目的 `testMatch` 里。
2. **先跑红再改**：`npx playwright test e2e/<名字>.spec.ts --project=chromium`，再跑 `mobile` 和对应的 WebKit 项目。失败时看 `test-results/` 里的 trace 和截图。
3. **分清原因**：
   - 界面是有意改的：把断言改成新的实际行为，并在提交信息里写明是哪次界面改动（提交哈希）。
   - 界面不该这样：是应用 bug，修应用，不改测试。拿不准时问用户。
4. **改测试的规矩**：
   - 不放松断言，不加 `force: true` 点击，不靠加大超时掩盖竞态。超时只给确实慢的操作（大文件上传、懒加载图片）单独加。
   - 优先用稳定的定位：`aria-label`、角色和名称。占位文案、标题层级、阴影这类会随设计变化的东西少用。
   - 时间相关用例按业务时区构造时间，不依赖运行机器的时区（CI 是 UTC）。
   - 新补的回归用例要验证它能失败：临时注入故障，确认在预期的断言处失败，再还原实现文件。
5. **跑完整范围**：改完的 spec 在 `chromium`、`mobile` 和相关 WebKit 项目都通过，无跳过、无重试。改动较大时跑一遍 `npx playwright test --project=chromium`。
6. **提交**：提交信息用 `test(e2e): ...`，正文列出每处改了什么、为什么。只改测试时注明应用代码未改。

## 以往踩过的坑

这些来自之前的 `test(e2e)` 提交：

- 输入框占位文案在有消息后会变，按 `aria-label` 定位；打开助手的辅助函数要等水合和输入框挂载完成。
- 助手执行过程块默认折叠，断言里面的内容前先展开。
- 带过渡的悬停或选中样式（如 160ms），要轮询到过渡结束再断言。
- 侧栏分组可折叠、手机没有底部导航栏而改用抽屉，旧用例里按旧导航走的步骤要换成抽屉流程。
- 重量级 spec 可能还占着 SQLite 锁，数据库重置要能重试。
- CI 共享机器慢，整体超时已提到 60 分钟；单条用例超时不要随手加。
