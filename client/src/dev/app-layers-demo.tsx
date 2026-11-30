import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, useTheme } from 'next-themes';
import { ArrowDown, CloudOff, Ellipsis, Filter, PanelLeft, Paperclip, Plus, Search, Send, Sparkles, Timer, Upload } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Checkbox } from '../components/ui/checkbox';
import { Input } from '../components/ui/input';
import { Surface } from '../components/ui/surface';
import { Switch } from '../components/ui/switch';
import { cn } from '@/lib/utils.js';
import { LayerStage, type LayerSpec, type LayerTone } from './layer-map/LayerStage';
import '../index.css';
import './app-layers-demo.css';

// Isolated visual fixture: no app bootstrap, API calls, migrations or preference writes.
// i18n-ignore-file: Chinese design demo, not application UI.
// 全应用层级改造：按页面把手机宽度下的界面拆成五层，对照现状与建议。
// 现状的 z-index、阴影和位置来自源码盘点（每条发现都带 file:line）；画面用真实公共组件近似搭建，不是正式页面截图。

const W = 390, H = 680;
const TONES: LayerTone[] = ['slate', 'amber', 'blue', 'teal', 'violet'];
const LAYER_NAMES = ['背景', '内容', '固定区', '浮动', '临时层'];

type Ctx = { after: boolean; frac: number; overlay: boolean };
type Finding = { z: number; element: string; before: string; after: string; file: string };
type Scene = { id: string; name: string; summary: string; layers: (ctx: Ctx) => ReactNode[]; findings: Finding[] };

/* ---------- shared mock pieces ---------- */

function Frame({ children, dim }: { children?: ReactNode; dim?: boolean }) {
  return <Surface tone="panel" className={cn('alm-frame', dim && 'alm-frame-dim')}>{children}</Surface>;
}

/** A scrolling list on layer 1. Rows slide under the fixed header (top) and toward the floating row (bottom). */
function ScrollList({ items, top, rowH, bottomPad, frac, after, coverTop, render }: {
  items: string[]; top: number; rowH: number; bottomPad: number; frac: number; after: boolean; coverTop: number;
  render: (item: string, index: number) => ReactNode;
}) {
  const max = Math.max(0, top + items.length * rowH + bottomPad - H);
  const offset = frac * max;
  return <div className="alm-clip">
    {items.map((item, index) => {
      const y = top + index * rowH - offset;
      const underHeader = y < top && y + rowH > 0;
      const underFloat = y + rowH - 8 > H - coverTop;
      return <div key={item} className="alm-row-slot" style={{ top: y, height: rowH - 8 }} data-issue={!after && (underHeader || underFloat) ? '' : undefined}>
        {render(item, index)}
      </div>;
    })}
  </div>;
}

function TaskRow({ title, index }: { title: string; index: number }) {
  return <Surface tone="row" className="alm-row">
    <Checkbox shape="round" className="size-4 shrink-0" aria-label={`完成 ${title}`} readOnly checked={index === 1} />
    <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{['今天', '明天', '12/02', '12/03'][index % 4]}</span>
  </Surface>;
}

function StickyBar({ height, scrolled, after, children, className }: { height: number; scrolled: boolean; after: boolean; children: ReactNode; className?: string }) {
  return <Surface tone="card" className={cn('alm-sticky', className)} style={{ height }} data-scrolled={scrolled || undefined} data-cue={after ? 'shadow' : 'hairline'}>{children}</Surface>;
}

const shadow = (after: boolean, before: 'card' | 'overlay' | 'lg') => after ? 'alm-sh-float' : `alm-sh-${before}`;

function Fab({ icon, label, style, after, before, issue }: { icon: ReactNode; label: string; style: CSSProperties; after: boolean; before: 'card' | 'overlay' | 'lg'; issue?: boolean }) {
  return <Button variant="outline" size="icon-lg" aria-label={label} className={cn('alm-fab', shadow(after, before))} style={style} data-issue={issue && !after ? '' : undefined}>{icon}</Button>;
}

