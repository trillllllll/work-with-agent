// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(fileURLToPath(new URL('../offline-worker.js', import.meta.url)), 'utf8');
const origin = 'https://app.example.test';

type Client = { url: string; focus: () => Promise<void>; postMessage: (message: unknown) => void };

function loadWorker(clients: Client[]) {
  const handlers = new Map<string, (event: any) => void>();
  const shown: Array<{ title: string; options: any }> = [];
  const opened: string[] = [];
  const self = {
    location: { origin },
    addEventListener: (name: string, handler: (event: any) => void) => handlers.set(name, handler),
    registration: { showNotification: async (title: string, options: any) => { shown.push({ title, options }); } },
    clients: {
      matchAll: async () => clients,
      openWindow: async (url: string) => { opened.push(url); return null; },
    },
  };
  vm.runInContext(source, vm.createContext({ self, URL, URLSearchParams, TextEncoder, Response, Headers, crypto, caches: {}, console, fetch: vi.fn(), Promise }));
  return { handlers, shown, opened };
}

async function dispatch(handlers: Map<string, (event: any) => void>, name: string, event: any) {
  let waiting: Promise<unknown> | undefined;
  handlers.get(name)?.({ ...event, waitUntil: (promise: Promise<unknown>) => { waiting = promise; } });
  await waiting;
  expect(waiting).toBeTruthy();
}

describe('service worker push navigation', () => {
  it('shows the generic payload and posts a same-origin round to an already open window', async () => {
    const focus = vi.fn(async () => {});
    const postMessage = vi.fn();
    const worker = loadWorker([{ url: `${origin}/#/today`, focus, postMessage }]);
    await dispatch(worker.handlers, 'push', {
      data: { json: () => ({ title: 'Dovun · 编排待验收', body: '有一轮编排已完成，等待验收。', tag: 'round-1', url: '/#/runs?orchestration=orch_123' }) },
    });
    expect(worker.shown).toEqual([{ title: 'Dovun · 编排待验收', options: expect.objectContaining({ body: '有一轮编排已完成，等待验收。', data: { url: '/#/runs?orchestration=orch_123' } }) }]);
    expect(worker.opened).toEqual([]);

    await dispatch(worker.handlers, 'notificationclick', {
      notification: { close: vi.fn(), data: { url: '/#/runs?orchestration=orch_123' } },
    });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ type: 'dovun-push-open', url: '/#/runs?orchestration=orch_123' });
    expect(worker.opened).toEqual([]);
  });

  it('opens a new window at the exact round when no app window exists', async () => {
    const worker = loadWorker([]);
    await dispatch(worker.handlers, 'notificationclick', {
      notification: { close: vi.fn(), data: { url: '/#/runs?orchestration=orch_123' } },
    });
    expect(worker.opened).toEqual([`${origin}/#/runs?orchestration=orch_123`]);
  });

  it('does not treat a lookalike origin-prefix window as the app', async () => {
    const postMessage = vi.fn();
    const worker = loadWorker([{ url: 'https://app.example.test.evil.example/#/today', focus: vi.fn(async () => {}), postMessage }]);
    await dispatch(worker.handlers, 'notificationclick', {
      notification: { close: vi.fn(), data: { url: '/#/runs?orchestration=orch_123' } },
    });
    expect(postMessage).not.toHaveBeenCalled();
    expect(worker.opened).toEqual([`${origin}/#/runs?orchestration=orch_123`]);
  });

  it('drops other origins and protocol-relative targets before showing or opening them', async () => {
    const worker = loadWorker([]);
    await dispatch(worker.handlers, 'push', {
      data: { json: () => ({ title: 'Dovun', body: 'x', url: '//evil.example/#/runs?orchestration=orch_123' }) },
    });
    expect(worker.shown[0]!.options.data.url).toBe('/');
    await dispatch(worker.handlers, 'notificationclick', {
      notification: { close: vi.fn(), data: { url: 'https://evil.example/#/runs?orchestration=orch_123' } },
    });
    expect(worker.opened).toEqual([`${origin}/`]);
  });
});
