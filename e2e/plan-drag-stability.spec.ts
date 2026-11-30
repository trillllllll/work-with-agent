import { test, expect, type Locator, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// Synthetic data only. Drags near the lane/slot intent threshold must not flicker, and the release commits what was last shown.
const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const day = '2026-10-16';
const hourHeight = 96; // PLAN_HOUR_HEIGHT

test.use({ timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '鼠标拖动；触屏长按拖动由 plan-mobile-month-dnd 覆盖');
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date('2026-10-16T13:00:00+08:00'));
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

const at = (time: string) => `${day}T${time}`;
const column = (page: Page) => page.locator(`[data-testid="time-band-day"][data-date="${day}"]`);
const card = (scope: Locator, id: string) => scope.locator(`[data-testid="task-block"][data-task-id="${id}"]`).locator('xpath=..');
const lanes = async (scope: Locator, id: string) => {
  const node = card(scope, id);
  return { lane: Number(await node.getAttribute('data-lane')), count: Number(await node.getAttribute('data-lane-count')) };
};
const fetchTask = async (page: Page, id: string) => (await (await page.request.get(`${apiUrl}/api/tasks/${id}`)).json()).data;

type Sample = { t: number; phase: string; over: string; laneDrop: string; card: string; cardTop: number | null; overlay: string; scrollTop: number };

/** Opens the day view with the given top hour; callers keep the whole gesture outside the 20% auto-scroll bands. */
async function openDay(page: Page, width: number, topHour: number) {
  await page.setViewportSize({ width, height: 1100 });
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await expect(page.locator('[data-plan-mode="day"]')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('timeline-scroll').evaluate((node, top) => { node.scrollTop = top; }, topHour * hourHeight);
}

/** Samples drag state every animation frame until stopped. The phase label is set from the test. */
async function startSampler(page: Page) {
  await page.evaluate((dayKey) => {
    const w = window as unknown as { __planDragLog: Sample[]; __planDragPhase: string; __planDragStop: boolean };
    w.__planDragLog = []; w.__planDragPhase = 'start'; w.__planDragStop = false;
    const column = document.querySelector<HTMLElement>(`[data-testid="time-band-day"][data-date="${dayKey}"]`)!;
    const scroller = document.querySelector<HTMLElement>('[data-testid="timeline-scroll"]')!;
    const tick = () => {
      if (w.__planDragStop) return;
      const dragged = document.querySelector<HTMLElement>('.plan-drag-source[data-dragging]');
      const rect = dragged?.getBoundingClientRect();
      const base = column.getBoundingClientRect();
      w.__planDragLog.push({
        t: performance.now(),
        phase: w.__planDragPhase,
        over: [...document.querySelectorAll<HTMLElement>('[data-over]')].map((node) => node.dataset.dropId).join(','),
        laneDrop: [...document.querySelectorAll<HTMLElement>('[data-lane-drop]')].map((node) => `${node.dataset.taskId}:${node.dataset.laneDrop}`).join(','),
        card: rect ? `${Math.round(rect.left)},${Math.round(rect.top - base.top)},${Math.round(rect.width)},${Math.round(rect.height)}` : '',
        cardTop: rect ? rect.top - base.top : null,
        overlay: document.querySelector('[data-testid="plan-drag-overlay"]')?.textContent ?? '',
        scrollTop: Math.round(scroller.scrollTop),
      });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, day);
}
const setPhase = (page: Page, phase: string) => page.evaluate((value) => { (window as unknown as { __planDragPhase: string }).__planDragPhase = value; }, phase);
async function stopSampler(page: Page): Promise<Sample[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __planDragLog: Sample[]; __planDragStop: boolean };
    w.__planDragStop = true;
    return w.__planDragLog;
  });
}

/** Splits every change between consecutive frames into: target/indicator jumps while still, jumps that came with scrolling, and card movement with the target unchanged. */
function classify(samples: Sample[], phase: string) {
  const frames = samples.filter((sample) => sample.phase === phase);
  const target = (sample: Sample) => `${sample.over}|${sample.laneDrop}`;
  const out = { frames: frames.length, stillJumps: 0, scrollJumps: 0, indicatorOnly: 0, targets: [] as string[] };
  for (let index = 1; index < frames.length; index += 1) {
    const prev = frames[index - 1];
    const next = frames[index];
    const scrolled = prev.scrollTop !== next.scrollTop;
    if (target(prev) !== target(next) || prev.overlay !== next.overlay) {
      if (scrolled) out.scrollJumps += 1; else out.stillJumps += 1;
    } else if (prev.card !== next.card) out.indicatorOnly += 1;
  }
  for (const frame of frames) if (out.targets.at(-1) !== target(frame)) out.targets.push(target(frame));
  return out;
}

async function attach(testInfo: import('@playwright/test').TestInfo, name: string, samples: Sample[]) {
  await testInfo.attach(name, { body: JSON.stringify({ jitter: classify(samples, 'jitter'), hold: classify(samples, 'hold'), samples }, null, 2), contentType: 'application/json' });
}

test('重叠卡交界处斜拖抖动并停半秒，换列提示不闪，松手按最后提示提交', async ({ page }, testInfo) => {
  // Five-hour cards leave room for a diagonal drag whose |dx|/|dy| sits near 1.25 while staying inside the group.
  await e2eDatabase.task.createMany({ data: [
    { id: 'edge-a', title: '交界甲', scheduledStart: at('10:00'), scheduledEnd: at('15:00'), dueDate: day },
    { id: 'edge-b', title: '交界乙', scheduledStart: at('10:00'), scheduledEnd: at('15:00'), dueDate: day },
    { id: 'edge-c', title: '交界丙', scheduledStart: at('10:00'), scheduledEnd: at('15:00'), dueDate: day },
  ] });
  // 800px keeps lanes ~230px wide, so the diagonal to the a|b boundary moves ~200px down and stays clear of auto-scroll.
  await openDay(page, 800, 8);
  const col = column(page);
  expect(await lanes(col, 'edge-a')).toEqual({ lane: 0, count: 3 });
  expect(await lanes(col, 'edge-b')).toEqual({ lane: 1, count: 3 });
  expect(await lanes(col, 'edge-c')).toEqual({ lane: 2, count: 3 });
  const a = (await card(col, 'edge-a').boundingBox())!;
  const c = (await card(col, 'edge-c').boundingBox())!;
  // Drag edge-c leftwards to 10px inside edge-a's right edge (the a|b boundary).
  const start = { x: c.x + 12, y: c.y + 20 };
  const boundaryDx = start.x - (a.x + a.width - 10);
  // The steepest jitter step (|dy| = |dx+3|/1.1) must stay inside the cards.
  expect(start.y + (boundaryDx + 3) / 1.1).toBeLessThan(c.y + c.height - 10);

  await startSampler(page);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - 20, start.y + 4, { steps: 4 });
  await setPhase(page, 'approach');
  await page.mouse.move(start.x - boundaryDx, start.y + boundaryDx / 1.25, { steps: 20 });
  await setPhase(page, 'jitter');
  for (let index = 0; index < 24; index += 1) {
    // |dx| wobbles ±3px; |dy| alternates so |dx|/|dy| straddles 1.25 (1.4 vs 1.1), the old flip point.
    const dx = boundaryDx + (index % 3 - 1) * 3;
    await page.mouse.move(start.x - dx, start.y + dx / (index % 2 ? 1.1 : 1.4), { steps: 2 });
  }
  await setPhase(page, 'hold');
  await page.waitForTimeout(500);
  const samples = await stopSampler(page);
  await attach(testInfo, 'edge-drag-samples.json', samples);
  const last = samples.filter((sample) => sample.phase === 'hold').at(-1)!;
  await page.mouse.up();

  const jitter = classify(samples, 'jitter');
  const hold = classify(samples, 'hold');
  expect(hold.frames).toBeGreaterThan(10);
  expect(hold.stillJumps, '静止时提示或候选跳动').toBe(0);
  expect(hold.indicatorOnly, '静止时被拖卡跳动').toBe(0);
  expect(jitter.stillJumps, `抖动阶段目标序列 ${jitter.targets.join(' → ')}`).toBe(0);
  // Horizontal intent inside the group never previews a time move, so the dragged card must not move.
  expect(samples.filter((sample) => sample.phase !== 'start').some((sample) => sample.over), '换列拖动出现时间槽目标').toBe(false);
  expect(last.laneDrop).toBe('edge-a:after');

  // "After edge-a" moves edge-c into the middle lane; schedule stays untouched.
  await expect.poll(() => lanes(col, 'edge-c')).toEqual({ lane: 1, count: 3 });
  expect(await lanes(col, 'edge-a')).toEqual({ lane: 0, count: 3 });
  expect(await lanes(col, 'edge-b')).toEqual({ lane: 2, count: 3 });
  expect(await fetchTask(page, 'edge-c')).toMatchObject({ scheduledStart: at('10:00'), scheduledEnd: at('15:00'), dueDate: day });
});