function Chip({ icon, text, style, after, before, issue }: { icon: ReactNode; text: string; style: CSSProperties; after: boolean; before: 'card' | 'overlay' | 'lg'; issue?: boolean }) {
  return <Surface tone="card" className={cn('alm-chip', shadow(after, before))} style={style} data-issue={issue && !after ? '' : undefined}>{icon}<span className="truncate">{text}</span></Surface>;
}

function Menu({ items, style }: { items: string[]; style: CSSProperties }) {
  return <Surface tone="overlay" className="alm-menu" style={style}>
    {items.map((label, index) => <Button key={label} variant="row" size="bare" type="button" className={cn('alm-menu-item', index === 0 && 'alm-menu-item-on')}>{label}</Button>)}
  </Surface>;
}

/* ---------- scenes ---------- */

const TASKS = ['整理季度复盘材料', '回复补发单工单评论', '处理前端 test 分支的合入', '产研过关准备', '更新应用内手册', '核对 DMG 构建身份', '周报：本周进展', '清理过期 worktree', '验收日视图层级图'];
const MESSAGES = [
  { me: true, text: '帮我把今天下午的任务排一下' },
  { me: false, text: '下午 14:00–19:00 是上班时间段。我按截止日期排了 4 个任务，产研过关放在 16:00。' },
  { me: true, text: '周报那条挪到明天上午' },
  { me: false, text: '已改成明天 09:30–10:15。还有 2 个任务没有安排时间，要放进待安排吗？' },
  { me: true, text: '放进去吧' },
  { me: false, text: '好的，已放进待安排。今天还剩 3 个小时空闲。' },
];
const CHANGES = ['11月30日', '修改任务「产研过关」时间', '完成任务「晨会同步」', '新建时间段「上班（下午）」', '11月29日', '删除任务「旧版发布检查」', '移动 3 个任务到收集箱', '修改列表「工作」名称', '新建任务「更新应用内手册」', '11月28日', '恢复任务「周报」'];
const FILES = ['补发单流程说明.pdf', '日视图截图 11-30.png', '季度复盘草稿.docx', 'DMG 构建记录.md', '产研过关清单.xlsx', '会议录音 11-27.m4a', '层级图规范.md', '旧版发布检查.pdf'];

