import { IncomingMessage, ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';

/** Drive the actual Express application and Node HTTP objects without opening a port. */
export async function expressMemoryHttp(app, method, path, body, headers = {}) {
  const chunks = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
  });
  const req = new IncomingMessage(socket);
  req.complete = true;
  req.httpVersion = '1.1';
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.url = path;
  req.method = method.toUpperCase();
  req.headers = { host: 'localhost' };
  for (const [name,value] of Object.entries(headers)) req.headers[name.toLowerCase()] = value;
  if (body !== undefined) {
    const json = JSON.stringify(body);
    req.headers['content-type'] ??= 'application/json';
    req.headers['content-length'] = String(Buffer.byteLength(json));
    req.push(json);
  }
  req.push(null);
  const res = new ServerResponse(req);
  res.assignSocket(socket);
  const done = new Promise((resolve, reject) => { res.once('finish', resolve); res.once('error', reject); });
  app(req, res);
  await done;
  const raw = Buffer.concat(chunks);
  const start = raw.indexOf('\r\n\r\n') + 4;
  let payload = raw.subarray(start);
  if (/^transfer-encoding:\s*chunked/im.test(raw.subarray(0,start).toString('ascii'))) {
    const parts = [];
    let position = 0;
    while (position < payload.length) {
      const end = payload.indexOf('\r\n',position);
      const length = Number.parseInt(payload.subarray(position,end).toString('ascii'),16);
      if (!length) break;
      if (end<0 || length<0 || length>payload.length-end-2) throw new Error('Invalid in-memory HTTP chunk');
      parts.push(payload.subarray(end+2,end+2+length));
      position=end+2+length+2;
    }
    payload=Buffer.concat(parts);
  }
  const text = payload.toString('utf8');
  const responseHeaders = res.getHeaders();
  // Node may keep one Set-Cookie string. Node HTTP clients always expose this header as a list.
  const cookie = responseHeaders['set-cookie'];
  if (typeof cookie==='string') responseHeaders['set-cookie'] = [cookie];
  const decoded = text && /json/i.test(String(responseHeaders['content-type'])) ? JSON.parse(text) : undefined;
  return { status: res.statusCode, headers: responseHeaders, text, body: decoded };
}
