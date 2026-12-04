import { assistantHeaderAction } from './assistant-toolbar.js';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { test, expect } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL!;
const question = '还能搞些啥呢？我在想。要是让 AI 把我的所有工作都接管了，我是想要最好是这样子，然后我只用去理解跟决策吧。';
const answer = '看过你 11-02 贴着周报计划列的那份清单（9 项工程 + 2 项文档维护），再对照你实际在跑的任务，我的判断是：\n\n**能交出去的，是“有边界、可验收、可回滚”的活；最该先交出去的不是写代码，是“复现 → 定位 → 验证”这条流水线。**\n\n### 把你的活分成四层\n\n| 工作类型 | 例子 | 现在的接管度 | 你还需要做什么 |\n| --- | --- | --- | --- |\n| 流程固定、产出物明确 | [Bug 复现](https://example.com/ticket)、定位报告、TR/PRD 文档、周报、每日排期 | 高，可以做成固定的 `skill` | 验收、决定要不要发 [1](#source-1) |\n| 有明确验收标准，但有不确定性 | 提交功能开发、发票页面集成、企喵转发 | 中，能力够，但需要有人盯着 | 定做什么、验收、上线与否 |\n| 需要业务判断 | 需求取舍、方案评审、跨团队沟通 | 可以整理依据和备选方案 | 理解取舍，做最后决定 |\n| 高影响、难撤回的操作 | 生产发布、数据处理、账号权限调整 | 可以准备和核对执行步骤 | 明确授权，确认结果 |';

test.beforeEach(async ({ page, request }) => {
  await resetE2eDatabase();
  await request.patch(`${api}/api/settings`, { data: { baseUrl: `http://127.0.0.1:${process.env.E2E_MOCK_PORT ?? '4010'}/v1`, model: 'mock-model', apiKey: 'e2e-key' } });
  const id = randomUUID(), refId = randomUUID(), stamp = '2026-11-02T01:00:00.000Z';
  await db.conversation.createMany({ data: [{ id, createdAt: stamp, updatedAt: stamp }, { id: refId, createdAt: stamp, updatedAt: stamp }] });
  const source = await db.message.create({ data: { conversationId: refId, role: 'assistant', content: '9 项工程 + 2 项文档维护。', createdAt: stamp } });
  await db.message.createMany({ data: [
    { conversationId: id, role: 'user', content: question, createdAt: stamp },
    { conversationId: id, role: 'assistant', content: answer, partsJson: JSON.stringify([{ type: 'assistant_sources', sources: [{ kind: 'conversation', id: source.id, title: '11-02 周报与本周计划' }] }]), createdAt: '2026-11-02T01:00:01.000Z' },
  ] });
  await page.addInitScript(id => { localStorage.setItem('dovun.conversationId', id); (window as any).__REACT_GRAB_DISABLED__ = true; }, id);
});
test.afterAll(() => db.$disconnect());

