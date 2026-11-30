// Review API (contract v1) + same-origin static web. Loopback only.
import { createServer } from 'node:http';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { getCase, listCases, submitReview } from './cases.js';
import { CORE_DIR } from './db.js';
import { listRuns } from './evaluate.js';
import { BenchError, isId } from './util.js';

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const ALLOWED_HOST_HEADERS = new Set(['127.0.0.1', 'localhost', '[::1]']);
export const DEFAULT_WEB_ROOT = resolve(CORE_DIR, '..', 'web');
const MAX_BODY = 64 * 1024;

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(body);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj));
}

function sendError(res, err) {
  if (err instanceof BenchError) {
    const body = { error: { code: err.code, message: err.message } };
    if (err.extra?.current) body.current = err.extra.current;
    return sendJson(res, err.status, body);
  }
  // Never echo internals or request content.
  process.stderr.write(`[memory-bench] internal error: ${err?.code ?? err?.name ?? 'unknown'}\n`);
  return sendJson(res, 500, { error: { code: 'INTERNAL', message: '内部错误' } });
}

function hostOk(req) {
  const h = req.headers.host;
  if (!h) return false;
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
  return ALLOWED_HOST_HEADERS.has(name.toLowerCase());
}

function readJson(req) {
  return new Promise((resolveBody, reject) => {
    const type = String(req.headers['content-type'] ?? '');
    if (!/^application\/json(\s*;|$)/i.test(type)) {
      req.resume();
      return reject(new BenchError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type 必须为 application/json', 415));
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new BenchError('PAYLOAD_TOO_LARGE', '请求体过大', 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new BenchError('BAD_REQUEST', '请求体不是合法 JSON', 400));
      }
    });
    req.on('error', reject);
  });
}

function parseLimit(v) {
  if (v === null) return 50;
  if (!/^\d{1,4}$/.test(v)) throw new BenchError('BAD_REQUEST', 'limit 必须为整数', 400);
  return Number(v);
}

function serveStatic(req, res, pathname, webRoot) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '不支持的方法' } });
  let root;
  try {
    root = realpathSync(webRoot);
  } catch {
    return send(res, 404, 'web UI not present', 'text/plain; charset=utf-8');
  }
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return send(res, 400, 'bad path', 'text/plain; charset=utf-8');
  }
  if (rel.includes('\0') || rel.split('/').some((seg) => seg.startsWith('.'))) return send(res, 404, 'not found', 'text/plain; charset=utf-8');
  let file = resolve(root, `.${rel}`);
  try {
    if (statSync(file).isDirectory()) file = join(file, 'index.html');
    file = realpathSync(file);
  } catch {
    return send(res, 404, 'not found', 'text/plain; charset=utf-8');
  }
  if (!file.startsWith(root + sep)) return send(res, 404, 'not found', 'text/plain; charset=utf-8');
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
  const body = readFileSync(file);
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(req.method === 'HEAD' ? undefined : body);
}

export function createApp({ db, webRoot = DEFAULT_WEB_ROOT }) {
  return createServer(async (req, res) => {
    try {
      if (!hostOk(req)) throw new BenchError('FORBIDDEN_HOST', '只接受 loopback Host', 403);
      const url = new URL(req.url, 'http://localhost');
      const { pathname } = url;
      if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname, webRoot);

      if (pathname === '/api/v1/cases') {
        if (req.method !== 'GET') throw new BenchError('METHOD_NOT_ALLOWED', '不支持的方法', 405);
        const q = url.searchParams;
        return sendJson(res, 200, listCases(db, {
          filter: q.get('filter') ?? 'disagreement',
          limit: parseLimit(q.get('limit')),
          cursor: q.get('cursor') ?? undefined,
        }));
      }
      const m = /^\/api\/v1\/cases\/([^/]+)(\/review)?$/.exec(pathname);
      if (m) {
        let id;
        try {
          id = decodeURIComponent(m[1]);
        } catch {
          id = '';
        }
        if (!isId(id)) throw new BenchError('NOT_FOUND', '题目不存在', 404);
        if (!m[2]) {
          if (req.method !== 'GET') throw new BenchError('METHOD_NOT_ALLOWED', '不支持的方法', 405);
          return sendJson(res, 200, { case: getCase(db, id) });
        }
        if (req.method !== 'PUT') throw new BenchError('METHOD_NOT_ALLOWED', '不支持的方法', 405);
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}`) throw new BenchError('FORBIDDEN_ORIGIN', '跨源写入被拒绝', 403);
        const body = await readJson(req);
        const { case: c } = submitReview(db, id, body);
        return sendJson(res, 200, { case: c });
      }
      if (pathname === '/api/v1/runs') {
        if (req.method !== 'GET') throw new BenchError('METHOD_NOT_ALLOWED', '不支持的方法', 405);
        return sendJson(res, 200, listRuns(db));
      }
      throw new BenchError('NOT_FOUND', '接口不存在', 404);
    } catch (err) {
      sendError(res, err);
    }
  });
}

export async function startServer({ db, host = '127.0.0.1', port = 4317, webRoot }) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new BenchError('NON_LOOPBACK', '首版只允许 loopback 监听；远程访问需另经审计的认证网关', 400);
  }
  const server = createApp({ db, webRoot });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, ok);
  });
  return server;
}
