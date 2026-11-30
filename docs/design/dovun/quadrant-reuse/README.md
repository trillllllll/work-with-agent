# 清单内四象限复用独立四象限

两条路由：独立页 `#/quadrant`（全部可参与的任务）和清单页 `#/board` 切到四象限布局（只有当前清单）。

## 审查结论（改动前已经共用的部分）

两条路由在 `client/src/App.tsx` 里渲染的是同一个 `<QuadrantBoard>` 元素，参数完全相同（`quadrantView` 分支），所以下面这些本来就一致，没有改：

- 2×2 矩阵、格内固定滚动、格头、计数、空格提示（`QuadrantBoard.tsx` + `workspace-material.css` 的 `.quadrant-*` 规则）。
- 拖动换格（`moveQuadrant`，只改 `priority`，失败回滚）、勾选、详情打开与重开（`openTask`）、行菜单、已完成折叠。
- 查询：两者都 `sort=date`；清单内带 `topicId`，归档清单带 `includeArchived` 并 `readonly`（不可拖、不可勾选）；独立页按筛选的清单/收集箱。
- 录入：只有清单内有 `QuickCapture`，`topicId` 为当前清单；独立页没有录入框（与改动前相同）。
- 切换清单或页面时布局回到列表（`App.tsx` 中按 `page, selectedTopicId` 重置的 effect），保持原样。

## 实际分歧（已修）

手机（<1024px）外壳只给了独立页：`quadrantMenu = page === 'quadrant' && !isDesktop`。清单内四象限在手机上因此：

- 没有 `.is-mobile-quadrant`：矩阵是单列四格堆叠在 `clamp(24rem, 100dvh - 17rem, 54rem)` 里，不是一屏 2×2；行没有大号勾选热区、两行标题；底部提示仍显示。
- 「显示已完成」是矩阵上方单独一行复选框，筛选在弹层里（弹层里还有对四象限无效的「排序」）。

修复：`quadrantMenu = quadrantView && !isDesktop`（一行）。清单内手机四象限因此用同一个公共 `TaskFilterMenu`（`scoped` 为真，自动不出现「全部清单」）、同一个 `.is-mobile-quadrant` 外壳，`QuadrantBoard` 不再渲染自己的开关行。`ListPageHeader` 不需要改：清单页本来就在标题行渲染 `filterBar`（编辑清单、布局切换保持原位）。

## 仍有的差别（有意保留）

- 桌面：独立页是筛选行，清单页是标题行的筛选弹层（清单页所有布局都这样）。弹层里的「排序」在四象限下不生效（四象限固定按日期），没动，因为它属于筛选控件的行为。
- 清单页页头比独立页高（目标、工作上下文、简报备注、总结面板、录入行），手机上矩阵相应变矮，最矮 18rem；内容特别多时整页会滚动。

## 与另一项筛选任务的重叠

`client/src/App.tsx` 只改了 `const quadrantMenu = ...` 这一行（和上面一行注释），紧挨着 `filterBar` 的定义；如果另一项任务改了 `filterBar` 的条件，合并时看这一处。`ListPageHeader.tsx`、`TaskFilterBar.tsx` 未改。

## 测试

`e2e/quadrant-list-scope.spec.ts`，合成数据：范围（独立页含所有清单和收集箱，清单内只含当前清单）；两条路由各跑一遍同一组交互（显示已完成、详情重开、拖动只改优先级不改清单、勾选）；两条路由的手机 2×2 与「···」菜单；清单内录入落到当前清单、归档只读。
