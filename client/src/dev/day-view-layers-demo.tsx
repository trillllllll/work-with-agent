import { useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, useTheme } from 'next-themes';
import { ChevronDown, ChevronLeft, ChevronRight, Ellipsis, PanelLeft, PanelRight, Plus, Sparkles } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Checkbox } from '../components/ui/checkbox';
import { Input } from '../components/ui/input';
import { Surface } from '../components/ui/surface';
import { Switch } from '../components/ui/switch';
import { TimeBandLayer } from '../components/plan/TimeBandLayer';
import { PLAN_HOUR_HEIGHT, planTimeline } from '@/lib/plan-time-bands.js';
import type { PlanTimeBand } from '@/lib/api.js';
import { cn } from '@/lib/utils.js';
import { LayerStage, type LayerSpec, type LayerTone } from './layer-map/LayerStage';
import '../index.css';
import './day-view-layers-demo.css';

// Isolated visual fixture: no app bootstrap, API calls, migrations or preference writes.
// i18n-ignore-file: Chinese design demo, not application UI.
// 日视图层级图：把计划页日视图拆成 5 层，对照现状与建议的遮挡和阴影。
// 任务卡片沿用 PlanPage.tsx 里 TimedTask 的结构和 class（那个组件依赖拖拽上下文，不能直接渲染）；
// 时间段直接用真实的 TimeBandLayer；按钮、勾选框、材质都来自 components/ui。

const W = 390, H = 640, HEADER = 172, GUTTER = planTimeline.hourGutter;
const START_MIN = 10 * 60;
const px = (minute: number) => minute / 60 * PLAN_HOUR_HEIGHT;
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const DAY = '2026-11-30';
const NOW = 13 * 60 + 18;

const bands: PlanTimeBand[] = [{ id: 'pm', name: '上班（下午）', startMinute: 14 * 60, endMinute: 19 * 60, weekdays: [1, 2, 3, 4, 5, 6, 7], color: 'blue' }];
const tasks = [
  { id: 'a', title: '晨会同步', start: 10 * 60 + 20, end: 11 * 60, left: 0, width: 1 },
  { id: 'b', title: '处理前端test分支的合入', start: 11 * 60, end: 11 * 60 + 45, left: 0, width: 0.5 },
  { id: 'c', title: '自动建补发单？-增加 ticket_type2_thirds表的记录', start: 11 * 60, end: 11 * 60 + 45, left: 0.5, width: 0.5 },
  { id: 'd', title: '产研过关', start: 12 * 60 + 30, end: 13 * 60 + 15, left: 0, width: 1 },
];

type LayerInfo = { z: number; name: string; tone: LayerTone; what: string; shadow: string; before: string; beforeOk: boolean; after: string };
const info: LayerInfo[] = [
  { z: 0, name: '背景', tone: 'slate', what: '时间网格、上班时间段、现在线', shadow: '无阴影', before: '没问题', beforeOk: true, after: '保持平的，只用底色区分时间段。' },
  { z: 1, name: '内容', tone: 'amber', what: '任务卡片，随网格滚动', shadow: '--surface-card-shadow', before: '和按钮阴影几乎一样', beforeOk: false, after: '保留轻阴影，卡片是这一屏唯一浮起的内容。' },
  { z: 2, name: '固定区', tone: 'blue', what: '日期标题、工具栏、日期头，固定不滚', shadow: '滚动后：底边线 + 短阴影', before: '压住卡片时没有任何提示', beforeOk: false, after: '滚动后出现底边阴影，提示内容在下面继续。普通按钮去掉阴影。' },
  { z: 3, name: '浮动', tone: 'teal', what: '侧栏按钮、AI 按钮、时间段按钮', shadow: '中等阴影', before: '阴影和卡片同级，看不出在上层', beforeOk: false, after: '比卡片重一级，内容区底部留出让位距离。' },
  { z: 4, name: '临时层', tone: 'violet', what: '弹出菜单、任务面板，用完就关', shadow: '--surface-overlay-shadow', before: '没问题', beforeOk: true, after: '最重的阴影，只给临时出现的东西。' },
];

