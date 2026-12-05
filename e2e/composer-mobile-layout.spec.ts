import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL!;
const mockPort = process.env.E2E_MOCK_PORT ?? '4010';

test.beforeEach(async ({ page, request }) => {
  await resetE2eDatabase();
  expect((await request.patch(`${api}/api/settings`, { data: { baseUrl: `http://127.0.0.1:${mockPort}/v1`, model: 'mock-model', apiKey: 'e2e-key' } })).ok()).toBe(true);
  await page.addInitScript(() => { localStorage.setItem('dovun.theme', 'system'); (window as any).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(() => e2eDatabase.$disconnect());

const heightOf = (page: Page) => page.getByLabel('向 AI 提问').evaluate(element => element.getBoundingClientRect().height);
const boxOf = async (page: Page, testId: string) => (await page.getByTestId(testId).boundingBox())!;
const openTools = (page: Page) => page.getByTestId('assistant-input-tools').click();
const simulateKeyboard = (page: Page, height: number | null) => page.evaluate(value => {
  const viewport = window.visualViewport!;
  if (value === null) Reflect.deleteProperty(viewport, 'height');
  else Object.defineProperty(viewport, 'height', { configurable: true, value });
  viewport.dispatchEvent(new Event('resize'));
}, height);

/** Visible circle painted by the submit button, excluding its 44px touch target. */
const submitDisc = (page: Page) => page.getByRole('button', { name: '发送', exact: true }).evaluate(element => {
  const style = getComputedStyle(element, '::before');
  return { width: parseFloat(style.width), height: parseFloat(style.height) };
});

test('手机输入条：⋯ 在左、圆环与发送同径、展开后控件都在底行', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  const input = panel.getByLabel('向 AI 提问');
  await expect(input).toBeVisible();
  await expect(panel.locator('[data-compact-composer]')).toHaveAttribute('data-arrangement', 'mobile');

  // Resting single row, left to right: tools, input, usage, send.
  const inputBox = (await input.boundingBox())!;
  const tools = await boxOf(page, 'assistant-input-tools');
  const usage = await boxOf(page, 'context-usage-trigger');
  const send = (await page.getByRole('button', { name: '发送', exact: true }).boundingBox())!;
  expect(tools.x + tools.width).toBeLessThanOrEqual(inputBox.x + 1);
  expect(inputBox.x + inputBox.width).toBeLessThanOrEqual(usage.x + 1);
  expect(usage.x + usage.width).toBeLessThanOrEqual(send.x + 1);
  expect(await heightOf(page)).toBeLessThanOrEqual(34);

  // The usage ring and the send disc are visually the same diameter; both keep 44px targets.
  const ring = (await page.getByTestId('context-usage-ring').boundingBox())!;
  const disc = await submitDisc(page);
  expect(Math.abs(ring.width - disc.width)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(ring.height - disc.height)).toBeLessThanOrEqual(0.5);
  expect(send.width).toBeGreaterThanOrEqual(44);
  expect(usage.width).toBeGreaterThanOrEqual(44);

  // At the narrowest supported width the row still fits and nothing is clipped.
  await page.setViewportSize({ width: 320, height: 720 });
  const composer = (await panel.locator('[data-compact-composer]').boundingBox())!;
  expect(composer.x).toBeGreaterThanOrEqual(0);
  expect(composer.x + composer.width).toBeLessThanOrEqual(321);
  expect(await page.getByRole('button', { name: '发送', exact: true }).isVisible()).toBe(true);
});

test.describe('手机内置助手的专注编辑', () => {
  test.use({ hasTouch: true });

  for (const { width, height, identity, title } of [
    { width: 320, height: 720, identity: 'work', title: '工作助手' },
    { width: 320, height: 720, identity: 'study', title: '学习助手' },
    { width: 390, height: 844, identity: 'work', title: '工作助手' },
    { width: 390, height: 844, identity: 'study', title: '学习助手' },
  ]) {
    test(`${width}px ${title}：聚焦增高、失焦保留草稿，专注编辑独立切换`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const isStudy = identity === 'study';
      await page.emulateMedia({ colorScheme: isStudy ? 'dark' : 'light', reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
      // Cover the standalone assistant and the assistant opened from a workspace page.
      await page.goto(isStudy ? '/#/inbox' : '/#/chat');
      if (isStudy) {
        await page.getByRole('button', { name: '打开 AI 助手', exact: true }).tap();
        await page.getByTestId('assistant-more-actions').tap();
        await page.getByRole('menuitem', { name: title, exact: true }).tap();
      }
      const panel = page.getByTestId('ai-assistant');
      const heading = panel.getByRole('heading', { name: title, exact: true, level: 2 });
      const composer = panel.locator('[data-arrangement="mobile"]');
      const input = panel.getByRole('textbox', { name: '向 AI 提问' });
      const expand = panel.getByRole('button', { name: '展开输入框', exact: true });
      const collapse = panel.getByRole('button', { name: '收起输入框', exact: true });
      const send = panel.getByRole('button', { name: '发送', exact: true });
      const tools = panel.getByRole('button', { name: '输入工具', exact: true });
      const sent: { identityId: string; message: string }[] = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/chat' && request.method() === 'POST') sent.push(request.postDataJSON());
      });

      await expect(heading).toBeVisible();
      await expect(page.locator('html')).toHaveClass(isStudy ? /\bdark\b/ : /\blight\b/);
      await expect(input).toBeVisible();
      await expect(composer).toHaveAttribute('data-expanded', 'false');
      await expect(expand).toBeHidden();
      const compactHeight = await heightOf(page);
      const composerHeight = async () => (await composer.boundingBox())!.height;
      const compactComposerHeight = await composerHeight();
      expect(compactHeight).toBeLessThanOrEqual(34);
      await input.tap({ position: { x: 12, y: 12 } });
      await expect(input).toBeFocused();
      await expect(expand).toBeVisible();
      await expect(composer).toHaveAttribute('data-expanded', 'false');
      await expect.poll(() => heightOf(page), { message: '普通输入聚焦后应增高' }).toBeGreaterThanOrEqual(compactHeight + 48);
      const inlineHeight = await heightOf(page);
      expect(inlineHeight).toBeLessThanOrEqual(174);
      expect(await composerHeight()).toBeGreaterThan(compactComposerHeight + 48);
      expect(await composerHeight()).toBeLessThan(height / 3);

      // The arrow belongs to the text wrapper, and leaves the same 44px gap in the text.
      const region = input.locator('..');
      await expect(region.getByRole('button', { name: '展开输入框' })).toBeVisible();
      await region.evaluate(async element => {
        await Promise.all(element.getAnimations().map(animation => animation.finished));
      });
      // The dock can move as its padding animates. Measure all three boxes in the same frame.
      const { regionBox, arrow, focusedInputBox } = await region.evaluate(element => ({
        regionBox: element.getBoundingClientRect().toJSON(),
        arrow: element.querySelector('button')!.getBoundingClientRect().toJSON(),
        focusedInputBox: element.querySelector('textarea')!.getBoundingClientRect().toJSON(),
      }));
      expect(arrow.width).toBeGreaterThanOrEqual(44);
      expect(arrow.height).toBeGreaterThanOrEqual(44);
      expect(Math.abs(arrow.x + arrow.width - regionBox.x - regionBox.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(arrow.y - regionBox.y)).toBeLessThanOrEqual(1);
      expect(focusedInputBox.x + focusedInputBox.width).toBeLessThanOrEqual(arrow.x + 1);

      await heading.tap();
      await expect(input).not.toBeFocused();
      await expect(expand).toBeHidden();
      await expect.poll(() => heightOf(page)).toBe(compactHeight);
      await expect.poll(composerHeight).toBeCloseTo(compactComposerHeight, 0);
      await expect(composer).toHaveAttribute('data-expanded', 'false');

      const inlineDraft = Array.from({ length: 6 }, (_, index) => `普通输入草稿：第 ${index + 1} 行`).join('\n');
      await input.tap({ position: { x: 12, y: 12 } });
      await input.fill(inlineDraft);
      await expect.poll(() => heightOf(page)).toBeGreaterThan(inlineHeight);
      await heading.tap();
      await expect(input).toHaveValue(inlineDraft);
      await expect(expand).toBeHidden();
      await expect.poll(() => heightOf(page)).toBe(compactHeight);
      await expect.poll(composerHeight).toBeCloseTo(compactComposerHeight, 0);
      await expect(composer).toHaveAttribute('data-expanded', 'false');

      await input.tap({ position: { x: 12, y: 12 } });
      await expand.tap();
      await expect(composer).toHaveAttribute('data-expanded', 'true');
      await expect(collapse).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(inlineDraft);
      await expect.poll(async () => (await composer.boundingBox())!.height / height).toBeGreaterThan(0.62);
      await composer.evaluate(async element => {
        await Promise.all(element.getAnimations().map(animation => animation.finished));
      });
      const editorBox = (await composer.boundingBox())!;
      expect(editorBox.height / height).toBeLessThan(0.82);
      const headingBox = (await heading.boundingBox())!;
      expect(editorBox.y - headingBox.y - headingBox.height).toBeGreaterThanOrEqual(24);

      const toolsBox = (await tools.boundingBox())!;
      const usage = await boxOf(page, 'context-usage-trigger');
      const sendBox = (await send.boundingBox())!;
      const inputBox = (await input.boundingBox())!;
      for (const control of [toolsBox, usage, sendBox]) {
        expect(control.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height - 1);
        expect(control.y).toBeCloseTo(sendBox.y, 0);
        expect(control.x + control.width).toBeLessThanOrEqual(width);
      }
      expect(toolsBox.x).toBeLessThan(usage.x);
      expect(usage.x).toBeLessThan(sendBox.x);

      await heading.tap();
      await expect(input).not.toBeFocused();
      await expect(collapse).toBeVisible();
      await expect.poll(composerHeight).toBeCloseTo(editorBox.height, 0);
      await tools.tap();
      const sheet = page.getByRole('dialog', { name: '输入工具' });
      await expect(sheet.getByText('参考与资料')).toBeVisible();
      await expect(sheet.getByText('生成设置')).toBeVisible();
      await expect(sheet.getByRole('button', { name: /展开输入框|收起输入框/ })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(composer).toHaveAttribute('data-expanded', 'true');

      const draft = '专注编辑验收：第一行';
      await input.fill(draft);
      await input.press('Enter');
      await expect(input).toHaveValue(draft + '\n');
      // Synthetic IME events only. The candidate Enter must still be delivered to the IME.
      const candidateEnterAccepted = await input.evaluate(el => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        const accepted = el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        return accepted;
      });
      expect(candidateEnterAccepted).toBe(true);
      await expect(input).toHaveValue(draft + '\n');
      expect(sent).toHaveLength(0);

      // Simulate an OS keyboard in the browser by shrinking the visual viewport.
      // The layout viewport stays the same and the editing mode stays active.
      const keyboardViewport = 360;
      await simulateKeyboard(page, keyboardViewport);
      for (const control of [input, collapse, send]) {
        await expect.poll(async () => {
          const box = (await control.boundingBox())!;
          return box.y >= 0 && box.y + box.height <= keyboardViewport + 1;
        }).toBe(true);
      }
      const longDraft = [draft, ...Array.from({ length: 24 }, (_, index) => `草稿第 ${index + 2} 行`)].join('\n');
      await input.fill(longDraft);
      await input.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
      await page.keyboard.insertText('\n最后一行');
      const message = longDraft + '\n最后一行';
      await expect(input).toHaveValue(message);
      await expect.poll(() => input.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(8);
      await expect(composer).toHaveAttribute('data-expanded', 'true');

      // Simulate dismissing the keyboard independently of editor mode.
      await input.blur();
      await simulateKeyboard(page, null);
      await expect(composer).toHaveAttribute('data-expanded', 'true');
      await input.focus();
      await simulateKeyboard(page, keyboardViewport);
      const collapseFrames = await collapse.evaluateHandle(button => {
        const textarea = button.parentElement!.querySelector('textarea')!;
        return { finished: new Promise(resolve => {
          button.addEventListener('click', async () => {
            const frames = [];
            for (let i = 0; i < 8; i++) {
              await new Promise(requestAnimationFrame);
              frames.push({ height: textarea.getBoundingClientRect().height, focused: document.activeElement === textarea });
            }
            resolve(frames);
          }, { once: true });
        }) };
      });
      await collapse.tap();
      await expect(input).not.toBeFocused();
      await expect(expand).toBeHidden();
      await expect(composer).toHaveAttribute('data-expanded', 'false');
      await expect(input).toHaveValue(message);
      await simulateKeyboard(page, null);
      const afterCollapse = await collapseFrames.evaluate(sample => sample.finished);
      await collapseFrames.dispose();
      expect(afterCollapse).toEqual(Array(8).fill({ height: compactHeight, focused: false }));
      await expect.poll(composerHeight).toBeCloseTo(compactComposerHeight, 0);

      // The keyboard path reaches the arrow from the textbox and activates it.
      await tools.focus();
      await page.keyboard.press('Shift+Tab');
      await expect(input).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(expand).toBeFocused();
      await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(inlineHeight);
      await page.keyboard.press('Space');
      await expect(composer).toHaveAttribute('data-expanded', 'true');
      await expect(input).toHaveValue(message);
      await page.keyboard.press('Tab');
      await expect(collapse).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(composer).toHaveAttribute('data-expanded', 'false');
      await expect(input).not.toBeFocused();
      await expect.poll(() => heightOf(page)).toBe(compactHeight);
      await expect(input).toHaveValue(message);
      await page.keyboard.press('Tab');
      await expect(input).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(expand).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(composer).toHaveAttribute('data-expanded', 'true');
      expect(sent).toHaveLength(0);
      await simulateKeyboard(page, keyboardViewport);
      await send.tap();
      await expect(input).toHaveValue('');
      await expect(panel.getByText('Mock 模型回复。', { exact: true })).toBeVisible();
      expect(sent).toEqual([expect.objectContaining({ identityId: identity, message })]);
    });
  }
});

test('桌面输入条保持原有内联排列，菜单不出现展开/收起项', async ({ page }) => {
  await page.setViewportSize({ width: 1586, height: 992 });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  const input = panel.getByLabel('向 AI 提问');
  await expect(panel.locator('[data-compact-composer]')).toHaveAttribute('data-arrangement', 'inline');
  const inputBox = (await input.boundingBox())!;
  const tools = await boxOf(page, 'assistant-input-tools');
  expect(tools.x).toBeGreaterThanOrEqual(inputBox.x + inputBox.width - 1);

  await input.focus();
  await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(58);
  await input.fill('');
  await panel.locator('[data-chat-scroll]').click({ position: { x: 10, y: 100 } });
  await expect.poll(() => heightOf(page)).toBeLessThanOrEqual(34);

  await openTools(page);
  await expect(page.getByRole('dialog').getByText('生成设置')).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: '展开输入框' })).toHaveCount(0);
  await expect(page.getByRole('dialog').getByRole('button', { name: '收起输入框' })).toHaveCount(0);
});

test('手机紧凑态继续用 Enter 发送', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  const input = panel.getByRole('textbox', { name: '向 AI 提问' });
  const message = '紧凑态 Enter 发送';
  await input.fill(message);
  await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(76);
  await expect(panel.locator('[data-arrangement="mobile"]')).toHaveAttribute('data-expanded', 'false');
  const [request] = await Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname === '/api/chat' && request.method() === 'POST'),
    input.press('Enter'),
  ]);
  expect(request.postDataJSON()).toMatchObject({ identityId: 'work', message });
  await expect(panel.getByText('Mock 模型回复。', { exact: true })).toBeVisible();
  await expect.poll(() => heightOf(page)).toBeLessThanOrEqual(34);
});