const scenes: Scene[] = [
  {
    id: 'tasks', name: '任务列表', summary: '收集箱、今天等任务页（手机）。列表滚到底时，最后一行被浮动按钮盖住；右下角挤着三个浮动元素。',
    layers: ({ after, frac, overlay }) => [
      <Frame />,
      <ScrollList items={TASKS} top={72} rowH={62} bottomPad={after ? 84 : 40} frac={frac} after={after} coverTop={60}
        render={(title, index) => <TaskRow title={title} index={index} />} />,
      <StickyBar height={72} scrolled={frac > 0} after={after}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">收集箱</h2>
          <div className="flex items-center gap-1"><Button variant="ghost" size="icon-sm" aria-label="搜索"><Search /></Button><Button size="sm"><Plus className="size-4" />新建</Button></div>
        </div>
      </StickyBar>,
      after ? <>
        <Fab icon={<PanelLeft />} label="主导航" style={{ left: 16, bottom: 16 }} after before="overlay" />
        <Chip icon={<CloudOff className="size-4" />} text="2 条未同步" style={{ right: 172, bottom: 18 }} after before="overlay" />
        <Chip icon={<Timer className="size-4" />} text="专注 24:10" style={{ right: 68, bottom: 18 }} after before="card" />
        <Fab icon={<Sparkles />} label="AI 助手" style={{ right: 16, bottom: 16 }} after before="overlay" />
      </> : <>
        <Fab icon={<PanelLeft />} label="主导航" style={{ left: 16, bottom: 16 }} after={false} before="overlay" />
        <Fab icon={<Sparkles />} label="AI 助手" style={{ right: 16, bottom: 16 }} after={false} before="overlay" issue />
        <Chip icon={<CloudOff className="size-4" />} text="2 条未同步" style={{ right: 16, bottom: 16 }} after={false} before="overlay" issue />
        <Chip icon={<Timer className="size-4" />} text="专注 24:10" style={{ right: 16, bottom: 80 }} after={false} before="card" issue />
      </>,
      overlay ? <Menu items={['设置时间', '移到列表…', '添加标签', '删除']} style={{ right: 20, top: 210 }} /> : null,
    ],
    findings: [
      { z: 1, element: '列表底部留白', before: '手机底部只留 40–44px，浮动按钮占到离底 60px，最后一行被盖住', after: '内容区底部留出浮动行高度：16 + 44 + 16 = 76px', file: 'styles/workbench.css:233,247' },
      { z: 2, element: '页头 .dovun-page-header', before: 'z 10；滚动后只有一条细线，几乎看不出内容在下面', after: '滚动后细线加短阴影（新 token --surface-sticky-shadow）', file: 'styles/glass-chrome.css:22-50' },
      { z: 3, element: '导航 / AI 按钮', before: 'z 12，阴影用 overlay，和弹窗、菜单一样重', after: '改用浮动档阴影 --surface-float-shadow，z 统一用 --layer-float', file: 'styles/workbench.css:52-63' },
      { z: 3, element: 'FocusChip', before: 'z 50（和弹窗同档），阴影用 card，离底 80px 悬在列表上', after: '并入底部浮动行，放在 AI 按钮左边；z 用 --layer-float', file: 'components/focus/FocusChip.tsx:14' },
      { z: 3, element: '未同步提示 task-unsynced-dock', before: 'z 40，right 16 / bottom 16，和 AI 按钮、上传队列同一个位置', after: '并入底部浮动行，排在 FocusChip 左边', file: 'index.css:1379-1384' },
      { z: 4, element: '任务操作菜单', before: '硬编码 z-[80]，低于 --layer-floating 90，靠 DOM 顺序才没被盖住', after: '去掉 z-[80]，用 --layer-popover', file: 'components/tasks/TaskActionsMenu.tsx:118,134' },
    ],
  },
  {
    id: 'assistant', name: '助手', summary: '助手会话（手机）。页头和输入框都是固定区；FocusChip 在会话打开时仍然显示，压在输入框上方。',
    layers: ({ after, frac, overlay }) => [
      <Frame />,
      <ScrollList items={MESSAGES.map((message) => message.text)} top={60} rowH={96} bottomPad={after ? 104 : 96} frac={frac} after={after} coverTop={92}
        render={(text, index) => <div className={cn('alm-bubble', MESSAGES[index].me && 'alm-bubble-me')}>{text}</div>} />,
      <>
        <StickyBar height={56} scrolled={frac > 0} after={after}>
          <div className="flex items-center gap-2"><Button variant="ghost" size="icon-sm" aria-label="关闭"><PanelLeft /></Button><span className="font-medium">AI 助手</span><Button variant="ghost" size="icon-sm" className="ml-auto" aria-label="更多"><Ellipsis /></Button></div>
        </StickyBar>
        <Surface tone="card" className="alm-dock">
          <Button variant="ghost" size="icon-sm" aria-label="附件"><Paperclip /></Button>
          <Input variant="inline" aria-label="输入消息" placeholder="问点什么…" readOnly className="min-w-0 flex-1" />
          <Button size="icon-sm" aria-label="发送"><Send /></Button>
        </Surface>
      </>,
      <>
        <Button variant="outline" size="sm" className={cn('alm-jump', shadow(after, 'card'))} data-issue={!after ? '' : undefined}><ArrowDown className="size-4" />回到最新</Button>
        {!after && <Chip icon={<Timer className="size-4" />} text="专注 24:10" style={{ right: 16, bottom: 80 }} after={false} before="card" issue />}
      </>,
      overlay ? <Surface tone="overlay" className="alm-sheet"><div className="alm-sheet-grip" /><p className="text-sm font-medium">添加到消息</p>{['任务', '资料', '图片'].map((label) => <Button key={label} variant="row" size="bare" type="button" className="alm-menu-item">{label}</Button>)}</Surface> : null,
    ],
    findings: [
      { z: 2, element: '页头 assistant-header', before: 'z 20，滚动后细线 + 内阴影，这一处是对的', after: '保持，只把 z 换成 --layer-sticky', file: 'components/chat/conversation.css:185-199' },
      { z: 2, element: '输入框 assistant-dock', before: 'z 20，输入框自带 0 8px 28px -8px 的阴影，比浮动按钮还重', after: '固定区不需要浮起阴影，只留顶部分隔线', file: 'components/chat/conversation.css:88,201' },
      { z: 3, element: '回到最新 assistant-jump', before: 'z 21，阴影用 card，看上去和消息同层', after: '浮动档阴影', file: 'components/chat/MessageList.tsx:172' },
      { z: 3, element: 'FocusChip', before: '会话或任务面板打开时仍显示（z 50），盖住输入框上方', after: '助手、任务面板打开时隐藏，或收进助手页头', file: 'components/focus/FocusChip.tsx:14' },
      { z: 4, element: '工具面板 assistant-tools-sheet', before: 'z 50，overlay 阴影', after: '保持', file: 'components/chat/conversation.css:166-175' },
    ],
  },
  {
    id: 'changes', name: '变更记录', summary: '设置窗口里的变更记录（手机）。日期分组头固定在顶部，但没有任何分隔，滚上去的行像是被切掉了。',
    layers: ({ after, frac, overlay }) => [
      <Frame dim />,
      <ScrollList items={CHANGES} top={104} rowH={52} bottomPad={after ? 84 : 28} frac={frac} after={after} coverTop={60}
        render={(text) => text.endsWith('日') ? <p className="alm-day-label">{text}</p> : <Surface tone="row" className="alm-row text-sm"><span className="min-w-0 flex-1 truncate">{text}</span><span className="text-xs text-muted-foreground tabular-nums">14:02</span></Surface>} />,
      <>
        <StickyBar height={60} scrolled={false} after={after}>
          <div className="plan-mode-switch">{['设置', '变更记录', '回收站'].map((label, index) => <Button key={label} variant="tab" size="bare" type="button" aria-pressed={index === 1} className="px-3 py-1.5 text-xs">{label}</Button>)}</div>
        </StickyBar>
        <StickyBar height={44} scrolled={frac > 0} after={after} className="alm-substicky">
          <div className="flex items-center justify-between"><span className="text-sm font-medium">11月29日</span><Button variant="ghost" size="sm"><Filter className="size-4" />筛选</Button></div>
        </StickyBar>
      </>,
      <Fab icon={<Sparkles />} label="AI 助手" style={{ right: 16, bottom: 16 }} after={after} before="lg" issue />,
      overlay ? <Menu items={['全部类型', '只看任务', '只看列表', '只看时间段']} style={{ right: 16, top: 104 }} /> : null,
    ],
    findings: [
      { z: 0, element: '设置窗口 WorkspaceModal', before: '用 --layer-dialog 50，而窗口里的小弹窗用 80，两套档位并存', after: '弹窗统一 --layer-dialog，嵌套弹窗靠打开顺序叠放', file: 'components/workspace/WorkspaceModal.tsx:144-150' },
      { z: 2, element: '日期分组头', before: 'sticky，z 1，只有底色，没有分隔线和阴影', after: '滚动后细线 + 短阴影，和页头一致', file: 'components/changes/ChangesList.tsx:109' },
      { z: 3, element: '手机 AI 按钮', before: 'z 10，Tailwind shadow-lg，不在 token 里', after: '浮动档阴影；列表底部留 76px', file: 'components/workspace/WorkspaceModal.tsx:135' },
      { z: 4, element: '筛选下拉', before: '硬编码 z-[80]', after: '去掉，用 --layer-popover', file: 'components/changes/ChangesFilters.tsx:102,128' },
    ],
  },
  {
    id: 'library', name: '资料库', summary: '资料库（手机）。上传队列、FocusChip、未同步提示都钉在右下角 16px，层级各不相同，谁在上面取决于 z 值碰巧多大。',
    layers: ({ after, frac, overlay }) => [
      <Frame />,
      <ScrollList items={FILES} top={112} rowH={60} bottomPad={after ? 84 : 28} frac={frac} after={after} coverTop={after ? 60 : 150}
        render={(name) => <Surface tone="row" className="alm-row text-sm"><span className="alm-file-icon" aria-hidden="true">{name.split('.').pop()}</span><span className="min-w-0 flex-1 truncate">{name}</span></Surface>} />,
      <StickyBar height={112} scrolled={frac > 0} after={after}>
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between"><h2 className="text-lg font-semibold">资料库</h2><Button size="sm"><Upload className="size-4" />上传</Button></div>
          <Input aria-label="搜索资料" placeholder="搜索资料" readOnly />
        </div>
      </StickyBar>,
      after ? <>
        <Surface tone="card" className="alm-queue alm-sh-float" style={{ bottom: 72 }}><span className="font-medium">上传中 2/3</span><span className="alm-progress"><i style={{ width: '64%' }} /></span></Surface>
        <Chip icon={<Timer className="size-4" />} text="专注 24:10" style={{ right: 68, bottom: 18 }} after before="card" />
        <Fab icon={<Sparkles />} label="AI 助手" style={{ right: 16, bottom: 16 }} after before="overlay" />
      </> : <>
        <Fab icon={<Sparkles />} label="AI 助手" style={{ right: 16, bottom: 16 }} after={false} before="overlay" issue />
        <Surface tone="card" className="alm-queue" style={{ bottom: 16 }} data-issue=""><span className="font-medium">上传中 2/3</span><span className="alm-progress"><i style={{ width: '64%' }} /></span></Surface>
        <Chip icon={<Timer className="size-4" />} text="专注 24:10" style={{ right: 16, bottom: 80 }} after={false} before="card" issue />
      </>,
      overlay ? <Surface tone="overlay" className="alm-sheet alm-sheet-tall"><div className="alm-sheet-grip" /><p className="text-sm font-medium">补发单流程说明.pdf</p><div className="alm-preview" /></Surface> : null,
    ],
    findings: [
      { z: 3, element: '上传队列 library-upload-queue', before: 'z 70，right 16 / bottom 16，360px 宽，和 AI 按钮、FocusChip 重叠；没有阴影', after: '放到浮动行上方（bottom 72），宽度跟随屏幕，浮动档阴影', file: 'components/library/library.css:210-214' },
      { z: 3, element: '三个右下角元素', before: 'z 分别是 12、50、70，没有统一的位置规则', after: '一个底部浮动行：导航 | …提示… | AI 按钮；任务型进度放在行上方', file: 'styles/workbench.css:52; FocusChip.tsx:14; library.css:210' },
      { z: 4, element: '手机文件预览', before: 'fixed 全屏 z 60，宿主层 z 80，都不在档位里', after: '预览是弹窗，用 --layer-dialog', file: 'components/library/library.css:365,381-383' },
    ],
  },
];

