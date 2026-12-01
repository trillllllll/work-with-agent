import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { pluginFetch } from './fetch.js';
import { denied, httpsEndpoint, resourceTool, type Definition } from './catalog.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export async function withRemote<T>(
  def: Definition,
  token: string,
  action: (client: Client, tools: Tool[], version: string) => Promise<T>,
) {
  const client = new Client({ name: 'dovun-outbound', version: '1' }, { capabilities: {} });
  const endpoint = httpsEndpoint(def.endpoint).href;
  const deadline = AbortSignal.timeout(30000);
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: async (input, init) => {
      if (String(input) !== endpoint) denied();
      // No unsolicited notification streams, OAuth navigation, or remote redirects.
      if (init?.method === 'GET') return new Response(null, { status: 405 });
      const headers = new Headers(init?.headers);
      headers.set('authorization', 'Bearer ' + token);
      return pluginFetch(endpoint, {
        ...init,
        headers,
        redirect: 'error',
        signal: AbortSignal.any([deadline, ...(init?.signal ? [init.signal] : [])]),
      });
    },
  });
  try {
    await client.connect(transport, { timeout: 15000 });
    const tools: Tool[] = [];
    async function pages<T>(load: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>) {
      const items: T[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await load(cursor);
        items.push(...page.items);
        cursor = page.nextCursor;
        if (items.length > 512 || seen.size >= 32 || (cursor && seen.has(cursor))) denied('PLUGIN_LIMIT', 413);
        if (cursor) seen.add(cursor);
      } while (cursor);
      return items;
    }
    if (client.getServerCapabilities()?.tools) {
      const remoteTools = await pages(async (cursor) => {
        const page = await client.listTools({ cursor }, { timeout: 10000 });
        return { items: page.tools, nextCursor: page.nextCursor };
      });
      if (remoteTools.some((t) => t.name.startsWith('resource:'))) denied('PLUGIN_REMOTE', 502);
      tools.push(...remoteTools);
    }
    if (def.resources.length && client.getServerCapabilities()?.resources) {
      const resources = await pages(async (cursor) => {
        const page = await client.listResources({ cursor }, { timeout: 10000 });
        return { items: page.resources, nextCursor: page.nextCursor };
      });
      for (const r of resources) {
        if (!def.resources.some((p) => p.uri === r.uri && p.mime === r.mimeType)) continue;
        tools.push({
          name: resourceTool(r.uri),
          title: r.name,
          description: r.description,
          inputSchema: { type: 'object', additionalProperties: false },
          _meta: { uri: r.uri, mime: r.mimeType },
        });
      }
    }
    if (new Set(tools.map((t) => t.name)).size !== tools.length) denied('PLUGIN_REMOTE', 502);
    if (JSON.stringify(tools).includes(token)) denied('PLUGIN_REMOTE', 502);
    return await action(client, tools, transport.protocolVersion ?? '');
  } finally {
    if (transport.sessionId) await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }
}