test('纵向带横向抖动拖到重叠卡下方空槽并停半秒，预览时间与提交一致', async ({ page }, testInfo) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'slot-a', title: '纵拖甲', scheduledStart: at('10:00'), scheduledEnd: at('11:00'), dueDate: day },
    { id: 'slot-b', title: '纵拖乙', scheduledStart: at('10:00'), scheduledEnd: at('11:00'), dueDate: day },
  ] });
  await openDay(page, 1280, 9.5);
  const col = column(page);
  const from = (await card(col, 'slot-b').boundingBox())!;
  const target = (await col.locator(`[data-drop-id="slot:${day}:12:30"]`).boundingBox())!;
  const start = { x: from.x + 12, y: from.y + 20 };
  const end = { x: start.x, y: target.y + target.height / 2 };

  await startSampler(page);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x, start.y + 10, { steps: 3 });
  await setPhase(page, 'jitter');
  for (let index = 1; index <= 20; index += 1) {
    // Mostly vertical travel with ±10px sideways wobble across the a|b boundary.
    await page.mouse.move(start.x + (index % 2 ? -10 : 10), start.y + 10 + (end.y - start.y - 10) * index / 20, { steps: 2 });
  }
  await page.mouse.move(end.x, end.y, { steps: 2 });
  await setPhase(page, 'hold');
  await page.waitForTimeout(500);
  const samples = await stopSampler(page);
  await attach(testInfo, 'slot-drag-samples.json', samples);
  const last = samples.filter((sample) => sample.phase === 'hold').at(-1)!;
  await page.mouse.up();

  const hold = classify(samples, 'hold');
  expect(hold.frames).toBeGreaterThan(10);
  expect(hold.stillJumps, '静止时提示或候选跳动').toBe(0);
  expect(hold.indicatorOnly, '静止时被拖卡跳动').toBe(0);
  expect(samples.filter((sample) => sample.phase === 'jitter').some((sample) => sample.laneDrop), '纵向拖动不应出现换列提示').toBe(false);
  expect(last.over).toBe(`slot:${day}:12:30`);
  expect(last.cardTop).not.toBeNull();
  const shownMinutes = Math.round(last.cardTop! / hourHeight * 60);
  const shown = `${day}T${String(Math.floor(shownMinutes / 60)).padStart(2, '0')}:${String(shownMinutes % 60).padStart(2, '0')}`;
  expect(shown).toBe(at('12:30'));
  await expect.poll(async () => (await fetchTask(page, 'slot-b')).scheduledStart).toBe(shown);
  expect(await fetchTask(page, 'slot-b')).toMatchObject({ scheduledEnd: at('13:30'), dueDate: day });
});