function Hours({ scroll }: { scroll: number }) {
  return <div className="dvl-viewport" style={{ top: HEADER }}>
    <div className="dvl-content" style={{ transform: `translateY(${-(px(START_MIN) + scroll)}px)` }}>
      {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="dvl-hour tabular-nums" style={{ top: hour * PLAN_HOUR_HEIGHT, height: PLAN_HOUR_HEIGHT, width: GUTTER }}>{clock(hour * 60)}</div>)}
      <div className="dvl-day" style={{ left: GUTTER }} data-testid="time-band-day">
        <TimeBandLayer bands={bands} dateKey={DAY} occupied={[]} />
        {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="dvl-hour-line" style={{ top: hour * PLAN_HOUR_HEIGHT, height: PLAN_HOUR_HEIGHT }} />)}
        <div className="plan-now-line" style={{ top: px(NOW) }}><span className="plan-now-label">{clock(NOW)} 现在</span></div>
      </div>
    </div>
  </div>;
}

function Cards({ scroll, after }: { scroll: number; after: boolean }) {
  const viewTop = px(START_MIN) + scroll;
  return <div className="dvl-card-clip">
    <div className="dvl-content" style={{ top: HEADER, left: GUTTER + 20, right: 0, transform: `translateY(${-viewTop}px)` }}>
      {tasks.map((task) => {
        const top = px(task.start), height = px(task.end - task.start) - 2;
        const hidden = top < viewTop && top + height > viewTop - HEADER;
        return <div key={task.id} className="plan-lane-card absolute" style={{ top, height, left: `calc(${task.left * 100}% + 2px)`, width: `calc(${task.width * 100}% - 4px)` }}>
          <article className="plan-timed-task relative h-full overflow-hidden" data-tier="normal" data-hidden-under={!after && hidden ? '' : undefined}>
            <Button variant="row" size="bare" type="button" className="flex h-full min-w-0 flex-col items-stretch text-left">
              <span className="plan-task-title min-w-0 flex-1">{task.title}</span>
              <span className="plan-timed-when shrink-0">{clock(task.start)}—{clock(task.end)}</span>
            </Button>
            <label className="plan-task-check"><Checkbox shape="round" className="task-checkbox size-4 shrink-0 accent-primary" aria-label={`完成 ${task.title}`} readOnly /></label>
          </article>
        </div>;
      })}
    </div>
  </div>;
}

function Header({ scrolled }: { scrolled: boolean }) {
  return <Surface tone="card" className="dvl-header" data-scrolled={scrolled || undefined} style={{ height: HEADER }}>
    <div className="dvl-header-row">
      <div className="min-w-0">
        <div className="plan-eyebrow">2026年 · 规划</div>
        <Button variant="plain" size="bare" type="button" className="plan-date-title dvl-date">11/30 · 周一<ChevronDown className="size-4 opacity-60" aria-hidden="true" /></Button>
      </div>
      <div className="flex items-center gap-0.5">
        <Button variant="ghost" size="icon-sm" aria-label="前一天"><ChevronLeft /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="后一天"><ChevronRight /></Button>
        <Button variant="outline" size="sm">今天</Button>
      </div>
    </div>
    <div className="dvl-header-row">
      <div className="plan-mode-switch">{['日', '周', '月'].map((label, index) => <Button key={label} variant="tab" size="bare" type="button" aria-pressed={index === 0} className="px-3 py-1.5 text-xs">{label}</Button>)}</div>
      <div className="flex items-center gap-1">
        <Button variant="outline" size="sm"><PanelRight className="size-4" />待安排<span className="plan-tray-count">9</span></Button>
        <Button size="sm" aria-label="新建任务"><Plus className="size-4" /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="更多"><Ellipsis /></Button>
      </div>
    </div>
    <div className="dvl-dayhead" style={{ gridTemplateColumns: `${GUTTER}px 1fr` }}>
      <span className="text-center text-[10px] text-muted-foreground">全天</span>
      <div className="plan-day-heading flex items-center justify-center gap-2 text-xs"><span className="text-muted-foreground">周一</span><span className="inline-grid size-7 place-items-center rounded-full bg-primary text-sm text-primary-foreground">30</span></div>
    </div>
  </Surface>;
}

function Floating() {
  return <>
    <Button variant="outline" size="icon-lg" className="dvl-fab" style={{ left: 12, bottom: 12 }} aria-label="侧栏"><PanelLeft /></Button>
    <Button variant="outline" size="sm" className="dvl-fab" style={{ right: 64, bottom: 16 }}>时间段</Button>
    <Button variant="outline" size="icon-lg" className="dvl-fab" style={{ right: 12, bottom: 12 }} aria-label="AI 助手"><Sparkles /></Button>
  </>;
}

function Menu() {
  return <Surface tone="overlay" className="dvl-menu">
    {['新建任务', '新建时间段', '从待安排拖入'].map((label) => <Button key={label} variant="row" size="bare" type="button" className="dvl-menu-item">{label}</Button>)}
  </Surface>;
}

