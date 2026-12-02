import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';

// Dispatch a real Node request/response through the same handlers when the test
// sandbox disallows listening sockets. The wire-format test uses loopback.
export async function invokeHttp(handler, { method = 'GET', path, headers = {}, body }) {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = path;
  req.headers = { host: '127.0.0.1', ...headers };
  if (body !== undefined) {
    req.headers['content-length'] = String(Buffer.byteLength(body));
    req.push(body);
  }
  req.push(null);
  const res = new ServerResponse(req);
  const writes = [];
  return new Promise((resolve, reject) => {
    res.write = (chunk) => { writes.push(Buffer.from(chunk)); return true; };
    res.end = (chunk) => {
      if (chunk) writes.push(Buffer.from(chunk));
      resolve({ status: res.statusCode, headers: res.getHeaders(), body: Buffer.concat(writes).toString() });
      return res;
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
