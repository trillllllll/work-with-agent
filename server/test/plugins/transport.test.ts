import { afterEach, expect, it, vi } from 'vitest';
import { pluginFetch } from '../../src/plugins/fetch.js';
const dns = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', async (original) => ({
  ...(await original<typeof import('node:dns/promises')>()),
  lookup: dns,
}));
afterEach(() => {
  vi.unstubAllGlobals();
  dns.mockReset();
});
it('rejects mixed public and private DNS without making a request', async () => {
  dns.mockResolvedValue([
    { address: '1.1.1.1', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  await expect(pluginFetch('https://fixed.example/mcp')).rejects.toThrow();
  expect(network).not.toHaveBeenCalled();
});
it('fixes redirect policy, bounds response bytes and keeps authentication error bodies out of the SDK', async () => {
  dns.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
  const network = vi
    .fn()
    .mockResolvedValueOnce(new Response('private remote diagnostic', { status: 401 }))
    .mockResolvedValueOnce(new Response(Buffer.alloc(2 * 1024 * 1024 + 1)));
  vi.stubGlobal('fetch', network);
  const failed = await pluginFetch('https://fixed.example/mcp', { redirect: 'follow' });
  expect(failed.status).toBe(401);
  expect(await failed.text()).toBe('');
  expect(network.mock.calls[0][1].redirect).toBe('error');
  const large = await pluginFetch('https://fixed.example/mcp');
  await expect(large.arrayBuffer()).rejects.toThrow();
});
