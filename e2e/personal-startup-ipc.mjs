import { Server } from 'node:http';
import { invokeHttp } from './personal-runtime-transport.mjs';

if (!process.send || process.env.DOVUN_BIND_HOST !== '127.0.0.1'
  || !process.env.DOVUN_DATA_DIR || !process.env.DATABASE_URL?.startsWith(`file:${process.env.DOVUN_DATA_DIR}/`)) {
  throw new Error('Startup IPC requires an isolated test process');
}

// Substitute only the transport. index.ts still owns migration, application
// middleware, coordinator selection and worker startup.
Server.prototype.listen = function (port, host, onListening) {
  if (host !== '127.0.0.1' || port !== Number(process.env.PORT)) throw new Error('Unexpected fixture listener');
  const pending = new Map();
  let fetchId = 0;
  globalThis.fetch = async (input, options) => {
    const target = new URL(String(input));
    if (target.origin !== process.env.PERSONAL_FIXTURE_HUB) throw new Error('Unexpected fixture fetch target');
    const id = ++fetchId;
    const result = new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); });
    process.send({ fetchId: id, request: {
      method: options?.method ?? 'GET', path: target.pathname + target.search,
      headers: Object.fromEntries(new Headers(options?.headers)), body: options?.body,
    } });
    const { status, headers, body } = await result;
    return new Response(body, { status, headers });
  };
  process.on('message', async message => {
    if (message.fetchResult !== undefined) {
      const request = pending.get(message.fetchResult);
      pending.delete(message.fetchResult);
      if (message.error) request?.reject(new Error(message.error));
      else request?.resolve(message.data);
      return;
    }
    try {
      const data = await invokeHttp(this.listeners('request')[0], message.request);
      process.send?.({ id: message.id, data });
    } catch (error) {
      process.send?.({ id: message.id, error: String(error) });
    }
  });
  setImmediate(() => {
    onListening();
    process.send?.({ listening: true });
  });
  return this;
};
