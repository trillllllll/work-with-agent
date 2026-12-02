import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { app } from '../../src/app.js';
import { createOwnerBootstrapToken } from '../../src/application/security.js';
import { prisma } from '../../src/infrastructure/prisma.js';
import { definitions, ProjectFixtures } from './remote.js';
import { http } from './http.js';

const projects = new ProjectFixtures();
vi.mock('../../src/plugins/fetch.js', () => ({
  pluginFetch: (url: string, options?: RequestInit) => projects.fetch(url, options),
}));
beforeAll(() => {
  vi.stubEnv('DOVUN_PLUGIN_CATALOG', JSON.stringify(definitions));
  for (const key of ['A', 'B', 'CAD', 'STOCK']) vi.stubEnv('DOVUN_PLUGIN_TOKEN_' + key, 'synthetic-' + key);
});
afterAll(() => vi.unstubAllEnvs());

// Run inside either a browser or the explicit DOM fallback. Interact only through rendered controls.
async function interact(stage: 'start' | 'reopen') {
  const wait = async <T>(lookup: () => T | undefined | null) => {
    const until = Date.now() + 6000;
    while (Date.now() < until) {
      const found = lookup();
      if (found) return found;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Control unavailable: ' + document.body.textContent?.slice(-2000));
  };
  const button = (name: string) =>
    wait(() =>
      Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === name && !b.disabled),
    );
  const choose = async (label: string, value: string) => {
    const el = await wait(() =>
      Array.from(document.querySelectorAll('select')).find(
        (s) => s.parentElement?.textContent?.startsWith(label) && Array.from(s.options).some((o) => o.value === value),
      ),
    );
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el;
  };
  await choose('服务和账号', 'cad/a');
  if (stage === 'start') {
    (await button('启用连接')).click();
    (await button('发现工具')).click();
    await choose('选择工具', 'build');
    const subjects = Array.from((await choose('允许使用', 'workbench')).options, option => option.value);
    if (subjects.join(',') !== 'workbench,work,study') throw new Error('Unexpected plugin subjects: ' + subjects.join(','));
    const input = await wait(() => document.querySelector<HTMLInputElement>('input[aria-label=shape]'));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'box');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    (await button('审查并授权')).click();
    await wait(() => document.querySelector('[role=alertdialog],[role=dialog]')?.textContent?.includes('box'));
    (await button('确认本次授权')).click();
    (await button('执行已授权动作')).click();
    await wait(() => document.querySelector('[aria-live=polite]')?.textContent?.includes('进行中'));
  } else {
    const history = await wait(() =>
      Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('build · 进行中')),
    );
    history.click();
    await wait(() => document.querySelector('a[href="https://model.example/projects/view/asset-7"]'));
    return document.querySelector('[aria-live=polite]')?.textContent;
  }
}
it('authorizes exact arguments, generates, reopens the connections page and follows its safe project link', async () => {
  const predicate = { connection: { provider: 'cad' } };
  await prisma.pluginInvocation.deleteMany({ where: { grant: predicate } });
  await prisma.pluginGrant.deleteMany({ where: predicate });
  await prisma.pluginConnection.deleteMany({ where: { provider: 'cad' } });
  const root = fileURLToPath(new URL('../../../client/', import.meta.url));
  const entry = fileURLToPath(new URL('./ui-entry.tsx', import.meta.url));
  // Compile only this test entry in memory. No development listener or distributable build.
  const result = await build({
    root,
    configFile: false,
    logLevel: 'error',
    esbuild: { jsx: 'automatic', jsxDev: false },
    resolve: { alias: { '@': root + 'src' } },
    define: { 'process.env.NODE_ENV': '"development"' },
    build: { write: false, minify: false, lib: { entry, name: 'PluginUITest', formats: ['iife'] } },
  });
  const out = Array.isArray(result) ? result[0] : result;
  if (!('output' in out)) throw new Error('UI test bundle unavailable');
  const script = out.output.find((c) => c.type === 'chunk')!.code;
  const login = await http(app, '/api/v1/auth/session', 'POST', { bootstrapToken: createOwnerBootstrapToken() });
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const html = '<!doctype html><meta charset="utf-8"><meta name="csrf" content="' + login.body.data.csrfToken + '"><div id="root"></div>';
  const dispatch = async (path: string, method: string, body: string | undefined, headers: Record<string, string>) => {
    if (!path.startsWith('/api/')) throw new Error('Unexpected browser destination');
    return http(app, path, method, body ? JSON.parse(body) : undefined, { ...headers, cookie });
  };
  let capture: string | undefined;
  if (process.env.DOVUN_TEST_JSDOM) {
    const { JSDOM } = createRequire(import.meta.url)(process.env.DOVUN_TEST_JSDOM);
    for (const stage of ['start', 'reopen'] as const) {
      const dom = new JSDOM(html, {
        url: 'http://127.0.0.1/#/connections',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
      });
      const w = dom.window;
      Object.assign(w, {
        Headers,
        Response,
        Request,
        structuredClone,
        ResizeObserver: class {
          observe() {}
          disconnect() {}
          unobserve() {}
        },
        fetch: async (path: string, init: RequestInit = {}) => {
          const h = Object.fromEntries(new Headers(init.headers));
          const r = await dispatch(path, init.method ?? 'GET', init.body as string, h);
          return new Response(r.text, { status: r.status, headers: { 'content-type': 'application/json' } });
        },
      });
      w.localStorage.setItem('dovun.language', 'zh-CN');
      try {
        w.eval(script);
        capture = await w.eval('(' + interact.toString() + ')')(stage);
      } finally {
        w.close();
      }
      projects.phase = 'ready';
    }
  } else {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ locale: 'zh-CN' });
      page.on('pageerror', (error) => console.error('Workbench Chromium page error:', error));
      await page.route('**/*', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/')
          return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html + '<script src="/ui-test.js"></script>' });
        if (path === '/ui-test.js') return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body: script });
        const r = await dispatch(
          path,
          route.request().method(),
          route.request().postData() ?? undefined,
          route.request().headers(),
        );
        await route.fulfill({ status: r.status, contentType: 'application/json', body: r.text });
      });
      await page.goto('http://127.0.0.1/#/connections');
      expect(await page.evaluate(() => document.characterSet)).toBe('UTF-8');
      await page.evaluate(interact, 'start');
      projects.phase = 'ready';
      await page.reload();
      capture = await page.evaluate(interact, 'reopen');
    } finally {
      await browser.close();
    }
  }
  expect(capture).toContain('Housing');
  expect(capture).toContain('model/gltf-binary');
  expect(capture).not.toContain('PRIVATE');
  expect(projects.calls.filter((c) => c.name === 'build').map((c) => c.args)).toEqual([{ shape: 'box' }]);
});
