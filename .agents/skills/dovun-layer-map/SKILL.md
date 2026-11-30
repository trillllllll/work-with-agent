---
name: dovun-layer-map
description: Dovun 层级图：把一个界面拆成 5 层（背景、内容、固定区、浮动、临时层）沿 z 轴错开，做成可旋转的 Demo，对照现状与建议的遮挡和阴影。Use when 用户要「画层级图」「拆开看看」，或在排查元素被挡住、点不到、阴影不对、z-index 冲突、固定区压住内容等问题。只调单个元素的颜色或间距时不用。
---

# Dovun 层级图

层级图回答「谁在谁上面」。平面截图看不出这一点，遮挡、阴影主次、z-index 冲突、浮层抢点击这几类问题都出在这里。

先读 `dovun-frontend-design`：Demo 的位置、真实组件、主题切换等要求照那份执行，五层规范的正文也在那份第 3 节。

## 1. 参考实现

| 文件 | 用途 |
| --- | --- |
| `client/src/dev/layer-map/LayerStage.tsx` + `layer-map.css` | 通用 3D 拆层外壳：拆开/平面、拖动和方向键旋转、复位、单层聚焦 |
| `client/src/dev/day-view-layers-demo.tsx` + `.css` | 第一个用例：计划页日视图 |
| `client/src/dev/app-layers-demo.tsx` + `.css` | 全应用改造：全局 z 档位与阴影档位、按页面切换的拆层对照（`#tasks` 等 hash 可直达） |
| `docs/design/dovun/layers/day-view-layers.html` | 最早的独立 HTML 原型，手抄样式，只作手感和版式参考，不照着写组件 |

新做一个层级图时，复制日视图 Demo 的结构，换成目标界面的内容。不要另写一套 3D 外壳。

## 2. 步骤

1. **盘点**：在目标界面的组件和样式里 grep `z-index`、`z-[`、`sticky`、`fixed`、`box-shadow`、`shadow-`、Portal、`Popover`/`Dialog`/`DropdownMenu`。列成表：元素 → 现在的层 → 现在的阴影 → 文件位置。
2. **归层**：按 `dovun-frontend-design` 第 3 节的五层规范，把每个元素归到一层。归不进去或阴影对不上的，记下来。
3. **找问题**，逐层查四类：
   - 高层压住低层时没有视觉提示（例如固定区盖住卡片，没有底边阴影）。
   - 阴影深浅和层号不符（按钮和卡片同级、浮动按钮和卡片同级）。
   - z-index 越级，或用了 999 这类不在档位里的值。
   - 浮动层挡住内容最后一屏，或临时层之间互相误关、抢点击。
4. **搭 Demo**：`client/<界面>-layers-demo.html` → `client/src/dev/<界面>-layers-demo.tsx`。每层传给 `LayerStage` 一个 `LayerSpec`（`z`、`name`、`tone`、`content`），`content` 用真实组件和真实 class。右侧列出每层的作用、阴影 token、现状问题和建议。
5. **交付**：给用户 Demo 地址，回复里列改动清单，按「层 → 文件 → 改什么」写。只出方案时不改正式页面。

## 3. LayerStage 的交互约定

这些数值是和用户一起调过的手感，改之前先问。

- 默认俯仰 56°，转角 -34°，层间距 78px（`LAYER_VIEW`）。
- 往右拖转角变小，往上拖画面立起来；系数为每像素 0.4°（左右）、0.3°（上下）。俯仰限制在 0°–85°。
- 方向键每次 5°，方向与拖动一致。「复位视角」回到默认值。
- 拖动时关掉过渡，画面跟手；切换拆开/平面时保留 0.7s 过渡。`prefers-reduced-motion` 时全部去掉过渡。
- 页面上必须有：拆开/平面、现状/建议、滚动位置滑块（有滚动的界面）、点某层单独看、浅色/深色/跟随系统。

## 4. 坑

- **Portal**：`Popover`、`Dialog`、`DropdownMenu` 默认渲染到 `body`，会跑出 3D 场景。临时层里用 `Surface tone="overlay"` 加真实菜单项摆出静态样子，不要打开真实浮层。
- **压平**：`.lm-scene` 上不能加 `overflow: hidden`、`filter`、`opacity < 1`、`isolation`，否则五层被压成一个平面。单层聚焦的 `opacity` 只加在 `.lm-layer` 上，不影响层与层的距离。裁剪放在层内部的元素上（例如 `.dvl-card-clip`）。
- **sticky 不能用**：拆开后每层是独立平面，用滚动偏移量 `translateY` 模拟滚动，固定区直接画在第 2 层顶部。
- **玻璃材质**：`backdrop-filter` 在 3D 变换下可能不生效，Demo 里的玻璃效果是近似值，要在说明里写明。
- **依赖上下文的业务组件**：`PlanPage` 的 `TimedTask` 依赖 dnd-kit 上下文，不能直接渲染。这种情况沿用它的 DOM 结构和 class，并在文件头注释写明出处。
- **可交互元素**：场景整体设了 `inert`，层里的按钮只用于显示，不会抢走拖动。

## 5. 验收清单

- [ ] 用真实组件和真实 class 搭建，没有手抄的仿制品
- [ ] 每层有标签、颜色，右侧说明与现状/建议一致
- [ ] 拆开、平面、拖动旋转、方向键、复位、单层聚焦都能用
- [ ] 浅色、深色、390px 窄屏都看过，页面没有横向滚动
- [ ] `npx tsc --noEmit -p client`、`npm run controls:check`、`npm run i18n:check` 通过（已有的无关报错要单独说明）
