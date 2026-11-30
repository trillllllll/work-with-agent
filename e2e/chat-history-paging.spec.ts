import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';

/**
 * Long work-assistant conversation (300 synthetic turns, 600 rows) opened through the
 * normal chat entry. Runs in the desktop (chromium) and phone (mobile, Pixel 7) projects.
 */
const api = process.env.E2E_API_URL!;
const TURNS = 300;
const pad = (n: number) => String(n).padStart(4, '0');
const turnId = (conversationId: string, turn: number) => `${conversationId}-t${pad(turn)}-u`;
const snapshotUrl = /\/api\/conversations\/[^/]+\/snapshot(\?|$)/;
const historyUrl = /\/api\/conversations\/[^/]+\/history\?/;

let conversationId = '';

test.beforeEach(async ({ page, request }) => {
  await resetE2eDatabase();
  await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'e2e-key' } });
  conversationId = randomUUID();
  const base = Date.UTC(2026, 10, 1);
  const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
  await db.conversation.create({ data: { id: conversationId, identityId: 'work', createdAt: at(0), updatedAt: at(TURNS * 2) } });
  await db.message.createMany({ data: Array.from({ length: TURNS }, (_, turn) => [
    { id: turnId(conversationId, turn), conversationId, role: 'user' as const, content: `历史问题 ${turn}`, createdAt: at(turn * 2) },
    { id: `${conversationId}-t${pad(turn)}-v`, conversationId, role: 'assistant' as const, content: `历史回答 ${turn}`, createdAt: at(turn * 2 + 1) },
  ]).flat() });
  await page.addInitScript(id => {
    localStorage.setItem('dovun.conversationId', id);
    (window as any).__REACT_GRAB_DISABLED__ = true;
    // Record workspace change events as the page receives them (the app's own listener is unchanged).
    const Native = window.EventSource;
    (window as any).__workspaceChanges = [];
    window.EventSource = class extends Native {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        this.addEventListener('change', event => (window as any).__workspaceChanges.push((event as MessageEvent).data));
      }
    } as typeof EventSource;
  }, conversationId);
});
test.afterAll(() => db.$disconnect());

/** Top of a turn relative to the thread's scroll viewport. */
const turnTop = (page: Page, id: string) => page.locator('[data-chat-scroll]').evaluate((scroll, id) => {
  const row = scroll.querySelector(`[data-assistant-turn="${CSS.escape(id)}"]`);
  return row ? row.getBoundingClientRect().top - scroll.getBoundingClientRect().top : null;
}, id);

/** First turn whose bottom is below the viewport top, the same rule the thread anchors on. */
const firstVisibleTurn = (page: Page) => page.locator('[data-chat-scroll]').evaluate(scroll => {
  const top = scroll.getBoundingClientRect().top;
  return Array.from(scroll.querySelectorAll<HTMLElement>('[data-assistant-turn]')).find(row => row.dataset.assistantTurn && row.getBoundingClientRect().bottom > top)?.dataset.assistantTurn ?? '';
});

const turnIds = (page: Page) => page.locator('[data-assistant-turn]').evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.assistantTurn ?? ''));

