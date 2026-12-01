import { expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, mcpCredential } from '../../src/mcp/create-server.js';
import { createOwnerBootstrapToken } from '../../src/application/security.js';
import { app } from '../../src/app.js';
import { http } from './http.js';

it('retains inbound MCP authentication, scoped tool discovery and calls without exposing outbound actions', async () => {
  expect((await http(app, '/mcp', 'POST', {})).status).toBe(401);
  const login = await http(app, '/api/v1/auth/session', 'POST', { bootstrapToken: createOwnerBootstrapToken() });
  const owner = {
    cookie: String(login.headers['set-cookie']).split(';')[0],
    'x-csrf-token': login.body.data.csrfToken,
  };
  const created = await http(
    app,
    '/api/v1/connections',
    'POST',
    { name: 'Fixture host', host: 'custom', includeInbox: false, topicIds: [], autoActions: [] },
    owner,
  );
  expect(created.status, created.text).toBe(200);
  const token = created.body.data.token;
  expect((await http(app, '/api/plugins', 'GET', undefined, { authorization: 'Bearer ' + token })).status).toBe(403);
  const server = createMcpServer(),
    client = new Client({ name: 'fixture-host', version: '1' });
  const [host, appTransport] = InMemoryTransport.createLinkedPair();
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const dest = new URL(String(url));
    expect(dest.hostname).toBe('127.0.0.1');
    const r = await http(
      app,
      dest.pathname + dest.search,
      init?.method ?? 'GET',
      undefined,
      Object.fromEntries(new Headers(init?.headers)),
    );
    return new Response(r.text, { status: r.status, headers: { 'content-type': 'application/json' } });
  });
  try {
    await mcpCredential.run(token, async () => {
      await server.connect(appTransport);
      await client.connect(host);
      const { tools } = await client.listTools();
      expect(tools.some((t) => t.name === 'list_tasks')).toBe(true);
      expect(tools.some((t) => t.name.startsWith('ext_'))).toBe(false);
      const result = await client.callTool({ name: 'list_tasks', arguments: { limit: 1 } });
      expect(result.isError).not.toBe(true);
      expect(network).toHaveBeenCalled();
    });
  } finally {
    network.mockRestore();
    await client.close();
    await server.close();
  }
});