test('same-content conversation stays readable across container widths and themes', async ({ page }, info) => {
  test.setTimeout(90_000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  await expect(panel.getByLabel('向 AI 提问')).toHaveAttribute('placeholder', '继续聊聊…');
  await expect(panel.locator('.assistant-message[data-role=user]')).toContainText(question);
  await expect(panel.locator('.assistant-header')).toHaveCSS('position', 'absolute');
  const evidence = '/tmp/dovun-chat-reading-acceptance'; await mkdir(evidence, { recursive: true });
  for (const width of [320, 390, 520, 1280]) for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width, height: 960 });
    await page.evaluate(theme => { document.documentElement.classList.toggle('dark', theme === 'dark'); }, theme);
    const table = panel.getByRole('table');
    await expect(table).toBeVisible();
    await expect(table.getByRole('columnheader')).toHaveText(['工作类型', '例子', '现在的接管度', '你还需要做什么']);
    await expect(table.getByRole('row')).toHaveCount(5);
    await expect(table.getByRole('cell')).toHaveCount(16);
    await expect(table.getByRole('link', { name: 'Bug 复现' })).toHaveAttribute('href', 'https://example.com/ticket');
    await expect(table.locator('td code')).toHaveText('skill');
    await expect(panel.locator('.markdown-table-rows')).toHaveCount(0);
    expect(await panel.locator('.assistant-user-bubble').evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(150);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(panel.locator('[data-chat-tools-region]')).toHaveCount(2);
    // Work Assistant: phone direct pages use main navigation in the header and history in More.
    // Desktop uses the history shortcut in the header instead of the mobile navigation trigger.
    const headerTools = panel.locator('[data-chat-tools-region=header]');
    const mainNav = headerTools.getByRole('button', { name: '主导航', exact: true });
    const history = headerTools.getByRole('button', { name: '历史对话', exact: true });
    const newChat = headerTools.getByRole('button', { name: '新对话', exact: true });
    const more = headerTools.getByRole('button', { name: '更多会话操作', exact: true });
    await expect(headerTools.getByRole('button')).toHaveCount(3);
    await expect(newChat).toBeVisible();
    await expect(more).toBeVisible();
    if (width < 1024) {
      await expect(mainNav).toBeVisible();
      await expect(headerTools.getByRole('button').first()).toHaveAccessibleName('主导航');
      await expect(history).toHaveCount(0);
      await more.click();
      await expect(page.getByRole('menuitem', { name: '历史对话', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
    } else {
      await expect(mainNav).toHaveCount(0);
      await expect(history).toBeVisible();
    }
    await expect(panel.locator('[data-chat-tools-region=composer] button:visible')).toHaveCount(3);
    await panel.locator('[data-chat-scroll]').evaluate(element => { element.scrollTop = 0; });
    // The glass header and dock float over the list; the reserved padding keeps both ends readable.
    const header = (await panel.locator('.assistant-header').boundingBox())!;
    expect((await panel.locator('.assistant-message').first().boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
    await expect(panel).not.toHaveAttribute('data-scrolled');
    await panel.locator('[data-chat-scroll]').evaluate(element => { element.scrollTop = element.scrollHeight; });
    const last = (await panel.locator('.assistant-message').last().boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual((await panel.locator('.assistant-dock').boundingBox())!.y);
    if (await panel.locator('[data-chat-scroll]').evaluate(element => element.scrollTop > 2)) await expect(panel).toHaveAttribute('data-scrolled', 'true');
    await panel.locator('[data-chat-scroll]').evaluate(element => { element.scrollTop = 0; });
    await page.screenshot({ path: `${evidence}/${info.project.name}-${theme}-${width}.png`, animations: 'disabled' });
  }
  await panel.getByTestId('assistant-input-tools').click();
  await expect(page.getByTestId('assistant-model-trigger')).toHaveText('下一条会用：通用 API（按量） · mock-model');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByTestId('context-usage-trigger').click();
  await expect(page.getByTestId('context-usage-popover')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('context-usage-trigger')).toBeFocused();
  await panel.getByRole('cell').getByRole('button', { name: /查看来源 1/ }).click();
  await expect(page.getByRole('dialog')).toContainText('9 项工程 + 2 项文档维护。');
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test.describe('wide assistant table', () => {
  test.use({ hasTouch: true });

  for (const presentation of ['direct', 'side'] as const) {
    test(`keeps scrolling inside the table in the ${presentation} view`, async ({ page }, info) => {
      await page.setViewportSize({ width: 320, height: 900 });
      await page.goto(presentation === 'direct' ? '/#/chat' : '/#/inbox');
      if (presentation === 'side') await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
      const panel = page.getByTestId('ai-assistant');
      const scroller = panel.locator('.markdown-table-scroll');
      const table = scroller.getByRole('table');
      const offset = () => scroller.evaluate(node => node.scrollLeft);
      const session = await page.context().newCDPSession(page);
      try {
        for (const width of [320, 390, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await expect(panel).toHaveAttribute('data-presentation', presentation);
          await expect(table).toBeVisible();
          await expect(table).toHaveCSS('display', 'table');
          await expect(table.getByRole('row')).toHaveCount(5);
          await expect(table.getByRole('columnheader')).toHaveCount(4);
          await expect(table.getByRole('cell').getByRole('link', { name: 'Bug 复现' })).toHaveAttribute('href', 'https://example.com/ticket');
          const sizes = await scroller.evaluate(node => ({ visible: node.clientWidth, content: node.scrollWidth }));
          const swipes = [];
          if (width < 480) {
            expect(sizes.content).toBeGreaterThan(sizes.visible);
            await table.locator('thead').evaluate(head => head.scrollIntoView({ block: 'center', inline: 'nearest' }));
            const header = (await table.locator('thead').boundingBox())!;
            const bounds = (await scroller.boundingBox())!;
            const y = header.y + header.height / 2;
            const left = bounds.x + bounds.width * 0.12;
            const right = bounds.x + bounds.width * 0.88;
            await scroller.evaluate(node => { node.scrollLeft = 0; });
            // Also drag outwards at each boundary, where only the drawer could move.
            for (const [start, end, atEdge] of [[left, right, true], [right, left, false], [right, left, true], [left, right, false]] as const) {
              if (atEdge && start === right) await scroller.evaluate(node => { node.scrollLeft = node.scrollWidth; });
              const before = await offset();
              expect(await scroller.evaluate((node, point) => node.contains(document.elementFromPoint(point.x, point.y)), { x: start, y })).toBe(true);
              await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start, y }] });
              for (let step = 1; step <= 10; step++) {
                const x = start + (end - start) * step / 10;
                await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
              }
              // Check while the finger is down as well as after release (a drawer may snap closed).
              await expect(page.getByRole('dialog')).toHaveCount(0);
              if (atEdge) expect(await offset()).toBe(before);
              else if (end < start) await expect.poll(offset).toBeGreaterThan(before);
              else await expect.poll(offset).toBeLessThan(before);
              swipes.push({ direction: end < start ? 'left' : 'right', atEdge, before, after: await offset() });
              await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
              await expect(page.getByRole('dialog')).toHaveCount(0);
            }
          } else if (presentation === 'direct') {
            expect(sizes.content).toBe(sizes.visible);
          }
          const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
          expect(documentWidth).toBe(width);
          await info.attach(`table-${presentation}-${width}.json`, {
            body: JSON.stringify({ width, documentWidth, ...sizes, swipes }), contentType: 'application/json',
          });
        }
        await table.getByRole('button', { name: /查看来源 1/ }).click();
        await expect(page.getByRole('dialog')).toContainText('9 项工程 + 2 项文档维护。');
      } finally {
        await session.detach();
      }
    });
  }
});

test('mobile navigation returns to chat without losing its draft', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  await panel.getByLabel('向 AI 提问').fill('暂时不发送的草稿');
  await (await assistantHeaderAction(page, '主导航')).click();
  const navigation = page.getByRole('dialog');
  await expect(navigation.locator('.app-sidebar')).toBeVisible();
  await navigation.getByRole('button', { name: '收集箱', exact: true }).click();
  await expect(page).toHaveURL(/#\/inbox$/);
  await expect(page.getByRole('button', { name: '主导航', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  await expect(panel.getByLabel('向 AI 提问')).toHaveValue('暂时不发送的草稿');
});

test('user tables and rich text blocks keep their content and copy the original Markdown', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/chat');
  const id = await page.evaluate(() => localStorage.getItem('dovun.conversationId'));
  const markdown = '| 类型 | 证据 | 处理 |\n| --- | --- | --- |\n| 调查 | [工单](https://example.com/ticket) | `验证` |';
  await db.message.createMany({ data: [
    { conversationId: id!, role: 'user', content: markdown, createdAt: '2026-11-02T01:00:02.000Z' },
    { conversationId: id!, role: 'assistant', content: markdown, blocksJson: JSON.stringify({ schemaVersion: 1, blocks: [{ id: 'reading-rich', index: 0, type: 'text', status: 'ready', markdown }] }), createdAt: '2026-11-02T01:00:03.000Z' },
  ] });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).__copiedReading = text; } } });
  });
  await page.reload();
  const panel = page.getByTestId('ai-assistant');
  const user = panel.locator('.assistant-user-message').last();
  await expect(user.getByRole('table')).toBeVisible();
  await expect(user.getByRole('cell')).toHaveCount(3);
  expect((await user.boundingBox())!.width).toBeGreaterThan(150);
  const block = panel.locator('[data-block-id="reading-rich"]');
  await expect(block.getByRole('table')).toBeVisible();
  await expect(block.getByRole('cell')).toHaveCount(3);
  await expect(block.getByRole('cell').getByRole('link', { name: '工单' })).toHaveAttribute('href', 'https://example.com/ticket');
  await panel.getByRole('button', { name: '复制回复', exact: true }).last().click();
  expect(await page.evaluate(() => (window as any).__copiedReading)).toBe(markdown);
});