/* ---------- global scale ---------- */

const zBefore: { z: string; where: string; layer: number }[] = [
  { z: '0–4', where: '时间段、计划卡片、文档工具栏、侧栏面板', layer: 1 },
  { z: '10', where: '页头、暗色现在线、搜索图标、设置窗口 AI 按钮', layer: 2 },
  { z: '12', where: '手机导航 / AI 按钮', layer: 3 },
  { z: '20–21', where: '助手页头、输入框、回到最新', layer: 2 },
  { z: '30', where: '手机任务面板、资料预览（中等宽度）', layer: 4 },
  { z: '40', where: '未同步提示、批量操作条', layer: 3 },
  { z: '50', where: '弹窗、设置窗口、导航抽屉，以及 FocusChip、离线提示、格式工具栏', layer: 4 },
  { z: '55 / 60 / 70', where: '链接浮层、手机资料预览、上传队列', layer: 4 },
  { z: '80', where: '工作区小弹窗、遮罩，以及 6 处硬编码 z-[80] 的菜单和浮层', layer: 4 },
  { z: '85', where: '标签浮层', layer: 4 },
  { z: '90', where: '--layer-floating：下拉、右键菜单、选择框', layer: 4 },
  { z: '100', where: '--layer-tooltip', layer: 4 },
];
const zAfter: { token: string; z: string; what: string; shadow: string; layer: number }[] = [
  { token: '（不设）', z: 'auto', what: '页面底色、网格、时间段', shadow: '无', layer: 0 },
  { token: '组件内 0–9', z: '0–9', what: '卡片、行；只在自己的 isolate 容器里排序', shadow: '--surface-card-shadow', layer: 1 },
  { token: '--layer-sticky', z: '10', what: '页头、工具栏、分组头、输入框', shadow: '静止无；滚动后 --surface-sticky-shadow', layer: 2 },
  { token: '--layer-float', z: '20', what: '底部浮动行、回到最新、上传进度、批量操作条', shadow: '--surface-float-shadow', layer: 3 },
  { token: '--layer-sheet', z: '30', what: '手机任务面板等常驻抽屉', shadow: '--surface-overlay-shadow', layer: 4 },
  { token: '--layer-dialog', z: '50', what: '所有弹窗、设置窗口、全屏预览；嵌套按打开顺序', shadow: '--surface-overlay-shadow', layer: 4 },
  { token: '--layer-popover', z: '70', what: '菜单、浮层、选择框；总在任何弹窗之上', shadow: '--surface-overlay-shadow', layer: 4 },
  { token: '--layer-toast', z: '80', what: '提示消息、离线状态', shadow: '--surface-overlay-shadow', layer: 4 },
  { token: '--layer-tooltip', z: '90', what: '工具提示', shadow: '--surface-overlay-shadow', layer: 4 },
];
const crossFindings = [
  '6 处硬编码 z-[80] 把菜单压到 --layer-floating 90 以下，和工作区弹窗同档，现在靠 DOM 顺序才没出错。',
  '右下角没有统一规则：FocusChip 50、未同步提示 40、上传队列 70 都钉在 right 16 / bottom 16。',
  'FocusChip、离线提示、格式工具栏用了弹窗的 z 50；55、60、85 这些值不在任何档位里。',
  '第 3 层没有自己的阴影：浮动按钮有的用 card、有的用 overlay、有的用 shadow-lg。',
  '手机页面底部只留 28–44px，浮动按钮占到 60px，最后一项被盖住。只有任务面板做了让位。',
  '固定区提示不一致：页头只有细线，变更记录分组头什么都没有，文档工具栏一直有边线。',
  '计划页现在线在暗色是 z 10（压住卡片），浅色是 z 1（在卡片下面）。',
  '浅色皮肤给卡片、按钮、KPI、面板都加同一个 lift 阴影，按钮和卡片分不出层。',
];

