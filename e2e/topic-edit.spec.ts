import { taskPageMore } from './task-view.js';
import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
async function data(response: Awaited<ReturnType<APIRequestContext['get']>>) {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}
async function topic(request: APIRequestContext, id: string) {
  return (await data(await request.get(`${apiUrl}/api/topics`))).find((item: { id: string }) => item.id === id);
}
async function openEdit(page: Page, id: string, name: string) {
  await page.goto(`/#/board/${id}`);
  await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveText(name);
  await taskPageMore(page).click();
  await page.getByRole('menuitem', { name: '编辑清单…', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑清单', exact: true });
  await expect(edit).toBeVisible();
  return edit;
}

test.beforeEach(resetE2eDatabase);
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

test.describe('编辑清单', () => {
  test('名称、颜色、目标在主区，描述与探索收起，归档与保存分开', async ({ page, request }) => {
    const list = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '季度复盘', description: '复盘文档', goal: '月底前完成', color: 'teal' } }));
    const edit = await openEdit(page, list.id, '季度复盘');

    await expect(edit.getByLabel('清单名称', { exact: true })).toBeFocused();
    await expect(edit.getByLabel('清单名称', { exact: true })).toHaveValue('季度复盘');
    await expect(edit.getByRole('group', { name: '清单颜色' }).getByRole('button', { name: '青', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(edit.getByLabel('目标', { exact: true })).toHaveValue('月底前完成');
    await expect(edit.getByLabel('目标截止日', { exact: true })).toBeVisible();
    await expect(edit.getByLabel('描述', { exact: true })).toBeHidden();
    await expect(edit.getByText('· 已填描述')).toBeVisible();
    await edit.locator('summary').filter({ hasText: '描述与探索属性' }).click();
    await expect(edit.getByLabel('描述', { exact: true })).toHaveValue('复盘文档');
    await expect(edit.getByLabel('当前仍在探索', { exact: true })).not.toBeChecked();

    // 归档入口不在底栏
    const footer = edit.locator('.topic-edit-foot');
    await expect(footer.getByRole('button', { name: '保存清单', exact: true })).toBeVisible();
    await expect(footer.getByRole('button', { name: '取消', exact: true })).toBeVisible();
    await expect(footer.getByRole('button', { name: /归档/ })).toHaveCount(0);
    await expect(edit.getByRole('button', { name: '归档清单…', exact: true })).toBeVisible();
  });

  test('保存写入全部字段并更新页头；清除截止日写入 null', async ({ page, request }) => {
    const list = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '写入检查', goalDueDate: '2026-12-20' } }));
    const edit = await openEdit(page, list.id, '写入检查');
    await expect(edit.getByText('有未保存的修改')).toHaveCount(0);

    await edit.getByLabel('清单名称', { exact: true }).fill('写入检查改');
    await expect(edit.getByText('有未保存的修改')).toBeVisible();
    await edit.getByRole('group', { name: '清单颜色' }).getByRole('button', { name: '蓝', exact: true }).click();
    await edit.getByLabel('目标', { exact: true }).fill('新的目标');
    await edit.getByRole('button', { name: '清除', exact: true }).click();
    await expect(edit.getByLabel('目标截止日', { exact: true })).toHaveValue('');
    await edit.locator('summary').filter({ hasText: '描述与探索属性' }).click();
    await edit.getByLabel('描述', { exact: true }).fill('新的描述');
    await edit.getByLabel('当前仍在探索', { exact: true }).check();
    await edit.getByRole('button', { name: '保存清单', exact: true }).click();
    await expect(edit).toBeHidden();

    await expect(page.getByRole('heading', { name: '写入检查改', exact: true })).toBeVisible();
    await expect(page.getByText('新的目标')).toBeVisible();
    expect(await topic(request, list.id)).toMatchObject({ name: '写入检查改', color: 'blue', goal: '新的目标', goalDueDate: null, description: '新的描述', isExploration: true });
  });

  test('取消与 Esc 不写入；名称为空时行内报错且不提交', async ({ page, request }) => {
    const list = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '不写入' } }));
    const before = await topic(request, list.id);
    let edit = await openEdit(page, list.id, '不写入');
    await edit.getByLabel('目标', { exact: true }).fill('不该保存');
    await edit.getByRole('button', { name: '取消', exact: true }).click();
    await expect(edit).toBeHidden();

    edit = await openEdit(page, list.id, '不写入');
    await expect(edit.getByLabel('目标', { exact: true })).toHaveValue('');
    await edit.getByLabel('目标', { exact: true }).fill('也不该保存');
    await page.keyboard.press('Escape');
    await expect(edit).toBeHidden();

    edit = await openEdit(page, list.id, '不写入');
    const name = edit.getByLabel('清单名称', { exact: true });
    await name.fill('   ');
    await edit.getByRole('button', { name: '保存清单', exact: true }).click();
    await expect(edit.getByText('清单名称不能为空', { exact: true })).toBeVisible();
    await expect(name).toHaveAttribute('aria-invalid', 'true');
    await expect(name).toBeFocused();
    await expect(edit).toBeVisible();
    await name.fill('不写入');
    await expect(edit.getByText('清单名称不能为空', { exact: true })).toHaveCount(0);
    await edit.getByRole('button', { name: '取消', exact: true }).click();

    expect((await topic(request, list.id)).revision).toBe(before.revision);
  });

  test('保存失败时表单保留并显示提示', async ({ page, request }) => {
    const list = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '冲突检查' } }));
    const edit = await openEdit(page, list.id, '冲突检查');
    await edit.getByLabel('目标', { exact: true }).fill('我的输入');
    // 别处先改了这份清单，打开中的表单仍带旧版本号
    await data(await request.patch(`${apiUrl}/api/topics/${list.id}`, { data: { description: '别处修改', expectedRevision: list.revision } }));
    await edit.getByRole('button', { name: '保存清单', exact: true }).click();

    await expect(edit.getByRole('alert')).toContainText('清单未保存');
    await expect(edit).toBeVisible();
    await expect(edit.getByLabel('目标', { exact: true })).toHaveValue('我的输入');
    await expect(edit.getByRole('button', { name: '保存清单', exact: true })).toBeEnabled();
    expect((await topic(request, list.id)).goal ?? '').toBe('');
  });

  test('取消归档确认后回到编辑，输入保留', async ({ page, request }) => {
    const list = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '暂不归档' } }));
    const edit = await openEdit(page, list.id, '暂不归档');
    await edit.getByLabel('目标', { exact: true }).fill('保留的输入');
    await edit.getByRole('button', { name: '归档清单…', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '归档清单', exact: true });
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(edit).toBeVisible();
    await expect(edit.getByLabel('目标', { exact: true })).toHaveValue('保留的输入');
    await expect(edit.getByRole('alert')).toHaveCount(0);
    expect(await topic(request, list.id)).toBeTruthy();
  });

  test('手机上是底部抽屉，底栏保存可点，折叠区可展开', async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    const list = await data(await request.post(`${apiUrl}/api/topics`, { data: { name: '手机编辑', description: '很长的描述\n'.repeat(20) } }));
    const edit = await openEdit(page, list.id, '手机编辑');
    await expect.poll(() => edit.evaluate((node) => node.getAnimations().filter((animation) => animation.playState === 'running').length)).toBe(0);
    const box = await edit.evaluate((node) => { const rect = node.getBoundingClientRect(); return { left: rect.left, width: rect.width, bottom: window.innerHeight - rect.bottom, viewport: window.innerWidth, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }; });
    expect(Math.abs(box.bottom)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - box.viewport)).toBeLessThanOrEqual(1);
    expect(box.overflow).toBeLessThanOrEqual(1);

    await edit.locator('summary').filter({ hasText: '描述与探索属性' }).click();
    await edit.getByLabel('当前仍在探索', { exact: true }).check();
    const save = edit.getByRole('button', { name: '保存清单', exact: true });
    await expect(save).toBeInViewport();
    expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(43);
    await save.click();
    await expect(edit).toBeHidden();
    expect((await topic(request, list.id)).isExploration).toBe(true);
  });
});
