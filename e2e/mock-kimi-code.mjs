// Preloaded only in the Playwright API server. Intercept membership requests before network I/O.
import { readFileSync } from 'node:fs';
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(init?.headers);
  if (!['api.kimi.com', 'api.kimi.ai'].includes(url.hostname) && !headers.get('authorization')?.startsWith('Bearer sk-kimi-')) return originalFetch(input, init);
  if (url.href !== 'https://api.kimi.ai/coding/v1/chat/completions' || init?.method !== 'POST' || init.redirect !== 'error'
    || headers.get('authorization') !== 'Bearer sk-kimi-synthetic-browser-fixture' || headers.get('user-agent') !== 'Dovun/' + version || headers.has('cookie')) {
    return new Response(null, { status: 403 });
  }
  const body = JSON.parse(init.body);
  if (!body.stream || body.model !== 'kimi-for-coding' || !body.tools.some(tool => tool.function.name === 'get_time') || init.body.includes('sk-kimi-')) return new Response(null, { status: 400 });
  const tail = body.messages.at(-1);
  const tool = { id: 'fixture_clock', index: 0, type: 'function', function: { name: 'get_time', arguments: '{}' } };
  let delta, finish_reason;
  if (tail.role === 'user') {
    delta = { reasoning_content: 'Synthetic clock reasoning', tool_calls: [tool] };
    finish_reason = 'tool_calls';
  } else {
    const call = body.messages.at(-2);
    if (tail.role !== 'tool' || tail.tool_call_id !== tool.id || !JSON.parse(tail.content).success ||
        call.role !== 'assistant' || call.reasoning_content !== 'Synthetic clock reasoning' || call.tool_calls[0]?.id !== tool.id) return new Response(null, { status: 400 });
    delta = { content: 'Synthetic subscription tool turn complete.' };
    finish_reason = 'stop';
  }
  return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
};
