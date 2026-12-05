import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

test.beforeEach(async () => { await resetE2eDatabase(); });
test.afterAll(() => e2eDatabase.$disconnect());

test('English subscription save explains account-level Extra Usage', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('dovun.language', 'en'));
  await page.goto('/#/settings/model');
  await page.getByRole('button', { name: 'New profile' }).click();
  const editor = page.getByRole('dialog').last();
  await editor.getByLabel('API source').selectOption('kimi-code');
  await expect(editor.getByRole('button', { name: 'Save subscription' })).toHaveAccessibleDescription(
    'If Extra Usage is on, Kimi may use that balance after your included quota runs out. To use only your included quota, turn off Extra Usage in Kimi.',
  );
});

test('Settings API subscription profile and explicit assistant send', async ({ page, request }) => {
  const base = process.env.E2E_API_URL!;
  const fakeKey = 'sk-kimi-synthetic-browser-fixture';
  const generic = await request.patch(base + '/api/settings', { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'synthetic-generic-key' } });
  expect(generic.ok()).toBe(true);
  await page.goto('/#/settings/model');
  await page.getByRole('button', { name: '新建配置' }).click();
  const editor = page.getByRole('dialog').last();
  const billingNote = '套餐额度用完后，如果已在 Kimi 开启加油包，Kimi 可能继续从加油包余额扣费。只想用套餐额度，请在 Kimi 关闭加油包。';
  await expect(editor.getByText(billingNote, { exact: true })).toHaveCount(0);
  await editor.getByLabel('API 来源').selectOption('kimi-code');
  await expect(editor.getByText(billingNote, { exact: true })).toBeVisible();
  await expect(editor.getByRole('button', { name: '保存套餐配置' })).toHaveAccessibleDescription(billingNote);
  await editor.getByLabel('套餐服务地区').selectOption('https://api.kimi.com/coding/v1');
  await expect(editor.getByText('https://api.kimi.com/coding/v1', { exact: true })).toBeVisible();
  await expect(editor.getByLabel('Kimi Code Console 套餐 API Key')).toHaveValue('');
  await expect(editor.getByRole('button', { name: '获取模型列表' })).toHaveCount(0);
  const catalogRequests: string[] = [];
  page.on('request', req => { if (/\/api\/settings\/(models|context-window\/probe)/.test(new URL(req.url()).pathname)) catalogRequests.push(req.url()); });
  await editor.getByRole('button', { name: '选择模型' }).click();
  await expect(page.getByText('公开推荐，当前账号权限未验证', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '官方模型目录' })).toHaveAttribute('href', 'https://www.kimi.com/code/docs/kimi-code/models.html');
  await expect(page.getByRole('listbox', { name: '选择模型' }).getByRole('option')).toHaveText([
    'k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed',
  ]);
  const settingsShot = test.info().outputPath('kimi-static-models.png');
  await page.screenshot({ path: settingsShot, animations: 'disabled' });
  await test.info().attach('kimi-static-models', { path: settingsShot, contentType: 'image/png' });
  if (test.info().project.name === 'chromium') {
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    const darkShot = test.info().outputPath('kimi-static-models-dark.png');
    await page.screenshot({ path: darkShot, animations: 'disabled' });
    await test.info().attach('kimi-static-models-dark', { path: darkShot, contentType: 'image/png' });
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
  }
  await page.getByRole('textbox', { name: '搜索或直接输入模型 ID…' }).fill('k3.1-pro');
  await page.getByRole('textbox', { name: '搜索或直接输入模型 ID…' }).press('Enter');
  await expect(editor.getByLabel('模型名称')).toHaveValue('k3.1-pro');
  await editor.getByRole('button', { name: '选择模型' }).click();
  await page.getByRole('textbox', { name: '搜索或直接输入模型 ID…' }).fill('synthetic-custom-model');
  await page.getByRole('option', { name: '使用自定义模型「synthetic-custom-model」' }).click();
  await expect(editor.getByLabel('模型名称')).toHaveValue('synthetic-custom-model');
  await editor.getByLabel('模型名称').fill('kimi-for-coding');
  expect(catalogRequests).toEqual([]);
  await editor.getByRole('button', { name: '取消' }).click();

  // Provision a synthetic credential via the test API. The browser never receives it or types it.
  const saved = await request.post(base + '/api/settings/profiles', { data: { source: 'kimi-code', name: 'Browser fixture', model: 'kimi-for-coding', baseUrl: 'https://api.kimi.ai/coding/v1', apiKey: fakeKey } });
  expect(saved.status()).toBe(200);
  expect(await saved.text()).not.toContain(fakeKey);
  const id = (await saved.json()).data.profiles.find((p: { source?: string }) => p.source === 'kimi-code').id;

  await page.reload();
  await page.getByRole('article').filter({ hasText: 'Browser fixture' }).getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByLabel('配置名称').fill('Synthetic overseas');
  await expect(editor.getByLabel('Kimi Code Console 套餐 API Key')).toHaveValue('');
  await editor.getByRole('button', { name: '选择模型' }).click();
  await expect(page.getByRole('option', { name: 'kimi-for-coding', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('option', { name: 'kimi-for-coding', exact: true }).click();
  await editor.getByRole('button', { name: '保存套餐配置' }).click();
  await expect(page.getByRole('heading', { name: 'Synthetic overseas' })).toBeVisible();
  expect(catalogRequests).toEqual([]);
  await page.reload();
  await expect(page.getByRole('article').filter({ hasText: 'Synthetic overseas' })).toContainText('https://api.kimi.ai/coding/v1');
  await page.goto('/#/chat');
  await page.getByTestId('assistant-input-tools').click();
  const picker = page.getByTestId('assistant-model-trigger');
  await expect(picker).toContainText('下一条会用');
  await expect(picker).toContainText('通用 API（按量） · mock-model');
  await expect(picker).not.toContainText('Synthetic overseas');
  await picker.click();
  const subscriptionOption = page.getByRole('button', { name: /Kimi Code 会员套餐 · Synthetic overseas/ });
  await expect(subscriptionOption).toHaveAttribute('aria-pressed', 'false');
  await subscriptionOption.click();
  await expect(picker).toContainText('下一条会用');
  await expect(picker).toContainText('Kimi Code 会员套餐');
  await expect(picker).toContainText('Synthetic overseas');
  await expect(picker).toContainText('kimi-for-coding');
  const chatShot = test.info().outputPath('kimi-next-turn.png');
  await page.screenshot({ path: chatShot, animations: 'disabled' });
  await test.info().attach('kimi-next-turn', { path: chatShot, contentType: 'image/png' });
  await picker.click();
  await expect(page.getByRole('button', { name: /Kimi Code 会员套餐 · Synthetic overseas/ })).toHaveAttribute('aria-pressed', 'true');
  if (test.info().project.name === 'mobile') {
    const menu = await page.locator('[data-slot="popover-content"]').last().boundingBox();
    const viewport = page.viewportSize()!;
    expect(menu).not.toBeNull();
    expect(menu!.x).toBeGreaterThanOrEqual(0);
    expect(menu!.x + menu!.width).toBeLessThanOrEqual(viewport.width);
  }
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.getByLabel('向 AI 提问').fill('Synthetic fixture: read the clock.');
  const outgoing = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const sent = await outgoing;
  expect(sent.postDataJSON().subscriptionProfileId).toBe(id);
  expect(sent.postData()).not.toContain(fakeKey);
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText('Synthetic subscription tool turn complete.');

  const nextModel = page.getByTestId('assistant-next-model');
  // Sending no longer consumes the explicit choice.
  await expect(nextModel).toContainText('Kimi Code 会员套餐');
  await expect(nextModel).toContainText('Synthetic overseas');
  await expect(nextModel).not.toContainText('选择本次模型');

  // A refreshed page reads the same saved work selection from the server.
  await page.reload();
  await expect(nextModel).toContainText('Kimi Code 会员套餐');
  await expect(nextModel).toContainText('Synthetic overseas');

  // Consecutive send in the same conversation still uses the subscription.
  await page.getByLabel('向 AI 提问').fill('Synthetic fixture: read the clock again.');
  const secondOutgoing = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  expect((await secondOutgoing).postDataJSON().subscriptionProfileId).toBe(id);
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText('Synthetic subscription tool turn complete.');

  // A new conversation keeps the same explicit work selection.
  const firstConversation = await page.evaluate(() => localStorage.getItem('dovun.conversationId'));
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await expect(nextModel).toContainText('Kimi Code 会员套餐');

  // Reopening an older conversation from history also keeps it.
  await page.getByTestId('assistant-more-actions').click();
  const historyItem = page.getByRole('menuitem', { name: '历史对话', exact: true });
  if (await historyItem.isVisible().catch(() => false)) {
    await historyItem.click();
  } else {
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '历史对话', exact: true }).click();
  }
  const historySheet = page.locator('.assistant-tools-sheet');
  await expect(historySheet).toBeVisible();
  await historySheet.locator('button:has(time)').first().click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('dovun.conversationId'))).toBe(firstConversation);
  await expect(nextModel).toContainText('Kimi Code 会员套餐 · Synthetic overseas');

  // The study assistant starts from its own default; work's choice does not leak across.
  await page.getByTestId('assistant-more-actions').click();
  await page.getByRole('menuitem', { name: '学习助手', exact: true }).click();
  await expect(nextModel).toHaveText('下一条会用：通用 API（按量） · mock-model');
  await page.getByLabel('向 AI 提问').fill('Synthetic study generic message.');
  const studyGenericOutgoing = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const studyGeneric = await studyGenericOutgoing;
  expect(studyGeneric.postDataJSON().identityId).toBe('study');
  expect(studyGeneric.postDataJSON().subscriptionProfileId).toBeUndefined();
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText(/Mock 模型回复。|当前任务已读取完成。/);

  // Saving the subscription for study is independent and applies to its next request.
  await page.getByTestId('assistant-input-tools').click();
  await picker.click();
  await page.getByRole('button', { name: /Kimi Code 会员套餐 · Synthetic overseas/ }).click();
  await expect(picker).toContainText('Kimi Code 会员套餐 · Synthetic overseas');
  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.getByLabel('向 AI 提问').fill('Synthetic study subscription message.');
  const studySubscriptionOutgoing = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const studySubscription = await studySubscriptionOutgoing;
  expect(studySubscription.postDataJSON().identityId).toBe('study');
  expect(studySubscription.postDataJSON().subscriptionProfileId).toBe(id);
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText('Synthetic subscription tool turn complete.');

  // Work kept its own subscription; switching back must not show study's or the generic default.
  await page.getByTestId('assistant-more-actions').click();
  await page.getByRole('menuitem', { name: '工作助手', exact: true }).click();
  await expect(nextModel).toContainText('Kimi Code 会员套餐 · Synthetic overseas');

  // Explicitly switching work back to the generic API only changes work.
  await page.getByTestId('assistant-input-tools').click();
  await picker.click();
  await page.getByRole('button', { name: /通用 API（按量） · mock-model/ }).click();
  await expect(picker).toContainText('下一条会用：通用 API（按量） · mock-model');
  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.getByLabel('向 AI 提问').fill('Synthetic work generic follow-up.');
  const genericOutgoing = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const genericSent = await genericOutgoing;
  expect(genericSent.postDataJSON().subscriptionProfileId).toBeUndefined();
  expect(genericSent.postDataJSON().identityId).toBe('work');
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText(/Mock 模型回复。|当前任务已读取完成。/);

  // Study still uses the subscription after work switched back.
  await page.getByTestId('assistant-more-actions').click();
  await page.getByRole('menuitem', { name: '学习助手', exact: true }).click();
  await expect(nextModel).toContainText('Kimi Code 会员套餐 · Synthetic overseas');
  await expect(page.getByLabel('向 AI 提问')).toHaveValue('');
});


