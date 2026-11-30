---
name: dovun-frontend-design
description: Dovun 前端设计规范：设计或实现页面、面板、弹窗和 Demo 前先复用公共组件，头部的返回/关闭/放大/缩小统一放左上（PanelHeader），Demo 用真实组件搭建。Use when 新做或改动用户可见的页面、侧栏、弹窗、浮层、页头，做设计 Demo，或复核界面是否符合规范。
---

# Dovun 前端设计规范

改界面前先读这一份。目标是同类元素长得一样、放在同一个位置，并且都来自同一份实现。

## 1. 先找公共组件，再动手

1. 看 `client/src/components/ui/`：`Button`（含 row/tab/chip/card/input/plain/bare 变体）、`Surface`、`Input`、`Textarea`、`Checkbox`/`Radio`、`Switch`、`Select`/`NativeSelect`、`TagChip`/`Badge`、`Disclosure`、`DropdownMenu`/`ActionMenu`、`Dialog`/`Modal`/`Popover`、`TableRow`、`nav-buttons`、`panel-header`。
2. 再看业务里已有的同类实现（grep 文案、类名或相近页面），能套用就套用。
3. 组件边界和允许页面保留的内容见 `docs/design/dovun/control-reuse/README.md`。`npm run controls:check` 会拦住页面直接写原生 button/input/select、自建 role=dialog/menu 等。
4. 现有组件不够用时，先扩展公共组件（加变体或插槽），不要在页面里复制一份样式。确实是新东西，就放进 `components/ui/` 做成公共组件，再在页面和 Demo 里使用。
5. 不要手抄公共组件的 class 串（例如 `h-9 gap-1.5 rounded-full px-2.5 … text-foreground/70`）。看到手抄的，顺手换回组件。

## 2. 头部的布局与导航操作

「布局与导航」指返回、关闭、收起、放大到独立页、缩小回原页面，以及手机上的主导航。规则：

| 场景 | 位置 |
| --- | --- |
| 只有返回 | 左上，`ArrowLeft` |
| 只有关闭 | 左上，`X`，在标题前 |
| 返回和关闭同屏 | 返回左上，关闭右上（例如手机设置的分类页） |
| 放大 / 缩小 | 左上，紧跟返回或关闭，在标题前 |
| 确认框 | 不放 X，底部按钮确认，Esc 可退出 |

- 这些操作不进「…」更多菜单，也不放在头部右侧。右侧只放与内容相关的操作：历史、新建、筛选、「AI 助手」、「…」。
- 「…」菜单只收纳低频的内容操作（切换助手、保存会话、导出等），不收纳布局与导航。
- 语义按图形区分：× 离开当前面板或浮层，← 回到上一级，⤢/⤡ 改变布局。手机全屏页里「回到原页面」用 ←。
- 浮层、侧栏、底部抽屉、Popover 里的关闭按钮同样放左上。

### 用哪个组件

- 有标题的面板、侧栏、浮层头部：`PanelHeader`（`client/src/components/ui/panel-header.tsx`）。
  ```tsx
  <PanelHeader
    nav={{ close: { onClick: onClose, label: t('…') }, expand: onExpand ? { onClick: onExpand, label: t('…') } : undefined }}
    actions={<>{/* 历史、新建、… */}</>}
  >
    <h2 className="truncate">{title}</h2>
  </PanelHeader>
  ```
  `nav` 支持 `back`（`text` 有值时显示文字）、`close`、`expand`、`shrink`、`extra`（其他导航按钮，用 `NavIconButton`）。同时传 `back` 和 `close` 时，组件自动把关闭放到最右。
- 头部结构特殊（标题是可编辑字段、头部是页签条）：用 `PanelNav` 或 `CloseIconButton` / `BackButton` / `NavIconButton`（`client/src/components/ui/nav-buttons.tsx`）放在行首。
- 页面里行内的「← 返回列表」：`BackButton label={…}`。
- 表单弹窗：`DialogContent` 默认在左上带关闭按钮，并给首个 `DialogHeader` 让位；确认类弹窗传 `showCloseButton={false}`。
- `Modal` 不自带关闭按钮，调用方用 `PanelHeader` 或 `CloseIconButton` 自己放在左上。

已知例外：手机导航抽屉（`App.tsx` 的 `assistant-navigation-close`）从左侧滑出，左上是侧栏品牌区，关闭暂时在右上，后续单独讨论。

规则的可视化对照在 `client/close-back-demo.html`（`client/src/dev/close-back-demo.tsx`）。改规则时同步改这个 Demo 和本节。

## 3. 其他通用约定

