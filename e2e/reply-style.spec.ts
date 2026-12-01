import { test, expect, type APIRequestContext } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL!;
test.beforeEach(() => resetE2eDatabase());
test.afterAll(() => e2eDatabase.$disconnect());

async function stored(request: APIRequestContext, identity: 'work' | 'study') {
  const response = await request.get(`${api}/api/settings/reply-style/${identity}`);
  expect(response.ok()).toBe(true);
  return (await response.json()).data as { replyStyle: string; defaultReplyStyle: string };
}

test('drafts, a delayed save, clearing and restoring are scoped to their assistant', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/#/settings/model');
  const section = page.getByRole('region', { name: '回复风格', exact: true });
  const work = section.getByRole('tab', { name: '工作助手' });
  const study = section.getByRole('tab', { name: '学习助手' });
  const field = section.getByRole('textbox', { name: '风格要求' });
  const save = section.getByRole('button', { name: '保存回复风格' });
  const reset = section.getByRole('button', { name: '恢复默认' });
  const workText = '先给结论。\n再给证据。';
  const studyText = '每次用一个例子。';
  const { defaultReplyStyle } = await stored(request, 'work');
  await expect(field).toHaveValue(defaultReplyStyle);
  await field.fill(workText);
  await study.click();
  await expect(field).toHaveValue(defaultReplyStyle);
  await field.fill(studyText);
  await work.click();
  await expect(field).toHaveValue(workText);
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); });
  await expect(field).toHaveValue(workText);

  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/settings/reply-style/work', async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await save.click();
  try {
    await expect(field).toBeDisabled();
    await study.click();
    await expect(field).toHaveValue(studyText);
    await expect(field).toBeEnabled();
  } finally { release(); }
  await expect(page.getByText('工作助手的回复风格已保存', { exact: true })).toBeVisible();
  await expect(field).toHaveValue(studyText);
  await save.click();
  await expect.poll(async () => (await stored(request, 'study')).replyStyle).toBe(studyText);
  expect((await (await request.get(`${api}/api/settings`)).json()).data.apiKeyConfigured).toBe(false);
  await page.reload();
  await expect(field).toHaveValue(workText);
  await study.click();
  await expect(field).toHaveValue(studyText);

  // Reset edits just the active draft until Save. An explicit empty value survives reload.
  await reset.click();
  await expect(field).toHaveValue(defaultReplyStyle);
  expect((await stored(request, 'study')).replyStyle).toBe(studyText);
  await save.click();
  await expect.poll(async () => (await stored(request, 'study')).replyStyle).toBe(defaultReplyStyle);
  expect((await stored(request, 'work')).replyStyle).toBe(workText);
  await field.fill('');
  const [clearRequest] = await Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname === '/api/settings/reply-style/study' && request.method() === 'PATCH'),
    save.click(),
  ]);
  expect(clearRequest.postDataJSON()).toEqual({ replyStyle: '' });
  const clearResponse = await clearRequest.response();
  expect(clearResponse?.status()).toBe(200);
  expect((await clearResponse!.json()).data.replyStyle).toBe('');
  await expect.poll(async () => (await stored(request, 'study')).replyStyle).toBe('');
  await page.reload();
  await expect(field).toHaveValue(workText);
  await reset.click();
  await expect(field).toHaveValue(defaultReplyStyle);
  expect((await stored(request, 'work')).replyStyle).toBe(workText);
  await save.click();
  await expect.poll(async () => (await stored(request, 'work')).replyStyle).toBe(defaultReplyStyle);
  await study.click();
  await expect(field).toHaveValue('');
  expect((await stored(request, 'study')).replyStyle).toBe('');

  await page.evaluate(() => localStorage.setItem('dovun.language', 'en'));
  await page.reload();
  const english = page.getByRole('region', { name: 'Reply style', exact: true });
  await expect(english.getByRole('tab', { name: 'Work assistant' })).toHaveAttribute('aria-selected', 'true');
  await english.getByRole('tab', { name: 'Study assistant' }).click();
  await expect(english.getByRole('textbox', { name: 'Style instructions' })).toHaveValue('');
  expect(errors).toEqual([]);
});

for (const width of [320, 390]) {
  test(`keyboard tabs, a single editor and controls fit at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/#/settings/model');
    const section = page.getByRole('region', { name: '回复风格', exact: true });
    await expect(page.getByRole('heading', { name: '回复风格', exact: true })).toHaveCount(1);
    const tabs = section.getByRole('tablist', { name: '回复风格' });
    const work = tabs.getByRole('tab', { name: '工作助手' });
    const study = tabs.getByRole('tab', { name: '学习助手' });
    await work.focus();
    for (const [key, selected] of [['ArrowRight', study], ['ArrowRight', work], ['End', study], ['Home', work], ['ArrowLeft', study]] as const) {
      await page.keyboard.press(key);
      await expect(selected).toBeFocused();
      await expect(selected).toHaveAttribute('aria-selected', 'true');
      const panel = section.getByRole('tabpanel', { name: await selected.innerText() });
      await expect(panel).toHaveId((await selected.getAttribute('aria-controls'))!);
      await expect(section.getByRole('tabpanel')).toHaveCount(1);
      await expect(section.getByRole('textbox')).toHaveCount(1);
    }
    await page.keyboard.press('Tab');
    // Radix puts the panel in the tab order before its field.
    await expect(section.getByRole('tabpanel')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(section.getByRole('textbox')).toBeFocused();
    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => { document.documentElement.className = theme; }, theme);
      for (const control of await section.getByRole('tab').all()) await expect(control).toBeVisible();
      for (const control of [...await section.getByRole('tab').all(), section.getByRole('textbox'), ...await section.getByRole('button').all()]) {
        const box = await control.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await section.screenshot({ path: info.outputPath(`reply-style-${width}-${theme}.png`) });
    }
  });
}
