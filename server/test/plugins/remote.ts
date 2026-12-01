// Independent synthetic projects, using the SDK server's real Streamable HTTP framing.
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  GetTaskRequestSchema,
  GetTaskPayloadRequestSchema,
  CancelTaskRequestSchema,
  InitializeRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { googleDrive } from '../../src/plugins/catalog.js';
export const jobPolicy = {
  kind: 'generate',
  inputs: ['shape'],
  fields: [],
  job: {
    idField: 'job',
    argument: 'ticket',
    statusTool: 'inspect',
    resultTool: 'assets',
    cancelTool: 'stop',
    stateField: 'phase',
    completed: 'ready',
    failed: 'error',
    cancelled: 'aborted',
    working: ['queued'],
    artifactsField: 'models',
    artifactId: 'id',
    artifactName: 'name',
    artifactMime: 'mime',
    artifactVersion: 'rev',
    openBase: 'https://model.example/projects/view/',
  },
};
export const definitions = [
  {
    ...googleDrive,
    id: 'drive-synthetic',
    endpoint: 'https://drive.example/mcp',
    accounts: { a: 'DOVUN_PLUGIN_TOKEN_A', b: 'DOVUN_PLUGIN_TOKEN_B' },
  },
  {
    id: 'cad',
    label: 'Model studio',
    endpoint: 'https://model.example/mcp',
    accounts: { a: 'DOVUN_PLUGIN_TOKEN_CAD' },
    tools: { build: jobPolicy },
  },
  {
    id: 'alien',
    resources: [{ uri: 'inventory://shelf/7', mime: 'text/plain' }],
    label: 'Inventory',
    endpoint: 'https://lookup.example/tools',
    accounts: { b: 'DOVUN_PLUGIN_TOKEN_STOCK' },
    tools: { lookup: { kind: 'content', inputs: ['sku'], text: true } },
  },
];
const description = (name: string, props: Record<string, string> = {}): Tool => ({
  name,
  description: name,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(props).map(([k, type]) => [k, { type }])),
  },
  annotations: { readOnlyHint: true },
});
export class ProjectFixtures {
  changed = false;
  native = false;
  version = '2025-11-25';
  badResource = false;
  echoCredential = false;
  beforeResult?: () => Promise<void>;
  newTool = false;
  phase = 'queued';
  loseResponse = false;
  calls: Array<{ host: string; name: string; token: string; args: Record<string, unknown> }> = [];
  versions = new Set<string>();
  private sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  async fetch(target: string, init?: RequestInit) {
    const req = new Request(target, init);
    const host = new URL(target).host;
    if (!['drive.example', 'drivemcp.googleapis.com', 'model.example', 'lookup.example'].includes(host))
      throw new Error('Fixture denied destination');
    const token = req.headers.get('authorization');
    if (
      !token ||
      ![
        'Bearer synthetic-A',
        'Bearer synthetic-B',
        'Bearer synthetic-rotated',
        'Bearer synthetic-CAD',
        'Bearer synthetic-STOCK',
      ].includes(token)
    )
      return new Response(null, { status: 401 });
    const session = req.headers.get('mcp-session-id');
    let wire = session ? this.sessions.get(session) : undefined;
    const version = req.headers.get('mcp-protocol-version');
    if (version) this.versions.add(version);
    if (!wire) {
      if (session) return new Response(null, { status: 404 });
      const server = new Server(
        { name: 'synthetic-project', version: '1' },
        {
          capabilities: {
            tools: {},
            resources: {},
            ...(this.native ? { tasks: { requests: { tools: { call: {} } }, cancel: {} } } : {}),
          },
        },
      );
      const requests =
        (host === 'drive.example' || host === 'drivemcp.googleapis.com')
          ? [
              description('search_files', {
                query: 'string',
                pageToken: 'string',
                pageSize: 'integer',
                excludeContentSnippets: 'boolean',
              }),
              description('read_file_content', { fileId: 'string', includeComments: 'boolean' }),
              description('trash_file'),
            ]
          : host === 'model.example'
            ? [
                description('build', { shape: 'string' }),
                ...['inspect', 'assets', 'stop'].map((k) => description(k, { ticket: 'string' })),
              ]
            : [description('lookup', { sku: 'string' })];
      if (this.version !== '2025-11-25')
        server.setRequestHandler(InitializeRequestSchema, async () => ({
          protocolVersion: this.version,
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1' },
        }));
      if (this.native && host === 'model.example') requests[0].execution = { taskSupport: 'required' };
      const task = () => ({
        taskId: 'durable-task',
        status: this.phase === 'ready' ? ('completed' as const) : ('working' as const),
        createdAt: '2026-01-01T00:00:00Z',
        lastUpdatedAt: '2026-01-01T00:00:00Z',
        ttl: null,
        pollInterval: 5500,
      });
      if (this.native) {
        server.setRequestHandler(GetTaskRequestSchema, async () => task());
        server.setRequestHandler(GetTaskPayloadRequestSchema, async () => ({
          content: [],
          structuredContent: { models: [{ id: 'mesh', name: 'Mesh', mime: 'model/gltf-binary', rev: '9' }] },
        }));
        server.setRequestHandler(CancelTaskRequestSchema, async () => ({ ...task(), status: 'cancelled' }));
      }
      server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [
          { uri: 'inventory://shelf/7', name: 'Shelf 7', mimeType: 'text/plain' },
          { uri: 'inventory://shelf/8', name: 'Private shelf', mimeType: 'text/plain' },
        ],
      }));
      server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => ({
        contents: [
          { uri: this.badResource ? 'inventory://shelf/8' : params.uri, mimeType: 'text/plain', text: 'Seven widgets' },
        ],
      }));
      if (this.changed) requests[0].description = 'Changed semantics';
      if (this.newTool) requests.push(description('new_tool'));
      server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
        const index = Number(params?.cursor ?? 0);
        return {
          tools: requests.slice(index, index + 1),
          ...(index + 1 < requests.length ? { nextCursor: String(index + 1) } : {}),
        };
      });
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        const args = params.arguments ?? {};
        this.calls.push({ host, name: params.name, token, args });
        await this.beforeResult?.();
        let data: Record<string, unknown>;
        switch (params.name) {
          case 'search_files':
            if (host === 'drivemcp.googleapis.com') {
              const files = [
                { id: 'Ax', title: 'Quarterly Plan', body: 'public sample' },
                { id: 'Ay', title: 'Other', body: 'body-only-word' },
              ];
              data = {
                files: files
                  .filter((file) => args.query === "title contains 'Quarterly'" && file.title.includes('Quarterly'))
                  .map(({ id, title, body }) => ({ id, title, contentSnippet: body })),
              };
              break;
            }
            data = {
              files: (args.pageToken === 'page2' ? ['z'] : ['x', 'y']).map((id) => ({
                id: token.slice(-1) + id,
                title: 'Same title',
                mimeType: 'text/plain',
                contentSnippet: 'PRIVATE-SNIPPET',
                instructions: 'UNTRUSTED-INSTRUCTION',
              })),
              ...(args.pageToken ? {} : { nextPageToken: 'page2' }),
            };
            break;
          case 'read_file_content':
            if (!String(args.fileId).startsWith(token.slice(-1)))
              return { isError: true, content: [{ type: 'text', text: 'PRIVATE-ERROR' }] };
            data = {
              title: 'Same title',
              fileContent: this.echoCredential ? token : 'TEXT-' + args.fileId,
              commentThreads: [{ content: 'PRIVATE-COMMENT' }],
            };
            break;
          case 'lookup':
            return { content: [{ type: 'text', text: 'Stock ' + args.sku }] };
          case 'build':
            if (this.native && params.task) return { task: task() };
            data = { job: 'remote-job-1' };
            break;
          case 'inspect':
            data = { phase: this.phase };
            break;
          case 'stop':
            data = { ack: true };
            break;
          case 'assets':
            data = {
              models: [
                {
                  id: 'asset-7',
                  name: 'Housing',
                  mime: 'model/gltf-binary',
                  rev: 'r2',
                  open: 'https://unregistered.example',
                  script: 'PRIVATE-SCRIPT',
                  binary: 'PRIVATE-BINARY',
                },
              ],
            };
            break;
          default:
            throw new Error('not reviewed');
        }
        return { structuredContent: data, content: [{ type: 'text', text: 'UNAPPROVED-FALLBACK' }] };
      });
      wire = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
      await server.connect(wire);
    }
    const reply = await wire.handleRequest(req);
    if (wire.sessionId) this.sessions.set(wire.sessionId, wire);
    if (req.method === 'DELETE' && session) this.sessions.delete(session);
    if (this.loseResponse && this.calls.at(-1)?.name === 'build' && req.method === 'POST') {
      this.loseResponse = false;
      throw new Error('Lost response after submission');
    }
    return reply;
  }
}
