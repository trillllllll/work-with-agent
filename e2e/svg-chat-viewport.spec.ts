import type { CDPSession, Locator, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { expect, test } from './fixtures.js';
import { sanitizeSvg } from '../server/src/agent/svg-sanitize.js';
import type { HarnessView } from '../server/src/node-agent/harness-protocol.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const drawings = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 210"><rect x="20" y="20" width="780" height="165" fill="teal"/><text x="48" y="96">Figure sample</text></svg>',
  mermaid: 'flowchart LR\n A[Figure sample] --> B[Second sample] --> C[Third sample] --> D[Fourth sample]',
};

function geometry(viewport: Locator) {
  return viewport.evaluate(el => {
    const box = el.getBoundingClientRect(), img = el.querySelector('img')!.getBoundingClientRect();
    return { x: img.x - box.x, y: img.y - box.y, width: img.width, height: img.height, boxWidth: box.width, boxHeight: box.height };
  });
}

async function expectFit(viewport: Locator) {
  await expect(viewport).toHaveAttribute('data-fitted', '');
  const intrinsic = await viewport.getByRole('img').evaluate(element => {
    const src = (element as HTMLImageElement).src;
    const svg = new DOMParser().parseFromString(decodeURIComponent(src.slice(src.indexOf(',') + 1)), 'image/svg+xml').documentElement;
    const [, , width, height] = svg.getAttribute('viewBox')!.trim().split(/[\s,]+/).map(Number);
    return { width, height };
  });
  const { x, y, width, height, boxWidth, boxHeight } = await geometry(viewport);
  const full = await viewport.evaluate(el => Boolean(el.closest('[data-mode="fullscreen"]')));
  const scale = Math.min(1, (boxWidth - (full ? 32 : 16)) / intrinsic.width, (boxHeight - (full ? 88 : 16)) / intrinsic.height);
  expect(Math.abs(width - intrinsic.width * scale)).toBeLessThan(1);
  expect(Math.abs(height - intrinsic.height * scale)).toBeLessThan(1);
  expect(width).toBeGreaterThan(0);
  expect(height).toBeGreaterThan(0);
  expect(x).toBeGreaterThanOrEqual(-1);
  expect(y).toBeGreaterThanOrEqual(-1);
  expect(x + width).toBeLessThanOrEqual(boxWidth + 1);
  expect(y + height).toBeLessThanOrEqual(boxHeight + 1);
}

async function zoomRoundTrip(frame: Locator, viewport: Locator) {
  const fitted = await geometry(viewport);
  await frame.getByRole('button', { name: '缩小图形', exact: true }).click();
  const smaller = await geometry(viewport);
  for (const axis of ['width', 'height'] as const) expect(Math.abs(smaller[axis] - fitted[axis] / 1.25)).toBeLessThan(1);
  await frame.getByRole('button', { name: '放大图形', exact: true }).click();
  await expectFit(viewport);
  const restored = await geometry(viewport);
  expect(Math.abs(restored.width - fitted.width)).toBeLessThan(1);
  return { fitted, smaller, restored };
}

async function drag(page: Page, viewport: Locator, touch: CDPSession | null, dx: number, dy = 0) {
  await viewport.scrollIntoViewIfNeeded();
  const box = (await viewport.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  if (touch) {
    const dialogCount = await page.getByRole('dialog').count();
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    for (let step = 1; step <= 5; step++) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * step / 5, y: y + dy * step / 5, id: 1 }] });
    }
    await expect(page.locator('.assistant-navigation-sheet')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(dialogCount);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    await page.mouse.up();
  }
}

async function pinch(viewport: Locator, touch: CDPSession) {
  await viewport.scrollIntoViewIfNeeded();
  const box = (await viewport.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const points = (gap: number) => [{ x: x - gap, y, id: 1 }, { x: x + gap, y, id: 2 }];
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(22) });
  for (const gap of [26, 32, 38, 44]) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(gap) });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test.afterAll(() => e2eDatabase.$disconnect());