test('same model ID keeps generic default and one-shot Kimi channels distinct', async ({ page, request }) => {
  const base = process.env.E2E_API_URL!;
  const model = 'kimi-for-coding';
  const generic = await request.post(base + '/api/settings/profiles', { data: {
    name: 'Same ID generic', baseUrl: 'http://127.0.0.1:4010/v1', model, apiKey: 'synthetic-generic-same-id', contextWindow: 128000,
  } });
  expect(generic.ok()).toBe(true);
  const subscription = await request.post(base + '/api/settings/profiles', { data: {
    source: 'kimi-code', name: 'Same ID Kimi', baseUrl: 'https://api.kimi.ai/coding/v1', model, apiKey: 'sk-kimi-synthetic-browser-fixture',
  } });
  expect(subscription.ok()).toBe(true);
  const subscriptionId = (await subscription.json()).data.profiles.find((profile: { source?: string }) => profile.source === 'kimi-code').id;

  await page.goto('/#/settings/model');
  const genericCard = page.getByRole('article').filter({ hasText: 'Same ID generic' });
  const subscriptionCard = page.getByRole('article').filter({ hasText: 'Same ID Kimi' });
  await expect(genericCard).toContainText('当前默认');
  await expect(genericCard).toContainText(model);
  await expect(subscriptionCard).toContainText('Kimi Code 会员套餐');
  await expect(subscriptionCard).toContainText(model);
  await expect(subscriptionCard).not.toContainText('当前默认');

  await page.goto('/#/chat');
  const nextModel = page.getByTestId('assistant-next-model');
  await expect(nextModel).toBeVisible();
  await expect(nextModel).toHaveText(`下一条会用：通用 API（按量） · ${model}`);
  await expect(page.getByRole('button', { name: '关闭详情' })).toHaveCount(0);
  await page.getByTestId('assistant-input-tools').click();
  const picker = page.getByTestId('assistant-model-trigger');
  await expect(picker).toContainText(`下一条会用：通用 API（按量） · ${model}`);
  await picker.click();
  const genericOption = page.getByRole('button', { name: `通用 API（按量） · ${model}`, exact: true });
  const subscriptionOption = page.getByRole('button', { name: `Kimi Code 会员套餐 · Same ID Kimi · ${model}`, exact: true });
  await expect(genericOption).toHaveAttribute('aria-pressed', 'true');
  await expect(subscriptionOption).toHaveAttribute('aria-pressed', 'false');
  await subscriptionOption.click();
  await expect(picker).toContainText(`下一条会用：Kimi Code 会员套餐 · Same ID Kimi · ${model}`);
  await picker.click();
  await expect(genericOption).toHaveAttribute('aria-pressed', 'false');
  await expect(subscriptionOption).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '关闭详情' }).click();
  await expect(nextModel).toBeVisible();
  await expect(nextModel).toHaveText(`下一条会用：Kimi Code 会员套餐 · Same ID Kimi · ${model}`);
  const composerShot = test.info().outputPath('same-id-kimi-composer.png');
  await page.screenshot({ path: composerShot, animations: 'disabled' });
  await test.info().attach('same-id-kimi-composer', { path: composerShot, contentType: 'image/png' });

  const ring = page.getByTestId('context-usage-ring');
  await page.getByLabel('向 AI 提问').fill('Synthetic fixture: read the clock.');
  await expect(ring).toContainText(/[1-9][0-9]*/);
  await expect(ring).not.toContainText('%');
  await expect(ring).not.toHaveAttribute('data-percent', /./);
  await expect(ring).not.toHaveAttribute('data-window', /./);
  const kimiOutgoing = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  expect((await kimiOutgoing).postDataJSON().subscriptionProfileId).toBe(subscriptionId);
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText('Synthetic subscription tool turn complete.');
  await expect(nextModel).toBeVisible();
  await expect(nextModel).toHaveText(`下一条会用：Kimi Code 会员套餐 · Same ID Kimi · ${model}`);
  await expect(nextModel).not.toContainText('选择本次模型');

  await page.getByTestId('assistant-input-tools').click();
  await expect(picker).toContainText(`下一条会用：Kimi Code 会员套餐 · Same ID Kimi · ${model}`);
  await picker.click();
  await expect(genericOption).toHaveAttribute('aria-pressed', 'false');
  await expect(subscriptionOption).toHaveAttribute('aria-pressed', 'true');
  await genericOption.click();
  await expect(picker).toContainText(`下一条会用：通用 API（按量） · ${model}`);
  await page.getByRole('button', { name: '关闭详情' }).click();
  await expect(nextModel).toBeVisible();
  await expect(nextModel).toHaveText(`下一条会用：通用 API（按量） · ${model}`);
  await page.getByLabel('向 AI 提问').fill('Synthetic same-id generic follow-up.');
  await expect(ring).toHaveAttribute('data-window', '128000');
  await expect(ring).toContainText('%');
  const genericOutgoing = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  expect((await genericOutgoing).postDataJSON().subscriptionProfileId).toBeUndefined();
  await expect(page.locator('.assistant-message[data-role=assistant]').last()).toContainText('Synthetic generic same-id channel reply.');
});