test('context settings navigation closes usage details and long model names fit the composer', async ({ page, request }) => {
  await request.patch(`${api}/api/settings`, { data: { model: `model-${'long-name-'.repeat(25)}` } });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/#/chat');
  await page.getByTestId('assistant-input-tools').click();
  await page.getByTestId('assistant-model-trigger').click();
  const models = page.getByRole('listbox', { name: '获取模型列表' });
  const bounds = (await models.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByTestId('context-usage-trigger').click();
  await page.getByTestId('context-usage-popover').getByRole('link').click();
  await expect(page).toHaveURL(/#\/settings\/model$/);
  await expect(page.getByTestId('context-usage-popover')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(1);
});

test('composer model picker switches and persists the active profile model', async ({ page, request }) => {
  await page.route('**/api/settings/models', async route => {
    await route.fulfill({ json: { data: { models: [{ id: 'mock-model' }, { id: 'mock-model-next', contextWindow: 128000 }] }, error: null } });
  });
  await page.goto('/#/chat');
  await page.getByTestId('assistant-input-tools').click();
  const trigger = page.getByTestId('assistant-model-trigger');
  await expect(trigger).toHaveText('下一条会用：通用 API（按量） · mock-model');
  await trigger.click();
  await page.getByRole('button', { name: '获取模型列表', exact: true }).click();
  await page.getByRole('option', { name: /mock-model-next/ }).click();
  await expect(trigger).toHaveText('下一条会用：通用 API（按量） · mock-model-next');
  const settings = (await (await request.get(`${api}/api/settings`)).json()).data;
  expect(settings.model).toBe('mock-model-next');
  expect(settings.profiles.find((profile: { id: string }) => profile.id === settings.activeProfileId).model).toBe('mock-model-next');
  await page.reload();
  await page.getByTestId('assistant-input-tools').click();
  await expect(trigger).toHaveText('下一条会用：通用 API（按量） · mock-model-next');
  await expect(page.getByTestId('context-usage-trigger')).toBeVisible();
});