for (const entry of ['fence', 'artifact'] as const) {
  test(`Harness SVG ${entry} supports zoom, pan, full export and return to the conversation`, async ({ page, isMobile }) => {
    await resetE2eDatabase();
    const source = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="320" viewBox="0 0 1200 320"><rect x="15" y="20" width="1170" height="280" fill="teal"/></svg>';
    const blockedUrl = 'https://invalid-svg.example/image';
    const unsafe = `<svg xmlns="http://www.w3.org/2000/svg"><image href="${blockedUrl}"/></svg>`;
    let externalRequests = 0;
    await page.route(blockedUrl, route => { externalRequests++; return route.abort(); });
    const fence = (svg: string) => ['```svg', svg, '```'].join('\n');
    const padding = Array.from({ length: 36 }, (_, i) => '合成段落 ' + i).join('\n\n');
    const sources = [{ id: 'safe', svg: source }, { id: 'unsafe', svg: unsafe }];
    const view: HarnessView = {
      messages: [
        { role: 'assistant', id: 'before', turnId: 'before', text: padding },
        ...sources.map(({ id, svg }) => ({ role: 'assistant' as const, id, turnId: id,
          text: entry === 'fence' ? fence(svg) : `[查看文件](${id}.svg)` })),
        { role: 'assistant', id: 'after', turnId: 'after', text: padding },
      ],
      artifacts: entry === 'artifact' ? sources.map(({ id, svg }) => ({
        kind: 'svg', id, turnId: id, messageId: id, name: id + '.svg', href: id + '.svg', source: svg,
      })) : [],
      turn: null, approvals: [], error: null,
    };
    const now = new Date().toISOString();
    const session = await e2eDatabase.harnessSession.create({ data: {
      nodeId: 'svg-fixture-node', locationId: 'svg-fixture-project', projectName: 'SVG fixture', title: 'SVG 预览',
      threadId: crypto.randomUUID(), startCommandId: crypto.randomUUID(), epoch: 1, status: 'ready', createdAt: now, updatedAt: now,
    } });
    try {
      // Use the actual session page and its event reader with a synthetic node snapshot.
      const snapshot = { type: 'snapshot', threadId: session.threadId, epoch: 1, seq: 1, view };
      await page.route(`**/harness-sessions/${session.id}/events?*`, route => route.fulfill({
        contentType: 'text/event-stream', body: 'retry: 60000\ndata: ' + JSON.stringify(snapshot) + '\n\n',
      }));
      await page.goto('/#/runs?tab=sessions&harness=codex&sessionId=' + session.id);
      const chat = page.getByRole('region', { name: '会话详情' });
      if (isMobile) await expect(chat.getByRole('button', { name: '当前 Harness 的会话' })).toBeEnabled();
      const safeTurn = chat.locator('[data-harness-turn="safe"]'), unsafeTurn = chat.locator('[data-harness-turn="unsafe"]');
      if (entry === 'artifact') {
        await unsafeTurn.locator('summary').click();
        await safeTurn.locator('summary').click();
      }
      await expect(unsafeTurn.getByRole('alert')).toBeVisible();
      await expect(unsafeTurn.getByRole('img')).toHaveCount(0);
      await expect(unsafeTurn.getByTestId('figure-viewport')).toHaveCount(0);
      const inline = safeTurn.getByTestId('figure-viewport');
      await expect(inline).toBeVisible();
      await expect.poll(() => inline.getByRole('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1200);
      await expectFit(inline);
      const touch = isMobile ? await page.context().newCDPSession(page) : null;
      const fitted = await geometry(inline);
      if (touch) await pinch(inline, touch);
      else { await inline.press('='); await inline.press('='); }
      expect((await geometry(inline)).width).toBeGreaterThan(fitted.width * 1.4);
      const beforePan = await geometry(inline);
      await drag(page, inline, touch, 50);
      expect((await geometry(inline)).x).toBeGreaterThan(beforePan.x + 10);
      await drag(page, inline, touch, -80);
      const panned = await geometry(inline);
      expect(panned.x).toBeLessThan(beforePan.x);
      const drawers = page.locator('.assistant-navigation-sheet');
      await expect(drawers).toHaveCount(0);

      const open = safeTurn.getByRole('button', { name: '放大查看', exact: true });
      await open.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const scroller = chat.locator('[data-chat-scroll]');
      const scrollTop = await scroller.evaluate(el => el.scrollTop);
      expect(scrollTop).toBeGreaterThan(0);
      if (touch) await open.tap();
      else await open.press('Enter');
      const full = page.getByRole('dialog', { name: '图示', exact: true }), viewport = full.getByTestId('figure-viewport');
      await expect(viewport).toBeFocused();
      await expectFit(viewport);
      if (touch) await pinch(viewport, touch);
      else await viewport.press('=');
      await expect(viewport).not.toHaveAttribute('data-fitted', '');
      const fullBeforePan = await geometry(viewport);
      if (touch) await drag(page, viewport, touch, -60);
      else await viewport.press('ArrowRight');
      expect((await geometry(viewport)).x).toBeLessThan(fullBeforePan.x);
      for (const [label, ext] of [['SVG', 'svg'], ['导出 PNG', 'png']]) {
        const download = page.waitForEvent('download');
        await full.getByRole('button', { name: label, exact: true }).click();
        const file = await download;
        expect(file.suggestedFilename()).toBe('diagram.' + ext);
        const bytes = readFileSync((await file.path())!);
        if (ext === 'svg') expect(bytes.toString()).toBe(sanitizeSvg(source));
        else {
          expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
          expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([2400, 640]);
        }
      }
      if (touch) await full.getByRole('button', { name: '适应窗口', exact: true }).tap();
      else await viewport.press('0');
      await expectFit(viewport);
      if (touch) await full.getByRole('button', { name: '退出全图', exact: true }).tap();
      else await page.keyboard.press('Escape');
      await expect(full).toHaveCount(0);
      await expect(open).toBeFocused();
      expect(Math.abs(await scroller.evaluate(el => el.scrollTop) - scrollTop)).toBeLessThanOrEqual(1);
      const restored = await geometry(inline);
      for (const axis of ['x', 'y', 'width', 'height'] as const) expect(restored[axis]).toBeCloseTo(panned[axis], 2);
      await safeTurn.getByRole('button', { name: '适应窗口', exact: true }).click();
      await expectFit(inline);
      if (touch) {
        await inline.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        const beforeScroll = await scroller.evaluate(el => el.scrollTop);
        await drag(page, inline, touch, 0, -80);
        await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(beforeScroll + 20);
        await expectFit(inline);
        await touch.detach();
      }
      await expect(drawers).toHaveCount(0);
      expect(externalRequests).toBe(0);
    } finally {
      await e2eDatabase.harnessSession.delete({ where: { id: session.id } });
    }
  });
}

for (const type of ['svg', 'mermaid'] as const) {
  test(`${type} preview resizes the drawing and restores the inline view, draft and context`, async ({ page, isMobile }, info) => {
    test.setTimeout(90_000);
    await resetE2eDatabase();
    const conversation = await e2eDatabase.conversation.create({ data: {} });
    const title = `Viewport sample ${type}`, alt = 'Synthetic diagram';
    const source = type === 'svg' ? sanitizeSvg(drawings.svg) : drawings.mermaid;
    await e2eDatabase.message.create({ data: { conversationId: conversation.id, role: 'assistant', content: title,
      blocksJson: JSON.stringify({ schemaVersion: 1, blocks: [{ id: 'sample', index: 0, type, status: 'ready', title, alt, source }] }) } });
    const widths = isMobile ? [320, 390] : [page.viewportSize()!.width];
    const touch = isMobile ? await page.context().newCDPSession(page) : null;
    await page.addInitScript(id => {
      localStorage.setItem('dovun.conversationId', id);
      localStorage.setItem('dovun.theme', 'system');
    }, conversation.id);
    for (const width of widths) {
      const theme = width === 390 ? 'dark' : 'light';
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: isMobile ? 844 : 800 });
      // The assistant has a concrete page reference and a synthetic saved conversation.
      await page.goto('/#/inbox');
      const launcher = page.getByRole('button', { name: '打开 AI 助手', exact: true });
      await expect(launcher.or(page.getByTestId('ai-assistant')).filter({ visible: true }).first()).toBeVisible();
      if (!await page.getByTestId('ai-assistant').isVisible()) await launcher.click();
      const card = page.locator(`[data-block-type=${type}]`), inline = card.getByTestId('figure-viewport');
      const draft = page.getByRole('textbox', { name: '向 AI 提问' }), context = page.getByTestId('assistant-input-tools');
      if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/dark/);
      await expect(context).toHaveAttribute('title', /收集箱/);
      await draft.fill('保留这条本地草稿');
      const image = inline.getByRole('img', { name: alt, exact: true });
      await expect(image).toHaveAttribute('src', /^data:image\/svg\+xml/);
      await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await expect(inline.locator('svg')).toHaveCount(0);
      await expectFit(inline);
      const dialogsBefore = await page.getByRole('dialog').count();
      const inlineZoom = await zoomRoundTrip(card, inline);
      const fit = await geometry(inline);
      if (touch) {
        await pinch(inline, touch);
        expect((await geometry(inline)).width).toBeGreaterThan(fit.width * 1.5);
      }
      const zoomIn = card.getByRole('button', { name: '放大图形', exact: true });
      while ((await geometry(inline)).width < fit.boxWidth + 120) {
        await expect(zoomIn).toBeEnabled();
        await zoomIn.click();
      }
      const beforePan = await geometry(inline);
      await drag(page, inline, touch, 48);
      expect((await geometry(inline)).x).toBeGreaterThan(beforePan.x + 12);
      await drag(page, inline, touch, -70);
      const saved = await geometry(inline);
      const savedTransform = await inline.locator('.figure-layer').evaluate(el => (el as HTMLElement).style.transform);
      expect(saved.x).toBeLessThan(beforePan.x);
      await expect(page.locator('.assistant-navigation-sheet')).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveCount(dialogsBefore);
      const open = card.getByRole('button', { name: '放大查看', exact: true });
      await open.click();
      const full = page.getByRole('dialog', { name: title, exact: true }), viewport = full.getByTestId('figure-viewport');
      await expect(viewport).toBeFocused();
      await expectFit(viewport);
      expect((await full.boundingBox())!.width).toBeCloseTo(width, 0);
      const fullZoom = await zoomRoundTrip(full, viewport);
      if (touch) {
        const whole = await geometry(viewport);
        await pinch(viewport, touch);
        expect((await geometry(viewport)).width).toBeGreaterThan(whole.width * 1.5);
      } else await full.getByRole('button', { name: '放大图形', exact: true }).click();
      await full.getByRole('button', { name: '适应窗口', exact: true }).click();
      await expectFit(viewport);
      for (const [label, ext] of [['SVG', 'svg'], ['导出 PNG', 'png']]) {
        const download = page.waitForEvent('download');
        await full.getByRole('button', { name: label, exact: true }).click();
        const file = await download;
        expect(file.suggestedFilename()).toBe(`diagram.${ext}`);
        const bytes = readFileSync((await file.path())!);
        if (ext === 'svg') {
          const url = (await viewport.getByRole('img').getAttribute('src'))!;
          expect(bytes.toString()).toBe(decodeURIComponent(url.slice(url.indexOf(',') + 1)));
          const labels = await page.evaluate(xml => {
            const svg = new DOMParser().parseFromString(xml, 'image/svg+xml').documentElement;
            return svg.localName === 'svg' ? [...svg.querySelectorAll('text')].map(node => node.textContent) : [];
          }, bytes.toString());
          expect(labels).toContain('Figure sample');
        } else expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      }
      await full.getByRole('button', { name: '退出全图', exact: true }).click();
      await expect(full).toHaveCount(0);
      await expect(open).toBeFocused();
      expect(await inline.locator('.figure-layer').evaluate(el => (el as HTMLElement).style.transform)).toBe(savedTransform);
      const returned = await geometry(inline);
      for (const key of Object.keys(saved) as Array<keyof typeof saved>) {
        expect(Math.abs(returned[key] - saved[key]), key).toBeLessThan(0.001);
      }
      await expect(draft).toHaveValue('保留这条本地草稿');
      await expect(context).toHaveAttribute('title', /收集箱/);
      expect(await page.evaluate(() => localStorage.getItem('dovun.conversationId'))).toBe(conversation.id);
      await expect(page.locator('.assistant-navigation-sheet')).toHaveCount(0);
      await card.getByRole('button', { name: '适应窗口', exact: true }).click();
      await expectFit(inline);
      await card.getByRole('button', { name: '查看源码', exact: true }).click();
      await expect(card.locator('pre')).toHaveText(source);
      await card.getByRole('button', { name: '查看源码', exact: true }).click();
      await expect(card.getByText(alt, { exact: true })).toBeVisible();
      await info.attach(`${type}-${width}-geometry`, { contentType: 'application/json',
        body: JSON.stringify({ inlineZoom, fullZoom, inlinePanned: saved, viewportWidth: width }) });
      await card.screenshot({ path: info.outputPath(`${type}-${width}-${theme}.png`) });
      await zoomIn.click();
      expect((await geometry(inline)).width).toBeGreaterThan(fit.width * 1.2);
      await page.reload();
      await expect(launcher.or(page.getByTestId('ai-assistant')).filter({ visible: true }).first()).toBeVisible();
      if (!await page.getByTestId('ai-assistant').isVisible()) await launcher.click();
      await expectFit(inline);
      await expect(page.getByRole('dialog', { name: title, exact: true })).toHaveCount(0);
    }
    await touch?.detach();
  });
}