- 文案全部走 i18n：`client/src/i18n/locales/zh-CN` 与 `en` 同时加。按钮只有图标时必须带 `aria-label`（`NavIconButton`/`CloseIconButton` 的 `label` 会同时作为提示）。跑 `npm run i18n:check`。
- 颜色、圆角、阴影、材质用设计变量和 `Surface` 的 tone，不在页面写死色值。设计参数由 `scripts/design-tokens.mjs` 管理，不在运行时调参。
- 浅色、深色、窄屏（390px）都要看一遍。触控目标至少 44px（助手头部按钮已有全局规则）。
- 页头层级（页面标题、分区标题、面板标题）参考同类页面，现状与问题见 `docs/design/dovun/ui-consistency-audit.md`。

### 界面的五层（z 轴）

界面元素按离用户的远近分五层。层号越大，阴影越重；高层可以盖住低层，反过来不行。新加元素先确定它在哪一层，阴影只从对应档位里选。

| 层 | 放什么 | z | 阴影 | 盖住下层时 |
| --- | --- | --- | --- | --- |
| 0 背景 | 页面底色、时间网格、时间段、现在线 | 不设 | 无 | — |
| 1 内容 | 任务卡片、列表行、内容卡片 | 只在自己的 isolate 容器里用 0–9 | `--surface-card-shadow` | — |
| 2 固定区 | sticky 页头、工具栏、分组头、助手顶栏和输入区 | `--layer-sticky` | 静止时无；内容滚到下面后细线加 `--surface-sticky-shadow` | 必须有提示，让人知道内容在下面继续 |
| 3 浮动 | 手机导航/助手按钮、回到最新、批量操作条、右下角一列 | `--layer-float` | `--surface-float-shadow` | 内容区底部留出 `--dovun-float-clearance`，最后一项不被挡住 |
| 4 临时层 | 抽屉、弹窗、菜单、提示 | `--layer-sheet` / `--layer-dialog` / `--layer-dialog-raised` / `--layer-popover` / `--layer-toast` / `--layer-tooltip` | `--surface-overlay-shadow` | 弹窗打开时下层不可点；菜单永远在弹窗之上 |

档位定义在 `client/src/styles/control-surfaces.css`，阴影 token 由 `scripts/design-tokens.mjs` 生成。

- 不写裸数字 z（`z-50`、`z-[80]`、`z-index: 999`），也不用 `shadow-lg` 这类不在 token 里的阴影。
- 钉在右下角的东西（专注计时、未同步提示、上传进度）用 `CornerStackItem`（`components/ui/corner-stack.tsx`），不要各自 `fixed right-4 bottom-4`。
- 工具栏里的普通按钮属于所在层的一部分，不另加浮起阴影。
- 排查遮挡、点不到、阴影主次不清时，用 `dovun-layer-map` 画层级图。

## 4. 做 Demo：用真实组件搭

Demo 用来让用户在动手前看效果、做选择。

1. 位置：`client/<名字>-demo.html` 指向 `client/src/dev/<名字>-demo.tsx`，样式放 `client/src/dev/<名字>-demo.css`。参考 `close-back-demo`、`process-demo`、`controls`。
2. 从 `../components/ui/…` 和业务组件目录导入真实组件，不在 Demo 里另写一份「长得像」的按钮或卡片。Demo 需要的新部件，先做成公共组件再导入，Demo 和正式页面共用。
3. 隔离运行：不启动应用、不调接口、不做迁移、不写用户偏好。需要数据时用文件内的样例数据。必须跑整页时，参考 `plan-demo.tsx` + `plan-demo-preview.mjs` 的独立预览服务。
4. 文件头写 `// i18n-ignore-file: …` 说明这是中文设计 Demo；正式页面不能这样豁免。
5. 页面上放浅色、深色、跟随系统切换，以及「现状 / 方案」成对对照。能点开的就做成真实弹窗或面板，交互与实际一致。
6. 打开方式：`npm run dev -w client` 后访问 `http://127.0.0.1:5176/<名字>-demo.html`。Demo 不进生产构建。
7. 方案确认后，正式实现直接复用 Demo 里用到的组件；Demo 保留作为规范对照，规则变了一起更新。

## 5. 验收清单

- [ ] 复用了公共组件，没有新增手抄样式；新做的可复用部分已进 `components/ui/`
- [ ] 头部布局与导航按第 2 节放置，没有进「…」菜单
- [ ] `npx tsc --noEmit -p client`、`npm run controls:check`、`npm run i18n:check` 通过
- [ ] 浅色、深色、窄屏都看过
- [ ] 用户可见行为变了：按 `dovun-app-knowledge` 更新 `appKnowledge`
- [ ] 按 `dovun-e2e-sync` 跑受影响的 e2e；e2e 定位用 `aria-label` 和角色（助手头部的导航按钮用 `e2e/assistant-toolbar.ts` 的 `assistantHeaderAction`）
