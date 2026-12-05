import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelAdapter, type ModelToolDefinition } from './agent.js';
import { initialToolGroups, toolsForGroups, type ToolGroup } from './agent/tool-loading.js';

// Contract coverage for the tool surface the run loop assembles and the payload
// ModelAdapter sends. These tests do not execute tools or call a real upstream.
const profile = {
  id: 'synthetic-kimi-schema',
  source: 'kimi-code' as const,
  name: 'Synthetic schema fixture',
  baseUrl: 'https://api.kimi.com/coding/v1',
  apiKey: 'sk-kimi-synthetic-schema-fixture',
  model: 'k3.1-pro',
  contextWindow: 8192,
};

const WORK_LOADED: ToolGroup[] = ['tasks', 'library', 'memory', 'orchestration', 'external', 'workspace_write', 'library_write', 'memory_write', 'skill_write', 'media'];
const STUDY_LOADED: ToolGroup[] = ['learning', 'learning_write', 'media', 'external', 'web'];

const surfaces = [
  { name: 'work first round', identityId: 'work', groups: initialToolGroups('查看今天的安排', 'inbox', 'work') },
  { name: 'work after load_tools', identityId: 'work', groups: WORK_LOADED },
  { name: 'study first round', identityId: 'study', groups: initialToolGroups('解释闭包', 'learning', 'study') },
  { name: 'study after load_tools', identityId: 'study', groups: STUDY_LOADED },
] as const;

// These are the tools that exposed an untyped string enum in the incident.
const affectedTools = [
  'get_change_schema', 'get_task_activity', 'learning_read', 'library_read', 'load_tools', 'memory_read',
  'orchestration_read', 'prepare_external_prompt', 'propose_changes', 'query_tasks', 'query_topics',
  'search_workspace', 'show_learning_card',
].sort();

type EnumViolation = { path: string; values: unknown[] };
type ToolViolation = EnumViolation & { tool: string };

function collectEnums(node: unknown, path: string): EnumViolation[] {
  if (Array.isArray(node)) return node.flatMap((item, index) => collectEnums(item, `${path}[${index}]`));
  if (!node || typeof node !== 'object') return [];
  const record = node as Record<string, unknown>;
  // The observed Kimi Code constraint applies only to non-empty string enums:
  // they must carry an explicit string type. Do not infer anything about enums
  // whose values are numeric, boolean, mixed or empty.
  const values = record.enum;
  const stringEnum = Array.isArray(values) && values.length > 0 && values.every((value) => typeof value === 'string');
  const own: EnumViolation[] = stringEnum && record.type !== 'string' ? [{ path, values }] : [];
  return own.concat(...Object.entries(record).filter(([key]) => key !== 'enum').map(([key, value]) => collectEnums(value, `${path}.${key}`)));
}

function violations(tools: readonly ModelToolDefinition[]): ToolViolation[] {
  return tools.flatMap((tool) => collectEnums(tool.function.parameters, 'parameters').map((violation) => ({ tool: tool.function.name, ...violation })));
}

function sse(text: string) {
  return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Kimi Code assembled tool schema to Adapter contract', () => {
  it('flags only non-empty all-string enums without an explicit string type', () => {
    const schema = {
      properties: {
        untypedString: { enum: ['a', 'b'] },
        typedString: { type: 'string', enum: ['a'] },
        untypedNumber: { enum: [1, 2] },
        typedNumber: { type: 'number', enum: [1] },
        untypedBoolean: { enum: [true, false] },
        typedBoolean: { type: 'boolean', enum: [true] },
        mixed: { enum: ['a', 1, true] },
        typedMixed: { type: ['string', 'number'], enum: ['a', 1] },
        empty: { enum: [] },
      },
    };
    expect(collectEnums(schema, 'parameters')).toEqual([
      { path: 'parameters.properties.untypedString', values: ['a', 'b'] },
    ]);
  });

  it('assembles all affected tools with an explicit string type on every string enum', () => {
    const offered = new Set<string>();
    const found: ToolViolation[] = [];
    for (const surface of surfaces) {
      const tools = toolsForGroups(surface.groups, false, surface.identityId);
      tools.forEach((tool) => offered.add(tool.function.name));
      found.push(...violations(tools));
    }
    for (const name of affectedTools) expect(offered).toContain(name);
    expect(found).toEqual([]);
  });

  it('keeps the nested propose_changes write variants in the assembled loaded surfaces', () => {
    const variants = (identityId: string, groups: ToolGroup[]) => {
      const tool = toolsForGroups(groups, false, identityId).find((entry) => entry.function.name === 'propose_changes')!;
      return ((tool.function.parameters as { properties: { operations: { items: { oneOf: Array<{ properties: { family: { const: string } } }> } } } })
        .properties.operations.items.oneOf).map((variant) => variant.properties.family.const);
    };
    expect(variants('work', WORK_LOADED)).toEqual(['workspace', 'library', 'memory', 'skill']);
    expect(variants('study', STUDY_LOADED)).toEqual(['learning']);
  });

  it.each(surfaces)('sends the assembled $name surface through ModelAdapter with tool_choice auto and no untyped string enum', async (surface) => {
    const tools = toolsForGroups(surface.groups, false, surface.identityId);
    let outbound: { model?: string; stream?: boolean; tool_choice?: string; tools?: ModelToolDefinition[] } | undefined;
    // Synthetic upstream for the Adapter payload contract only: rejects exactly
    // the observed Kimi Code constraint on non-empty string enums. No external
    // request is made and no tool is executed.
    const upstream = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(profile.baseUrl + '/chat/completions');
      outbound = JSON.parse(String(init.body));
      if (violations(outbound?.tools ?? []).length) {
        return Response.json({ error: { type: 'invalid_request_error', code: 'invalid_tools', message: 'enum requires type' } }, { status: 400 });
      }
      return sse('strict upstream accepted');
    });
    vi.stubGlobal('fetch', upstream);

    const adapter = new ModelAdapter({ subscriptionProfile: async () => profile } as never);
    const turn = await adapter.subscriptionTurn(profile.id, new AbortController().signal);
    const text: string[] = [];
    for await (const delta of turn.stream([{ role: 'user', content: 'synthetic schema request' }], undefined, true, tools, surface.identityId)) {
      if (delta.text) text.push(delta.text);
    }

    expect(upstream).toHaveBeenCalledOnce();
    expect(outbound).toMatchObject({ model: profile.model, stream: true, tool_choice: 'auto' });
    expect(outbound?.tools).toEqual(tools);
    expect(violations(outbound?.tools ?? [])).toEqual([]);
    expect(text.join('')).toBe('strict upstream accepted');
  });
});