function Ladder() {
  return <div className="alm-global">
    <Surface tone="card" className="alm-ladder">
      <h2>现状：18 个 z 值</h2>
      <p className="text-xs text-muted-foreground">token 只有 50 / 80 / 90 / 100 四个，其余是各处自己写的。色块是这个值实际承担的层。</p>
      {[...zBefore].reverse().map((row) => <div key={row.z} className="alm-ladder-row" style={{ '--lm-tone': `var(--tag-${TONES[row.layer]}-fg)` } as CSSProperties}>
        <span className="alm-ladder-z tabular-nums">{row.z}</span><span className="alm-ladder-dot" /><span className="min-w-0">{row.where}</span>
      </div>)}
    </Surface>
    <Surface tone="card" className="alm-ladder">
      <h2>建议：五层九档</h2>
      <p className="text-xs text-muted-foreground">每档一个 token，阴影跟着层走。新元素先定层，再从这张表里取 z 和阴影。</p>
      {[...zAfter].reverse().map((row) => <div key={row.token} className="alm-ladder-row alm-ladder-row-after" style={{ '--lm-tone': `var(--tag-${TONES[row.layer]}-fg)` } as CSSProperties}>
        <span className="alm-ladder-z tabular-nums">{row.z}</span><span className="alm-ladder-dot" />
        <span className="min-w-0"><code>{row.token}</code> {row.what}<span className="block text-xs text-muted-foreground">{row.shadow}</span></span>
      </div>)}
    </Surface>
    <Surface tone="card" className="alm-ladder">
      <h2>阴影档位</h2>
      <div className="alm-shadow-row">
        {[['0 背景', ''], ['1 卡片', 'alm-sh-card'], ['2 固定区滚动后', 'alm-sh-sticky'], ['3 浮动', 'alm-sh-float'], ['4 临时层', 'alm-sh-overlay']].map(([label, cls]) => <div key={label} className="alm-shadow-sample"><Surface tone="card" className={cn('alm-shadow-box', cls, !cls && 'alm-shadow-none')} /><span className="text-xs">{label}</span></div>)}
      </div>
      <p className="text-xs text-muted-foreground">新增 --surface-sticky-shadow 和 --surface-float-shadow 两个 token（此 Demo 内是草案值）；去掉 shadow-lg 和各处手写阴影。</p>
    </Surface>
    <Surface tone="card" className="alm-ladder">
      <h2>跨页面问题</h2>
      <ol className="alm-cross">{crossFindings.map((text) => <li key={text}>{text}</li>)}</ol>
      <p className="text-xs text-muted-foreground">计划页的逐层拆解见 <a className="text-brand-link underline" href="/day-view-layers-demo.html">日视图层级图</a>。统计、学习、知识库、技能、运行记录等页面没有固定区和浮动层，只受底部留白和阴影档位影响。</p>
    </Surface>
  </div>;
}

