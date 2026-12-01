// Exercise Express and its real authentication/body middleware without binding a port.
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Express } from 'express';
export async function http(
  app: Express,
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = path;
  const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
  req.headers = {
    host: '127.0.0.1',
    ...headers,
    ...(data ? { 'content-type': 'application/json', 'content-length': String(data.length) } : {}),
  };
  if (data) req.push(data);
  req.push(null);
  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  res.write = ((v: string | Buffer) => {
    chunks.push(Buffer.from(v));
    return true;
  }) as typeof res.write;
  return new Promise<{ status: number; body: any; text: string; headers: ReturnType<ServerResponse['getHeaders']> }>(
    (resolve, reject) => {
      res.end = ((v?: string | Buffer) => {
        if (v) chunks.push(Buffer.from(v));
        const text = Buffer.concat(chunks).toString();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          /* SSE or empty response */
        }
        resolve({ status: res.statusCode, body: parsed, text, headers: res.getHeaders() });
        return res;
      }) as typeof res.end;
      res.on('error', reject);
      app(req, res);
    },
  );
}
