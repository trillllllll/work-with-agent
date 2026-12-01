import { lookup } from 'node:dns/promises';
import { Agent } from 'undici';
import { assertSafeTarget } from '../infrastructure/controlled-execution.js';
import { denied, httpsEndpoint } from './catalog.js';

const maxBytes = 2 * 1024 * 1024;
export async function pluginFetch(target: string, init?: RequestInit): Promise<Response> {
  const url = httpsEndpoint(target);
  const addresses = await lookup(url.hostname, { all: true });
  await assertSafeTarget(target, async () => addresses);
  const address = addresses[0];
  // TLS verifies the registered hostname. Only the previously checked IP goes to the socket.
  const dispatcher = new Agent({
    autoSelectFamily: false,
    connect: {
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
    },
  });
  const signal = AbortSignal.any([AbortSignal.timeout(15000), ...(init?.signal ? [init.signal] : [])]);
  try {
    const response = await fetch(url, { ...init, dispatcher, redirect: 'error', signal } as RequestInit);
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      await dispatcher.destroy();
      // Remote error pages and authentication challenges must not become SDK navigation targets.
      return new Response(null, { status: response.status });
    }
    const reader = response.body.getReader();
    let bytes = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const part = await reader.read();
          if (part.done) {
            controller.close();
            await dispatcher.destroy();
            return;
          }
          bytes += part.value.byteLength;
          if (bytes > maxBytes) denied('PLUGIN_LIMIT', 413);
          controller.enqueue(part.value);
        } catch (error) {
          controller.error(error);
          await dispatcher.destroy();
        }
      },
      async cancel() {
        try {
          await reader.cancel();
        } finally {
          await dispatcher.destroy();
        }
      },
    });
    return new Response(stream, { status: response.status, headers: response.headers });
  } catch (error) {
    await dispatcher.destroy();
    throw error;
  }
}