test('blocks sending when the saved subscription is deleted or the new choice cannot be saved', async ({ page, request }) => {
  const base = process.env.E2E_API_URL!;
  const fakeKey = 'sk-kimi-synthetic-browser-fixture';
  await request.patch(base + '/api/settings', { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'synthetic-generic-key' } });
  const saved = await request.post(base + '/api/settings/profiles', { data: { source: 'kimi-code', name: 'Blocked fixture', model: 'kimi-for-coding', baseUrl: 'https://api.kimi.ai/coding/v1', apiKey: fakeKey } });
  const profileId = (await saved.json()).data.profiles.find((profile: { source?: string }) => profile.source === 'kimi-code').id;

  await page.goto('/#/chat');
  const sheet = page.locator('.assistant-tools-sheet');
  const openInputTools = async () => {
    await expect(sheet).toBeHidden();
    await page.getByTestId('assistant-input-tools').click();
    await expect(sheet).toBeVisible();
  };
  const closeInputTools = async () => {
    // The model picker popover can still be in its close transition; wait for the real menu to close
    // before clicking the sheet's close button, exactly as a user would see it disappear first.
    await expect(page.locator('[data-slot="popover-content"]').last()).toBeHidden();
    await page.getByRole('button', { name: '关闭详情' }).click();
    await expect(sheet).toBeHidden();
    // The sheet returns focus to its trigger after the close transition. Waiting for that real
    // focus state prevents a later Enter from activating the trigger instead of the composer.
    await expect(page.getByTestId('assistant-input-tools')).toBeFocused();
  };
  await openInputTools();
  const picker = page.getByTestId('assistant-model-trigger');
  await picker.click();
  await page.getByRole('button', { name: /Kimi Code 会员套餐 · Blocked fixture/ }).click();
  await expect(picker).toContainText('Kimi Code 会员套餐 · Blocked fixture');
  await closeInputTools();

  // A failed save keeps the next send blocked and never falls back to the previous model.
  await page.route('**/api/settings/model-selection/work', route => route.fulfill({ status: 500, json: { data: null, error: 'Synthetic model selection save failure' } }));
  await openInputTools();
  await picker.click();
  await page.getByRole('button', { name: /通用 API（按量） · mock-model/ }).click();
  await expect(picker).toContainText('下一条会用：选择本次模型');
  await closeInputTools();
  await expect(page.getByRole('alert')).toContainText('Synthetic model selection save failure');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  let chatPosts = 0;
  page.on('request', req => { if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat') chatPosts++; });
  await page.getByLabel('向 AI 提问').fill('This must not be sent.');
  await page.keyboard.press('Enter');
  // The send control is disabled; this bounded observation catches any mistaken submit immediately.
  await page.waitForTimeout(300);
  expect(chatPosts).toBe(0);

  // After the server recovers, the explicit switch back works.
  await page.unroute('**/api/settings/model-selection/work');
  await openInputTools();
  await picker.click();
  await page.getByRole('button', { name: /通用 API（按量） · mock-model/ }).click();
  await expect(picker).toContainText('下一条会用：通用 API（按量） · mock-model');
  await closeInputTools();
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();

  // Select the subscription again, then delete it from the server.
  await openInputTools();
  await picker.click();
  await page.getByRole('button', { name: /Kimi Code 会员套餐 · Blocked fixture/ }).click();
  await closeInputTools();
  const removed = await request.delete(`${base}/api/settings/profiles/${profileId}`);
  expect(removed.ok()).toBe(true);
  await page.reload();
  const nextModel = page.getByTestId('assistant-next-model');
  await expect(nextModel).toContainText('所选配置不可用');
  await expect(page.getByRole('alert')).toContainText('这个助手原来选择的 Kimi Code 套餐已失效或被删除');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  chatPosts = 0;
  await page.getByLabel('向 AI 提问').fill('This must not be sent either.');
  await page.keyboard.press('Enter');
  // Deleted subscription: same bounded check that Enter cannot bypass the disabled send control.
  await page.waitForTimeout(300);
  expect(chatPosts).toBe(0);
});
