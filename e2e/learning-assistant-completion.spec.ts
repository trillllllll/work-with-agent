import { assistantMenuItem, assistantHeaderAction } from './assistant-toolbar.js';
import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';

// Needs the learning model fixture and isolated server from playwright.learning-assistant.config.ts.
test.skip(process.env.LEARNING_WORKFLOW_E2E !== '1', 'Run with playwright.learning-assistant.config.ts');
const api = process.env.E2E_API_URL!;
async function write(request: APIRequestContext, path: string, data: object) {
  const response = await request.post(`${api}${path}`, { data });
  expect(response.ok(), await response.text()).toBe(true); return (await response.json()).data;
}
async function seed(request: APIRequestContext, shape = '<g data-node-id="closure"><rect x="20" y="20" width="200" height="60"/><text x="30" y="55">闭包知识点</text></g>') {
  const title = `对话学习 ${randomUUID().slice(0, 8)}`;
  const created = await write(request, '/api/v1/commands', { requestId: randomUUID(), commands: [
    { kind: 'learning.map.create', clientRef: 'map', input: { title, goal: '在对话里连续学习' } },
    { kind: 'learning.node.create', clientRef: 'node', input: { mapId: { $ref: 'map' }, parentId: null, kind: 'item', title: '闭包知识点', detail: '保存原始答案和题目版本。', status: 'learning', sortOrder: 0 } },
    { kind: 'learning.figure.save', input: { mapId: { $ref: 'map' }, nodeRefs: { closure: { $ref: 'node' } }, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 120">${shape}</svg>` } },
  ] });
  return { mapId: created.results[0].id as string, nodeId: created.results[1].id as string, title };
}
async function openStudy(page: Page) {
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const panel = page.getByTestId('ai-assistant');
  await panel.getByTestId('assistant-more-actions').click();
  await page.getByRole('menuitem', { name: '学习助手', exact: true }).click();
  await expect(panel.getByTestId('study-topic-bar')).toBeVisible(); return panel;
}
async function selectTopic(page: Page, title: string) {
  await page.getByTestId('study-topic-bar').getByRole('button', { name: '切换主题', exact: true }).click();
  await page.getByRole('menuitem').filter({ hasText: title }).click();
  await expect(page.getByTestId('study-topic-bar').getByRole('button', { name: '切换主题', exact: true })).toContainText(title);
}
async function send(page: Page, text: string) {
  const panel = page.getByTestId('ai-assistant');
  await panel.getByRole('textbox', { name: '向 AI 提问' }).fill(text);
  const sent = page.waitForRequest(request => request.url().endsWith('/api/chat') && request.method() === 'POST');
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  return (await sent).postDataJSON();
}
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('dovun.theme', 'light'); (window as any).__REACT_GRAB_DISABLED__ = true; });
});