test('long work conversation loads a bounded window, pages back without jumping, and ignores unrelated task events', async ({ page, request }) => {
  test.setTimeout(90_000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const snapshots: string[] = [];
  page.on('request', item => { if (snapshotUrl.test(item.url()) && item.url().includes(conversationId)) snapshots.push(item.url()); });
  // Hold each older page until the test has measured the anchor, so the measurement cannot race the response.
  let release: () => void = () => {};
  let gate = Promise.resolve();
  const historyRequests: string[] = [];
  await page.route(historyUrl, async route => { historyRequests.push(route.request().url()); await gate; await route.continue(); });
  const holdNextPage = () => { gate = new Promise(resolve => { release = resolve; }); };
  // Time flows normally; the test only fast-forwards it to flush the 300 ms event coalescing.
  await page.clock.install();

  holdNextPage();
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  const scroll = panel.locator('[data-chat-scroll]');
  await expect(panel.getByText(`历史回答 ${TURNS - 1}`, { exact: true })).toBeVisible();

  // First read is bounded: limit in the URL, only the latest turns in the DOM.
  expect(snapshots[0]).toMatch(/[?&]limit=40(&|$)/);
  expect(snapshots.every(url => /[?&](limit|from)=/.test(url))).toBe(true);
  const firstIds = await turnIds(page);
  expect(firstIds.length).toBeGreaterThan(0);
  // Each stored row is its own turn here (user and assistant alternate), so 40 rows → at most 41 turns.
  expect(firstIds.length).toBeLessThanOrEqual(41);
  await expect(panel.locator(`[data-assistant-turn="${turnId(conversationId, 0)}"]`)).toHaveCount(0);
  const oldestLoaded = Number(firstIds[0].slice(-6, -2));
  await expect(panel.getByTestId('assistant-history-more')).toBeAttached();

  // Scroll up: the older page is requested once the list settles near the top.
  // The scroller only unpins after an upward intent (wheel/touch/key), as with a real reader.
  // A bubbling wheel event marks that intent on desktop and phone alike; the scroll itself follows.
  await scroll.evaluate(element => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true }));
    element.scrollTop = 0;
  });
  await expect.poll(() => historyRequests.length).toBe(1);
  const anchorId = await firstVisibleTurn(page);
  expect(anchorId).not.toBe('');
  const anchorTop = await turnTop(page, anchorId);
  release();
  const olderTurn = turnId(conversationId, oldestLoaded - 1);
  await expect(panel.locator(`[data-assistant-turn="${olderTurn}"]`)).toBeAttached();
  // The same turn stays where the reader left it once the older page is above it.
  await expect.poll(async () => Math.abs((await turnTop(page, anchorId))! - anchorTop!)).toBeLessThanOrEqual(2);
  expect(await scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  let ids = await turnIds(page);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.length).toBeGreaterThan(firstIds.length);
  expect(ids.slice(-firstIds.length)).toEqual(firstIds);

  // The visible button is the fallback entry and loads the next older page.
  holdNextPage();
  const beforeButton = ids.length;
  await panel.getByTestId('assistant-history-more').getByRole('button').click();
  await expect.poll(() => historyRequests.length).toBeGreaterThanOrEqual(2);
  release();
  await expect.poll(async () => (await turnIds(page)).length).toBeGreaterThan(beforeButton);
  ids = await turnIds(page);
  expect(new Set(ids).size).toBe(ids.length);
  const pagedOldest = ids[0];

  // An unrelated task change reaches the page but does not re-read the conversation.
  const before = { snapshots: snapshots.length, changes: await page.evaluate(() => (window as any).__workspaceChanges.length as number) };
  const created = await request.post(`${api}/api/v1/commands`, { data: { requestId: randomUUID(), commands: [{ kind: 'task.create', input: { title: '与对话无关的任务' } }] } });
  expect(created.ok(), await created.text()).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceChanges.length as number)).toBeGreaterThan(before.changes);
  // Fire any pending coalescing timer now instead of waiting a fixed time.
  await page.clock.runFor(1_000);
  expect(snapshots.length).toBe(before.snapshots);
  // Barrier: a focus reload is a known re-read. A reload scheduled by the task event would
  // have been issued before it, so after the focus reload completes exactly one new read is allowed.
  const focusReload = page.waitForResponse(item => snapshotUrl.test(item.url()) && item.url().includes(conversationId));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const reload = (await focusReload).request();
  expect(snapshots.length).toBe(before.snapshots + 1);
  // The reload keeps the window start, so pages already read stay and are not fetched again.
  expect(reload.url()).toMatch(/[?&]from=/);

  // A new reply after reload appears once, and the older pages are still there.
  const last = Date.UTC(2026, 10, 1) + TURNS * 2000;
  await db.message.createMany({ data: [
    { id: `${conversationId}-z-new-u`, conversationId, role: 'user', content: '新的问题', createdAt: new Date(last + 1000).toISOString() },
    { id: `${conversationId}-z-new-v`, conversationId, role: 'assistant', content: '新的回答', createdAt: new Date(last + 2000).toISOString() },
  ] });
  const appended = page.waitForResponse(item => snapshotUrl.test(item.url()) && item.url().includes(conversationId));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await appended;
  await expect(panel.getByText('新的回答', { exact: true })).toHaveCount(1);
  ids = await turnIds(page);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids[0]).toBe(pagedOldest);
  expect(ids.slice(-2)).toEqual([`${conversationId}-z-new-u`, `${conversationId}-z-new-v`]);
  expect(errors).toEqual([]);
});