/* ---------- page ---------- */

const TABS = [{ id: 'global', name: '全局档位' }, ...scenes.map((scene) => ({ id: scene.id, name: scene.name }))];
const fromHash = () => TABS.some((tab) => tab.id === location.hash.slice(1)) ? location.hash.slice(1) : 'global';

function Demo() {
  const { theme, setTheme } = useTheme();
  const [tab, setTab] = useState(fromHash);
  const [exploded, setExploded] = useState(true);
  const [after, setAfter] = useState(false);
  const [scroll, setScroll] = useState(100);
  const [overlay, setOverlay] = useState(false);
  const [focus, setFocus] = useState<number | null>(null);
  useEffect(() => { const sync = () => setTab(fromHash()); addEventListener('hashchange', sync); return () => removeEventListener('hashchange', sync); }, []);
  const choose = (id: string) => { history.replaceState(null, '', `#${id}`); setTab(id); setFocus(null); };
  const scene = scenes.find((item) => item.id === tab);
  const ctx: Ctx = { after, frac: scroll / 100, overlay };
  const layers: LayerSpec[] = scene ? scene.layers(ctx).map((content, z) => ({ z, name: LAYER_NAMES[z], tone: TONES[z], content })) : [];

  return <main className={cn('alm-page', after && 'alm-after')}>
    <header className="alm-top">
      <div>
        <p className="m-0 text-xs text-muted-foreground">DOVUN / DESIGN DEMO</p>
        <h1>全应用层级改造</h1>
        <p className="m-0 max-w-[66ch] text-sm text-muted-foreground">先看「全局档位」里统一后的 z 值和阴影，再逐页拆开看现状和建议。画面按手机宽度搭建，标了虚线框的是有问题的元素。</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {(['light', 'dark', 'system'] as const).map((mode, index) => <Button key={mode} size="sm" variant={theme === mode ? 'default' : 'outline'} onClick={() => setTheme(mode)}>{['浅色', '深色', '跟随系统'][index]}</Button>)}
      </div>
    </header>

    <nav className="alm-tabs" aria-label="页面">
      {TABS.map((item) => <Button key={item.id} variant="tab" size="bare" type="button" aria-pressed={tab === item.id} className="px-3 py-1.5 text-sm" onClick={() => choose(item.id)}>{item.name}</Button>)}
    </nav>

    {!scene ? <Ladder /> : <>
      <p className="m-0 max-w-[70ch] text-sm">{scene.summary}</p>
      <div className="alm-controls">
        <div className="plan-mode-switch">
          <Button variant="tab" size="bare" type="button" aria-pressed={exploded} className="px-3 py-1.5 text-xs" onClick={() => setExploded(true)}>拆开</Button>
          <Button variant="tab" size="bare" type="button" aria-pressed={!exploded} className="px-3 py-1.5 text-xs" onClick={() => setExploded(false)}>平面</Button>
        </div>
        <div className="plan-mode-switch">
          <Button variant="tab" size="bare" type="button" aria-pressed={!after} className="px-3 py-1.5 text-xs" onClick={() => setAfter(false)}>现状</Button>
          <Button variant="tab" size="bare" type="button" aria-pressed={after} className="px-3 py-1.5 text-xs" onClick={() => setAfter(true)}>建议</Button>
        </div>
        <label className="alm-control" htmlFor="alm-scroll">滚动位置
          <Input id="alm-scroll" variant="inline" type="range" min={0} max={100} value={scroll} className="alm-range" onChange={(event) => setScroll(Number(event.target.value))} />
        </label>
        <label className="alm-control" htmlFor="alm-overlay"><Switch id="alm-overlay" checked={overlay} onCheckedChange={setOverlay} />临时层</label>
      </div>
      <div className="alm-main">
        <LayerStage key={scene.id} layers={layers} width={W} height={H} exploded={exploded} focus={focus} label={`${scene.name}的五层拆分`} />
        <aside className="alm-panel" aria-label="发现">
          {scene.findings.map((finding) => <Button key={finding.element} variant="card" size="bare" type="button" aria-pressed={focus === finding.z} className="alm-finding"
            style={{ '--lm-tone': `var(--tag-${TONES[finding.z]}-fg)` } as CSSProperties} onClick={() => setFocus(focus === finding.z ? null : finding.z)}>
            <span className="alm-z">{finding.z}</span>
            <span className="min-w-0">
              <span className="alm-finding-name">{finding.element}</span>
              <span className={cn('alm-status', after ? 'alm-status-ok' : 'alm-status-bad')}>{after ? finding.after : finding.before}</span>
              <code className="alm-file">{finding.file}</code>
            </span>
          </Button>)}
          <p className="m-0 text-xs text-muted-foreground">点一条只看它所在的层，再点一次恢复。</p>
        </aside>
      </div>
    </>}
  </main>;
}

if (import.meta.env.DEV) {
  createRoot(document.getElementById('root')!).render(<ThemeProvider attribute="class" defaultTheme="light" storageKey="dovun.app-layers-demo.theme" enableSystem disableTransitionOnChange><Demo /></ThemeProvider>);
}