test('both built-in assistants share one header and a maximum of three controls per region', async ({ page, request }) => {
  const topic = await seed(request);
  await page.setViewportSize({ width: 390, height: 740 });
  const panel = await openStudy(page);
  await selectTopic(page, topic.title);
  const regionCounts = () => panel.locator('[data-chat-tools-region]').evaluateAll(nodes =>
    nodes.map(node => [node.getAttribute('data-chat-tools-region'), node.querySelectorAll('button').length]),
  );
  await expect(panel.locator('header.assistant-header')).toHaveCount(1);
  expect(await regionCounts()).toEqual([['header', 3], ['study', 3], ['composer', 3]]);
  const dock = panel.getByTestId('study-topic-bar');
  expect((await dock.boundingBox())!.y).toBeGreaterThan((await panel.locator('[data-chat-scroll]').boundingBox())!.y);
  expect((await dock.boundingBox())!.y).toBeLessThan((await panel.getByTestId('assistant-context').boundingBox())!.y);
  await expect(page.getByTestId('study-briefing')).toHaveCount(0);
  await dock.getByRole('button', { name: /主图/ }).click();
  const figure = page.getByTestId('study-figure-sheet');
  await expect(figure.locator('[data-figure-status]')).toBeVisible();
  await figure.getByRole('button', { name: '收起', exact: true }).click();

  const more = dock.getByTestId('study-more-actions');
  await more.click();
  const menu = page.getByRole('menu');
  await expect(menu.getByText('复习资料', { exact: true })).toBeVisible();
  await expect(menu.getByText('学习主题', { exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: '学习简报', exact: true }).click();
  await expect(page.getByTestId('study-briefing')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();

  await (await assistantMenuItem(page, '工作助手')).click();
  await expect(panel.getByTestId('study-topic-bar')).toHaveCount(0);
  expect(await regionCounts()).toEqual([['header', 3], ['composer', 3]]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('guided learning starts from the welcome block and remains available in learning tools', async ({ page, request }) => {
  const topic = await seed(request);
  const panel = await openStudy(page);
  await selectTopic(page, topic.title);
  const welcome = panel.locator('.dovun-assistant-welcome');
  await expect(welcome.getByRole('heading', { name: '想学什么？' })).toBeVisible();
  const guided = welcome.getByRole('button', { name: '跟我学', exact: true });
  await expect(guided).toBeVisible();
  expect((await guided.boundingBox())!.y).toBeGreaterThan((await welcome.locator('p').boundingBox())!.y);
  expect((await guided.boundingBox())!.y).toBeLessThan((await panel.locator('.dovun-assistant-suggestions').boundingBox())!.y);
  await panel.getByTestId('study-more-actions').click();
  await expect(page.getByRole('menuitem', { name: '跟我学', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await guided.click();
  await expect(page.getByTestId('guided-start')).toBeVisible();
});

test('topic conversation, live node card, figure keyboard navigation and archive survive refresh', async ({ page, request, isMobile }, testInfo) => {
  const topic = await seed(request); const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await openStudy(page); await selectTopic(page, topic.title);
  const body = await send(page, `学习卡片验收 nodeId=${topic.nodeId}`);
  expect(body.learningMapId).toBe(topic.mapId);
  const card = page.getByTestId('learning-card-node'); await expect(card).toBeVisible();
  await card.getByRole('button', { name: '在主图中看', exact: true }).click();
  const figure = page.getByTestId('study-figure-sheet'); await expect(figure).toBeVisible();
  await expect(figure.locator('[data-node-id]')).toHaveAttribute('data-status', 'learning');
  const colours = await figure.locator('rect').evaluate(element => {
    const context = document.createElement('canvas').getContext('2d')!;
    context.fillStyle = getComputedStyle(element).getPropertyValue('--tag-blue-bg'); const expected = context.fillStyle;
    context.fillStyle = getComputedStyle(element).fill; return { expected, actual: context.fillStyle };
  });
  expect(colours.actual).toBe(colours.expected);
  await figure.locator('[data-node-id]').focus(); await page.keyboard.press('Enter');
  await expect(page.getByTestId('figure-node-detail')).toContainText('闭包知识点');
  await page.screenshot({ path: testInfo.outputPath('study-figure.png') });
  await page.keyboard.press('Escape'); await expect(figure).not.toBeVisible();
  const input = page.getByRole('textbox', { name: '向 AI 提问' }); await input.focus(); await page.keyboard.type('m'); await expect(figure).not.toBeVisible(); await input.fill('');
  await input.blur(); await page.keyboard.press('m'); await expect(figure).toBeVisible(); await page.keyboard.press('Escape');
  await page.reload();
  if (!await page.getByTestId('ai-assistant').isVisible()) await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  await expect(page.getByTestId('learning-card-node')).toBeVisible();
  await page.getByTestId('learning-card-node').getByRole('button', { name: '看笔记', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`map=${topic.mapId}.*node=${topic.nodeId}`));
  if (!isMobile) await (await assistantHeaderAction(page, /^(关闭聊天|返回学习)$/)).click();
  await expect(page.getByTestId('learning-workspace')).toBeVisible();
  await page.getByTestId('learning-archive-figure').getByRole('button', { name: '学习主图', exact: true }).click();
  await expect(page.getByTestId('learning-archive-figure').getByTestId('learning-figure')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});

test('a formal practice has one editor, preserves an unknown submit and resumes inside chat', async ({ page, request, context }, testInfo) => {
  const topic = await seed(request);
  const { job } = await write(request, '/api/v1/learning/practice/generate', { requestId: randomUUID(), mapId: topic.mapId, nodeIds: [topic.nodeId], count: 2, types: ['single'], difficulty: 'easy', mode: 'knowledge' });
  await expect.poll(async () => (await (await request.get(`${api}/api/v1/learning/jobs/${job.id}`)).json()).data.state, { timeout: 45_000 }).toBe('succeeded');
  await openStudy(page); await selectTopic(page, topic.title);
  await send(page, `学习卡片验收 jobId=${job.id}`);
  await expect(page.getByTestId('practice-candidate')).toBeVisible();
  await send(page, `学习卡片验收 jobId=${job.id}`);
  const card = page.getByTestId('learning-card-practice').last();
  await expect(card.getByTestId('practice-editor-occupied')).toBeVisible();
  await page.getByTestId('learning-card-practice').first().getByRole('button', { name: '收起', exact: true }).click();
  await card.getByRole('button', { name: '重试', exact: true }).click();
  await expect(card.getByTestId('practice-candidate')).toBeVisible();
  await card.getByRole('button', { name: '采用并开始', exact: true }).click();
  await expect(card.getByTestId('practice-question')).toBeVisible();
  const competing = await context.newPage();
  const jobRead = (await (await request.get(`${api}/api/v1/learning/jobs/${job.id}`)).json()).data;
  await competing.goto(`/#/learning?map=${topic.mapId}&session=${jobRead.adoptedSessionId}`);
  await expect(competing.getByTestId('practice-editor-occupied').first()).toBeVisible();
  expect(await competing.getByTestId('practice-session').count()).toBe(0);
  let release: () => void = () => {}; const gate = new Promise<void>(resolve => { release = resolve; });
  let accepted: () => void = () => {}; const submitted = new Promise<void>(resolve => { accepted = resolve; });
  await page.route('**/api/v1/learning/practice/items/*/submit', async route => { const response = await route.fetch(); accepted(); await gate; await route.fulfill({ response }); });
  await card.getByTestId('practice-question').getByRole('radio').first().check();
  await card.getByTestId('practice-submit').click();
  await submitted;
  await card.getByRole('button', { name: '收起', exact: true }).click();
  await competing.getByTestId('practice-editor-occupied').first().getByRole('button', { name: '重试', exact: true }).click();
  expect(await competing.getByTestId('practice-session').count()).toBe(0);
  release();
  await expect.poll(async () => {
    if (await competing.getByTestId('practice-session').count()) return 1;
    await competing.getByTestId('practice-editor-occupied').first().getByRole('button', { name: '重试', exact: true }).click();
    return competing.getByTestId('practice-session').count();
  }).toBe(1);
  await expect(competing.getByTestId('practice-feedback')).toContainText('正确');
  await competing.close();
  await card.getByRole('button', { name: '在对话中练习', exact: true }).click();
  await expect(card.getByTestId('practice-feedback')).toContainText('正确');
  await page.screenshot({ path: testInfo.outputPath('chat-practice.png') });
  await page.reload();
  if (!await page.getByTestId('ai-assistant').isVisible()) await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const restored = page.getByTestId('learning-card-practice').last(); await restored.getByRole('button', { name: '在对话中练习', exact: true }).click(); await expect(restored.getByTestId('practice-feedback')).toBeVisible();
  const read = await (await request.get(`${api}/api/v1/learning/jobs/${job.id}`)).json();
  const session = (await (await request.get(`${api}/api/v1/learning/practice/sessions/${read.data.adoptedSessionId}`)).json()).data;
  expect(session.items[0].attempts).toHaveLength(1); expect(session.items[0].draft.submitted).toBe(true);
});

test('a delayed topic selection cannot override a newer choice or an identity switch', async ({ page, request }) => {
  const a = await seed(request), b = await seed(request);
  await openStudy(page);
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/conversations?identityId=study&learningMapId=${a.mapId}`, async route => { await gate; await route.continue(); });
  await page.getByTestId('study-topic-bar').getByRole('button', { name: '切换主题', exact: true }).click();
  await page.getByRole('menuitem').filter({ hasText: a.title }).click();
  await selectTopic(page, b.title); release();
  await expect(page.getByTestId('study-topic-bar').getByRole('button', { name: '切换主题', exact: true })).toContainText(b.title);
  const body = await send(page, '继续当前主题'); expect(body.learningMapId).toBe(b.mapId);
  await expect(page.getByText('可以先回看当前题目的考点，再比较你的思路；这是一条学习辅导验收回复。', { exact: true })).toBeVisible();
  await page.unroute(`**/api/conversations?identityId=study&learningMapId=${a.mapId}`);
  const identityGate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/conversations?identityId=study&learningMapId=${a.mapId}`, async route => { await identityGate; await route.continue(); });
  await page.getByTestId('study-topic-bar').getByRole('button', { name: '切换主题', exact: true }).click();
  await page.getByRole('menuitem').filter({ hasText: a.title }).click();
  await page.getByTestId('ai-assistant').getByTestId('assistant-more-actions').click();
  await page.getByRole('menuitem', { name: '工作助手', exact: true }).click();
  const returned = page.waitForResponse(response => response.url().includes(`learningMapId=${a.mapId}`)); release(); await returned;
  const work = await send(page, '继续工作'); expect(work.identityId).toBe('work'); expect(work.learningMapId).toBeUndefined();
});

async function seedWide(request: APIRequestContext) {
  const title = `宽主图 ${randomUUID().slice(0, 8)}`;
  const node = (ref: string, name: string) => ({ kind: 'learning.node.create', clientRef: ref, input: { mapId: { $ref: 'map' }, parentId: null, kind: 'item', title: name, detail: `${name}的合成笔记。`, status: 'learning', sortOrder: 0 } });
  const shape = (id: string, x: number, name: string) => `<g data-node-id="${id}"><rect x="${x}" y="170" width="200" height="60"/><text x="${x + 20}" y="205">${name}</text></g>`;
  const created = await write(request, '/api/v1/commands', { requestId: randomUUID(), commands: [
    { kind: 'learning.map.create', clientRef: 'map', input: { title, goal: '验证主图缩放' } },
    node('near', '近端知识点'), node('far', '远端知识点'),
    { kind: 'learning.figure.save', input: { mapId: { $ref: 'map' }, nodeRefs: { near: { $ref: 'near' }, far: { $ref: 'far' } },
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 410">${shape('near', 40, '近端知识点')}${shape('far', 1040, '远端知识点')}</svg>` } },
  ] });
  return { mapId: created.results[0].id as string, farId: created.results[2].id as string, title };
}

function drawingBounds(viewport: Locator) {
  return viewport.evaluate(element => {
    const box = element.getBoundingClientRect(), svg = element.querySelector('svg')!.getBoundingClientRect();
    return { x: svg.left - box.left, y: svg.top - box.top, width: svg.width, height: svg.height };
  });
}

async function expectDrawingBounds(viewport: Locator, expected: Awaited<ReturnType<typeof drawingBounds>>) {
  await expect.poll(async () => {
    const actual = await drawingBounds(viewport);
    return Math.max(...(['x', 'y', 'width', 'height'] as const).map(key => Math.abs(actual[key] - expected[key])));
  }).toBeLessThan(0.025);
}

test('the learning figure remembers a panned map after leaving and refreshing, scoped to the map and SVG revision', async ({ page, request, isMobile, browserName }) => {
  if (isMobile) await page.setViewportSize({ width: browserName === 'webkit' ? 390 : 320, height: 844 });
  const a = await seedWide(request), b = await seedWide(request);
  const map = page.getByTestId('learning-knowledge-map'), inline = map.getByTestId('learning-figure-viewport');
  async function visit(topic: typeof a) {
    await page.goto(`/#/learning?map=${topic.mapId}`);
    await expect(map).toHaveAttribute('aria-label', new RegExp(topic.title));
    await expect(inline.locator('svg')).toBeVisible();
    await expect(page.getByTestId('learning-figure-fullscreen')).toHaveCount(0);
  }
  await visit(a);
  const initial = await drawingBounds(inline);
  await inline.press('+'); await inline.press('+');
  const zoomed = await drawingBounds(inline);
  expect(zoomed.width).toBeGreaterThan(initial.width * 1.5);
  if (isMobile) await inline.press('ArrowRight');
  else {
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some(key => key.includes('figure-viewport')))).toBe(true);
    const writes = await page.evaluateHandle(() => {
      const setItem = Storage.prototype.setItem;
      let count = 0;
      Storage.prototype.setItem = function(key, value) {
        if (key.includes('figure-viewport')) count++;
        setItem.call(this, key, value);
      };
      return { count: () => count, stop: () => { Storage.prototype.setItem = setItem; } };
    });
    await inline.scrollIntoViewIfNeeded();
    const bounds = (await inline.boundingBox())!;
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x - 60, y, { steps: 10 });
    expect(await writes.evaluate(tracker => tracker.count())).toBe(0);
    await page.mouse.up();
    expect(await writes.evaluate(tracker => tracker.count())).toBe(1);
    await writes.evaluate(tracker => tracker.stop());
  }
  const panned = await drawingBounds(inline);
  expect(panned.x).toBeLessThan(zoomed.x - 20);
  await visit(b);
  await expectDrawingBounds(inline, initial);
  await visit(a);
  await expectDrawingBounds(inline, panned);
  const full = page.getByTestId('learning-figure-fullscreen');
  const fullViewport = full.getByTestId('learning-figure-viewport');
  const more = map.getByRole('button', { name: '更多视图操作', exact: true });
  async function openFull() {
    await more.click();
    await page.getByRole('menuitem', { name: '全图展示', exact: true }).click();
    await expect(fullViewport).toBeFocused();
  }
  await openFull();
  await fullViewport.press('+'); await fullViewport.press('ArrowLeft');
  const fullPanned = await drawingBounds(fullViewport);
  await page.reload();
  await expectDrawingBounds(inline, panned);
  await expect(inline.locator('[data-figure-selected]')).toHaveCount(0);
  await expect(full).toHaveCount(0);
  await openFull();
  await expectDrawingBounds(fullViewport, fullPanned);
  await full.getByRole('button', { name: '退出全图', exact: true }).click();
  await expect(more).toBeFocused();
  await expectDrawingBounds(inline, panned);
  if (isMobile) {
    const screen = page.viewportSize()!;
    const width = () => inline.evaluate(element => element.clientWidth);
    const previousWidth = await width();
    await page.setViewportSize({ ...screen, width: screen.width === 320 ? 390 : 320 });
    await expect.poll(width).not.toBe(previousWidth);
    const nextWidth = await width();
    const centeredX = panned.x + (nextWidth - previousWidth) / 2;
    const clampedX = Math.min(8, Math.max(nextWidth - 8 - panned.width, centeredX));
    await expect.poll(async () => Math.abs((await drawingBounds(inline)).x - clampedX)).toBeLessThan(0.025);
    expect(Math.abs((await drawingBounds(inline)).width - panned.width)).toBeLessThan(0.025);
    await page.setViewportSize(screen);
    await expectDrawingBounds(inline, panned);
  }

  // Save exactly the same SVG in a new revision, so markup or size cannot distinguish the versions.
  const readFigure = async () => {
    const response = await request.get(`${api}/api/v1/learning/maps/${a.mapId}`);
    expect(response.ok()).toBe(true);
    return (await response.json()).data.figure as { revision: number; svg: string };
  };
  const figure = await readFigure();
  await write(request, '/api/v1/commands', { requestId: randomUUID(), commands: [{
    kind: 'learning.figure.save', expectedRevision: figure.revision, input: { mapId: a.mapId, svg: figure.svg },
  }] });
  const nextFigure = await readFigure();
  expect(nextFigure.revision).toBe(figure.revision + 1);
  expect(nextFigure.svg).toBe(figure.svg);
  await page.reload();
  await expectDrawingBounds(inline, initial);
  await inline.press('+');
  await inline.press('0');
  await expect(inline).toHaveAttribute('data-fitted', '');
  const fit = await drawingBounds(inline);
  await page.reload();
  await expectDrawingBounds(inline, fit);
  await expect(inline).toHaveAttribute('data-fitted', '');
});

test('the figure zooms, fits, opens a full view and restores the sheet view and selection', async ({ page, request, isMobile, browserName }) => {
  if (isMobile) await page.setViewportSize({ width: browserName === 'webkit' ? 390 : 320, height: 844 });
  const topic = await seedWide(request); const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await openStudy(page); await selectTopic(page, topic.title);
  await page.getByTestId('study-topic-bar').getByRole('button', { name: /主图/ }).click();
  const sheet = page.getByTestId('study-figure-sheet');
  const inline = sheet.getByTestId('learning-figure-viewport');
  const controls = sheet.getByRole('group', { name: '主图视图', exact: true });
  await expect(controls.getByRole('button')).toHaveCount(3);
  const zoomOut = controls.getByRole('button', { name: '缩小', exact: true }), zoomIn = controls.getByRole('button', { name: '放大', exact: true });
  const more = controls.getByRole('button', { name: '更多视图操作', exact: true });
  const zoom = async (viewport = inline) => Number(await viewport.getAttribute('data-zoom'));
  const contained = (viewport = inline) => viewport.evaluate(element => {
    const box = element.getBoundingClientRect(), svg = element.querySelector('svg')!.getBoundingClientRect();
    return svg.left >= box.left - 1 && svg.right <= box.right + 1 && svg.top >= box.top - 1 && svg.bottom <= box.bottom + 1;
  });

  // Opening view: whole figure on a desktop sheet, a readable 45% on a phone (no unreadable thumbnail).
  if (isMobile) {
    await expect(inline).toHaveAttribute('data-zoom', '45');
    await expect(inline).not.toHaveAttribute('data-fitted', /.*/);
    expect(await inline.evaluate(element => getComputedStyle(element).touchAction)).toBe('pan-y');
    for (const button of [zoomOut, zoomIn, more]) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(32);
  } else {
    await expect(inline).toHaveAttribute('data-fitted', '');
    await expect(zoomOut).toHaveAttribute('aria-disabled', 'true');
    expect(await contained()).toBe(true);
  }
  const controlsBox = (await controls.boundingBox())!, sheetBox = (await sheet.boundingBox())!;
  expect(controlsBox.x + controlsBox.width).toBeLessThanOrEqual(sheetBox.x + sheetBox.width + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

  // Zoom in / out by buttons and fit to window from the more menu.
  const svgWidth = () => inline.locator('svg').evaluate(svg => svg.getBoundingClientRect().width);
  const before = await zoom(), beforeWidth = await svgWidth();
  await zoomIn.click(); await expect.poll(() => zoom()).toBeGreaterThan(before);
  expect(Math.abs(await svgWidth() - beforeWidth * 1.25)).toBeLessThan(1);
  await expect(zoomOut).toHaveAttribute('aria-disabled', 'false');
  await zoomOut.click(); await expect.poll(() => zoom()).toBeLessThan(before + 1);
  expect(Math.abs(await svgWidth() - beforeWidth)).toBeLessThan(1);
  await more.click();
  await page.getByRole('menuitemcheckbox', { name: '适应窗口', exact: true }).click();
  await expect(inline).toHaveAttribute('data-fitted', '');
  expect(await contained()).toBe(true);
  await expect(more).toBeFocused();

  await inline.press('+'); await inline.press('+'); await inline.press('ArrowRight');
  const beforeClose = await drawingBounds(inline);
  await sheet.getByRole('button', { name: '收起', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await page.getByTestId('study-topic-bar').getByRole('button', { name: /主图/ }).click();
  await expectDrawingBounds(inline, beforeClose);
  await expect(page.getByTestId('learning-figure-fullscreen')).toHaveCount(0);
  await inline.press('0');

  // Keyboard: + zooms, 0 fits, Enter on a node selects it; the sheet keeps the detail card.
  await inline.focus(); await page.keyboard.press('+');
  await expect(inline).not.toHaveAttribute('data-fitted', /.*/);
  await page.keyboard.press('0'); await expect(inline).toHaveAttribute('data-fitted', '');
  // Tab focus on a partially visible drawing reveals each point before activation.
  await inline.press('+');
  const near = inline.getByRole('button', { name: /^近端知识点/ }), far = inline.getByRole('button', { name: /^远端知识点/ });
  await near.focus(); await near.press('Tab');
  await expect(far).toBeFocused();
  const visibleBox = (await inline.boundingBox())!, focusedBox = (await far.boundingBox())!;
  expect(focusedBox.x).toBeGreaterThanOrEqual(visibleBox.x);
  expect(focusedBox.x + focusedBox.width).toBeLessThanOrEqual(visibleBox.x + visibleBox.width + 1);
  await page.keyboard.press('Enter');
  await expect(sheet.getByTestId('figure-node-detail')).toContainText('远端知识点');

  // Remember a zoomed view, open the full view, change it there, and come back.
  await zoomIn.click();
  const saved = { zoom: await inline.getAttribute('data-zoom'), transform: await inline.locator('.figure-layer').evaluate(element => (element as HTMLElement).style.transform) };
  await more.click();
  await page.getByRole('menuitem', { name: '全图展示', exact: true }).click();
  const full = page.getByTestId('learning-figure-fullscreen');
  await expect(full).toBeVisible();
  const fullViewport = full.getByTestId('learning-figure-viewport');
  await expect(fullViewport).toHaveAttribute('data-fitted', '');
  await expect(fullViewport).toBeFocused();
  expect(await contained(fullViewport)).toBe(true);
  const fullBox = (await full.boundingBox())!, viewport = page.viewportSize()!;
  expect(fullBox.width).toBeGreaterThanOrEqual(viewport.width - 1); expect(fullBox.height).toBeGreaterThanOrEqual(viewport.height - 1);
  await expect(full.getByTestId('figure-node-detail')).toContainText('远端知识点');
  await expect(full.locator('[data-node-id][aria-label^="远端知识点"] [data-figure-selected]')).toHaveCount(1);
  await full.getByRole('button', { name: '放大', exact: true }).click();
  await expect(fullViewport).not.toHaveAttribute('data-fitted', /.*/);
  await fullViewport.press('ArrowRight');
  const fullBeforeClose = await drawingBounds(fullViewport);
  await page.keyboard.press('m');  // M must not close the sheet underneath the full view
  await page.keyboard.press('Escape');
  await expect(full).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(inline).toHaveAttribute('data-zoom', saved.zoom!);
  expect(await inline.locator('.figure-layer').evaluate(element => (element as HTMLElement).style.transform)).toBe(saved.transform);
  await expect(sheet.getByTestId('figure-node-detail')).toContainText('远端知识点');
  await expect(more).toBeFocused();

  // Learning actions still work from the full view: 看笔记 leaves both layers and opens the note.
  await more.click();
  await page.getByRole('menuitem', { name: '全图展示', exact: true }).click();
  await expectDrawingBounds(fullViewport, fullBeforeClose);
  await expect(fullViewport).toBeFocused();
  await full.getByTestId('figure-node-detail').getByRole('button', { name: '看笔记', exact: true }).click();
  await expect(full).toHaveCount(0); await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`map=${topic.mapId}.*node=${topic.farId}`));
  expect(errors).toEqual([]);
});

// Synthetic topic whose figure declares relationships with data-edge-* (see readFigureRelations).
async function seedDeclared(request: APIRequestContext, declare = true) {
  const title = `系统图 ${randomUUID().slice(0, 8)}`;
  const node = (ref: string, name: string) => ({ kind: 'learning.node.create', clientRef: ref, input: { mapId: { $ref: 'map' }, parentId: null, kind: 'item', title: name, detail: `${name}的合成说明。`, status: 'review', sortOrder: 0 } });
  const box = (id: string, x: number, name: string) => `<g data-node-id="${id}"><rect x="${x}" y="40" width="160" height="50"/><text x="${x + 12}" y="70">${name}</text></g>`;
  const edge = declare ? '<g data-edge-from="svc" data-edge-to="store" data-edge-kind="dashed" data-edge-label="写入"><path d="M180 65H260" stroke="#888" stroke-dasharray="4 3" fill="none"/></g><g data-legend-kind="dashed" data-legend-label="服务链路"/>'
    : '<path d="M180 65H260" stroke="#888" stroke-dasharray="4 3" fill="none"/>';
  const created = await write(request, '/api/v1/commands', { requestId: randomUUID(), commands: [
    { kind: 'learning.map.create', clientRef: 'map', input: { title, goal: '验证学习地图主区' } },
    node('svc', '服务节点'), node('store', '存储节点'),
    { kind: 'learning.figure.save', input: { mapId: { $ref: 'map' }, nodeRefs: { svc: { $ref: 'svc' }, store: { $ref: 'store' } },
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 460 130">${box('svc', 20, '服务节点')}${edge}${box('store', 260, '存储节点')}</svg>` } },
  ] });
  return { mapId: created.results[0].id as string, svcId: created.results[1].id as string, storeId: created.results[2].id as string, title };
}

test('the learning map shows the figure with directory, declared relationships and the original entry', async ({ page, request, isMobile }) => {
  const topic = await seedDeclared(request); const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`/#/learning?map=${topic.mapId}`);
  const map = page.getByTestId('learning-knowledge-map'); await expect(map).toBeVisible();
  // The generated outline/tree chart and search are on demand, not a second diagram under the authored figure.
  await expect(page.getByTestId('learning-legacy')).toHaveCount(0);
  await expect(page.locator('.learning-map-chart')).toHaveCount(0);
  const legacy = page.getByTestId('learning-legacy-toggle');
  await expect(legacy).toHaveAttribute('aria-expanded', 'false');
  await legacy.click();
  await expect(page.getByTestId('learning-legacy').getByTestId('learning-search')).toBeVisible();
  await legacy.click();
  await expect(page.getByTestId('learning-legacy')).toHaveCount(0);
  // Mastery starts off: the drawn point keeps its saved status but is painted neutrally.
  const figure = map.getByTestId('learning-figure-frame-inline');
  await expect(figure.getByTestId('learning-figure')).toHaveAttribute('data-mastery', 'off');
  await expect(figure.locator('[data-figure-status=review]').first()).toBeVisible();
  if (isMobile) await map.getByRole('button', { name: '目录', exact: true }).click();
  const directory = page.getByTestId('learning-map-directory');
  await directory.getByRole('button', { name: '服务节点' }).click();
  const detail = map.getByTestId('learning-map-detail');
  await expect(detail).toContainText('服务节点');
  await expect(detail.getByTestId('learning-map-relations')).toContainText('写入 → 存储节点');
  await expect(detail.getByTestId('learning-map-relations')).toContainText('服务链路');
  await expect(figure.locator('[data-edge-from][data-figure-emphasis]')).toHaveCount(1);
  await map.getByRole('button', { name: '掌握状态', exact: true }).click();
  await expect(figure.getByTestId('learning-figure')).not.toHaveAttribute('data-mastery', /.*/);
  await detail.getByRole('button', { name: '打开知识条目', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`map=${topic.mapId}.*node=${topic.svcId}`));
  await expect(page.getByTestId('learning-workspace')).toBeVisible();
  await page.getByTestId('learning-workspace').getByRole('button', { name: '返回' }).first().click();
  await expect(page.getByTestId('learning-map-detail')).toContainText('服务节点');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});

test('an unlabelled figure renders as drawn and says it declares no relationships', async ({ page, request, isMobile }) => {
  const topic = await seedDeclared(request, false);
  await page.goto(`/#/learning?map=${topic.mapId}`);
  const map = page.getByTestId('learning-knowledge-map'); await expect(map).toBeVisible();
  await expect(map.getByTestId('learning-map-kinds')).toHaveCount(0);
  await expect(map.locator('[data-figure-dimmed]')).toHaveCount(0);
  if (isMobile) await map.getByRole('button', { name: '目录', exact: true }).click();
  await page.getByTestId('learning-map-directory').getByRole('button', { name: '存储节点' }).click();
  await expect(map.getByTestId('learning-map-no-relations')).toBeVisible();
  await expect(map.locator('[data-figure-dimmed]')).toHaveCount(0);
});

test('valid path and directly tagged shapes use saved mastery colours in both themes', async ({ page, request }) => {
  const shapes = ['<g data-node-id="closure"><path d="M20 20h200v60H20z" fill="red"/></g>', '<rect data-node-id="closure" x="20" y="20" width="200" height="60" fill="red"/>'];
  await openStudy(page);
  for (const shape of shapes) {
    const topic = await seed(request, shape); await selectTopic(page, topic.title);
    await page.getByTestId('study-topic-bar').getByRole('button', { name: /主图/ }).click();
    const figure = page.getByTestId('study-figure-sheet');
    for (const dark of [false, true]) {
      await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
      await expect(figure.locator('[data-figure-status]')).toHaveAttribute('data-figure-status', 'learning');
      const colours = await figure.locator('[data-figure-status]').evaluate(element => {
        const context = document.createElement('canvas').getContext('2d')!;
        context.fillStyle = getComputedStyle(element).getPropertyValue('--tag-blue-bg'); const expected = context.fillStyle;
        context.fillStyle = getComputedStyle(element).fill; return { expected, actual: context.fillStyle };
      });
      expect(colours.actual).toBe(colours.expected);
    }
    await figure.getByRole('button', { name: '收起', exact: true }).click();
  }
});

test('cached adoption and session actions wait for durable pending requests to restore', async ({ page, request }) => {
  const topic = await seed(request);
  const { job } = await write(request, '/api/v1/learning/practice/generate', { requestId: randomUUID(), mapId: topic.mapId, nodeIds: [topic.nodeId], count: 1, types: ['single'], difficulty: 'easy', mode: 'knowledge' });
  await expect.poll(async () => (await (await request.get(`${api}/api/v1/learning/jobs/${job.id}`)).json()).data.state, { timeout: 45_000 }).toBe('succeeded');
  const readyJob = (await (await request.get(`${api}/api/v1/learning/jobs/${job.id}`)).json()).data;
  await openStudy(page); await selectTopic(page, topic.title);
  const adoptionId = randomUUID();
  async function save(kind: string, id: string, value: object) {
    await page.evaluate(async ({ kind, id, value }) => {
      const preference = Object.keys(localStorage).map(key => { try { return JSON.parse(key); } catch { return null; } }).find(key => Array.isArray(key) && key[1] === 'ui' && key[2] === 'current-topic');
      const scope = preference[0];
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const opened = indexedDB.open('dovun-learning-v1', 1); opened.onupgradeneeded = () => { const store = opened.result.createObjectStore('records', { keyPath: 'key' }); store.createIndex('scope', 'scope'); }; opened.onsuccess = () => resolve(opened.result); opened.onerror = () => reject(opened.error); });
      await new Promise<void>((resolve, reject) => { const tx = db.transaction('records', 'readwrite'); tx.objectStore('records').put({ key: JSON.stringify([scope, kind, id]), scope, kind, id, value, updatedAt: Date.now() }); tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); }); db.close();
    }, { kind, id, value });
  }
  async function hold() {
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.get;
      const pending: Array<() => void> = [];
      let holding = true;
      IDBObjectStore.prototype.get = function (key) {
        const request = original.call(this, key);
        if (holding && this.transaction.mode === 'readonly' && /"(?:setup-pending|session-operation)"/.test(String(key))) {
          Object.defineProperty(request, 'onsuccess', { configurable: true, set(handler) { request.addEventListener('success', event => { const deliver = () => handler.call(request, event); if (holding) pending.push(deliver); else deliver(); }); } });
        }
        return request;
      };
      (window as any).__releaseRecoveryReads = () => { holding = false; for (const deliver of pending.splice(0)) deliver(); IDBObjectStore.prototype.get = original; };
    });
  }
  await save('setup-pending', `job:${job.id}`, { path: '/practice/start', body: { requestId: adoptionId, jobId: job.id, candidateRevision: readyJob.candidateRevision } });
  await hold(); await send(page, `学习卡片验收 jobId=${job.id}`);
  const card = page.getByTestId('learning-card-practice').last();
  await expect(card.getByRole('button', { name: '采用并开始', exact: true })).toBeDisabled();
  await page.evaluate(() => (window as any).__releaseRecoveryReads());
  const adoption = page.waitForRequest(request => request.url().endsWith('/practice/start') && request.method() === 'POST');
  await card.getByRole('button', { name: '重试', exact: true }).click();
  expect((await adoption).postDataJSON().requestId).toBe(adoptionId);
  await expect(card.getByTestId('practice-session')).toBeVisible();
  const adopted = (await (await request.get(`${api}/api/v1/learning/jobs/${job.id}`)).json()).data.adoptedSessionId;
  const session = (await (await request.get(`${api}/api/v1/learning/practice/sessions/${adopted}`)).json()).data;
  await card.getByRole('button', { name: '收起', exact: true }).click();
  const pauseId = randomUUID();
  await save('session-operation', adopted, { path: `/practice/sessions/${adopted}/update`, body: { requestId: pauseId, expectedRevision: session.revision, state: 'paused' } });
  await hold(); await card.getByRole('button', { name: '在对话中练习', exact: true }).click();
  await expect(card.getByRole('button', { name: '暂停练习', exact: true })).toBeDisabled();
  await page.evaluate(() => (window as any).__releaseRecoveryReads());
  const pause = page.waitForRequest(request => request.url().endsWith(`/sessions/${adopted}/update`) && request.method() === 'POST');
  await card.getByRole('button', { name: '重试', exact: true }).click();
  expect((await pause).postDataJSON().requestId).toBe(pauseId);
  await expect(card.getByText('本轮练习已暂停，继续后可作答。', { exact: true })).toBeVisible();
});

for (const topic of ['Pulsar 订阅确认', 'B+树叶页范围查找']) {
  test('guided unit resumes the same frozen question and answer across study chat and archive · '+topic, async ({page, request}) => {
    const title = topic+' '+randomUUID().slice(0,8);
    const created = await write(request, '/api/v1/commands', {requestId:randomUUID(),commands:[
      {kind:'learning.map.create',clientRef:'map',input:{title,goal:topic}},
      {kind:'learning.node.create',clientRef:'node',input:{mapId:{$ref:'map'},parentId:null,kind:'item',title:topic,detail:'合成课程笔记',status:'todo',sortOrder:0}},
      {kind:'learning.figure.save',input:{mapId:{$ref:'map'},nodeRefs:{point:{$ref:'node'}},svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60"><g data-node-id="point"><rect width="100" height="40"/></g></svg>'}},
    ]});
    const mapId=created.results[0].id as string;
    await openStudy(page);
    await selectTopic(page,title);
    await page.getByTestId('study-more-actions').click();
    await page.getByRole('menuitem',{name:'跟我学',exact:true}).click();
    const start=page.getByTestId('guided-start');
    await start.getByRole('button',{name:'开始本单元'}).click();
    const unit=page.getByTestId('guided-unit');
    await expect(unit).toHaveAttribute('data-phase','lesson',{timeout:45000});
    await expect(unit.getByTestId('learning-figure')).toBeVisible();
    await expect(unit.getByTestId('practice-question')).toHaveCount(0);
    const sessionId=await unit.getAttribute('data-session-id');
    await unit.getByRole('button',{name:'开始作答',exact:true}).click();
    const question=unit.getByTestId('practice-question');
    await expect(question).toBeVisible({timeout:45000});
    const questionId=await question.getAttribute('data-question-id');
    await expect(unit.getByTestId('guided-feedback')).toHaveCount(0);
    const draftSaved=page.waitForResponse(r=>r.url().endsWith('/draft')&&r.request().method()==='POST'&&r.ok());
    await question.getByRole('radio').first().check();
    await draftSaved;
    await page.goto('/#/learning?map='+mapId+'&session='+sessionId);
    await page.reload();
    const closeAssistant=await assistantHeaderAction(page,/^(关闭聊天|返回学习)$/);
    if(await closeAssistant.isVisible())await closeAssistant.click();
    await expect(unit).toHaveAttribute('data-session-id',sessionId!);
    await expect(question).toHaveAttribute('data-question-id',questionId!);
    await expect(question.getByRole('radio').first()).toBeChecked();
    await unit.getByTestId('practice-submit').click();
    await expect(unit.getByTestId('guided-feedback')).toContainText('参考答案');
    await unit.getByRole('button',{name:'根据本次作答继续'}).click();
    await expect(unit.getByTestId('guided-settlement')).toContainText('原始作答已保存 1 次');
    const state=await (await request.get(api+'/api/v1/learning/guided/'+sessionId)).json();
    expect(state.data.session.items).toHaveLength(1);
    expect(state.data.session.items[0].attempts).toHaveLength(1);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  });
}