function Demo() {
  const { theme, setTheme } = useTheme();
  const [exploded, setExploded] = useState(true);
  const [after, setAfter] = useState(false);
  const [scroll, setScroll] = useState(110);
  const [menu, setMenu] = useState(true);
  const [focus, setFocus] = useState<number | null>(null);

  const layers: LayerSpec[] = [
    { z: 0, name: '背景', tone: 'slate', content: <Surface tone="panel" className="dvl-frame"><Hours scroll={scroll} /></Surface> },
    { z: 1, name: '内容', tone: 'amber', content: <Cards scroll={scroll} after={after} /> },
    { z: 2, name: '固定区', tone: 'blue', content: <Header scrolled={scroll > 0} /> },
    { z: 3, name: '浮动', tone: 'teal', content: <Floating /> },
    { z: 4, name: '临时层', tone: 'violet', content: menu ? <Menu /> : null },
  ];

  return <main className={cn('dvl-page', after && 'dvl-after')}>
    <header className="dvl-top">
      <div>
        <p className="m-0 text-xs text-muted-foreground">DOVUN / DESIGN DEMO</p>
        <h1>日视图层级图</h1>
        <p className="m-0 max-w-[62ch] text-sm text-muted-foreground">把计划页日视图拆成 5 层，沿 z 轴错开。拖动“滚动位置”看卡片滑进固定区下面；切到“建议”看每层阴影怎么拉开差距。</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {(['light', 'dark', 'system'] as const).map((mode, index) => <Button key={mode} size="sm" variant={theme === mode ? 'default' : 'outline'} onClick={() => setTheme(mode)}>{['浅色', '深色', '跟随系统'][index]}</Button>)}
      </div>
    </header>

    <div className="dvl-controls">
      <div className="plan-mode-switch">
        <Button variant="tab" size="bare" type="button" aria-pressed={exploded} className="px-3 py-1.5 text-xs" onClick={() => setExploded(true)}>拆开</Button>
        <Button variant="tab" size="bare" type="button" aria-pressed={!exploded} className="px-3 py-1.5 text-xs" onClick={() => setExploded(false)}>平面</Button>
      </div>
      <div className="plan-mode-switch">
        <Button variant="tab" size="bare" type="button" aria-pressed={!after} className="px-3 py-1.5 text-xs" onClick={() => setAfter(false)}>现状</Button>
        <Button variant="tab" size="bare" type="button" aria-pressed={after} className="px-3 py-1.5 text-xs" onClick={() => setAfter(true)}>建议</Button>
      </div>
      <label className="dvl-control" htmlFor="dvl-scroll">滚动位置
        <Input id="dvl-scroll" variant="inline" type="range" min={0} max={360} value={scroll} className="dvl-range" onChange={(event) => setScroll(Number(event.target.value))} />
      </label>
      <label className="dvl-control" htmlFor="dvl-menu"><Switch id="dvl-menu" checked={menu} onCheckedChange={setMenu} />弹出菜单</label>
    </div>

    <div className="dvl-main">
      <LayerStage layers={layers} width={W} height={H} exploded={exploded} focus={focus} label="计划页日视图的五层拆分" />
      <aside className="dvl-panel" aria-label="层级说明">
        {[...info].reverse().map((layer) => <Button key={layer.z} variant="card" size="bare" type="button" aria-pressed={focus === layer.z} className="dvl-layer-row"
          style={{ '--lm-tone': `var(--tag-${layer.tone}-fg)` } as CSSProperties} onClick={() => setFocus(focus === layer.z ? null : layer.z)}>
          <span className="dvl-z">{layer.z}</span>
          <span className="min-w-0">
            <span className="dvl-layer-name">{layer.name}</span>
            <span className="dvl-layer-what">{layer.what} · <code>{layer.shadow}</code></span>
            <span className={cn('dvl-status', after || layer.beforeOk ? 'dvl-status-ok' : 'dvl-status-bad')}>{after ? layer.after : layer.before}</span>
          </span>
        </Button>)}
        <p className="m-0 text-xs text-muted-foreground">点一层只看这一层，再点一次恢复。层号越大越靠近用户，阴影越重。现状里被固定区压住的卡片标了描边。</p>
      </aside>
    </div>
  </main>;
}

if (import.meta.env.DEV) {
  createRoot(document.getElementById('root')!).render(<ThemeProvider attribute="class" defaultTheme="light" storageKey="dovun.day-view-layers-demo.theme" enableSystem disableTransitionOnChange><Demo /></ThemeProvider>);
}
