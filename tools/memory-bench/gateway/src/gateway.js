// Private HTTPS gateway in front of the loopback-only core review server.
//
// Phone ──TLS──> gateway (private IP, verified Host/SNI, session cookie, same-origin writes)
//                  └─plain HTTP on 127.0.0.1─> core (unchanged; still the only writer, same revision/409 logic)
//
// The gateway never trusts client-supplied forwarding headers and forwards only an allowlist of
// request headers, so its own cookie and any X-Forwarded-*/Forwarded values never reach core.
import { readFileSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { createAuth } from './auth.js';
import { isPrivateAddress } from './netpolicy.js';

export const COOKIE = '__Host-mbgw_session';
const MAX_BODY = 64 * 1024;
const MAX_LOGIN_BODY = 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_PER_WINDOW = 20;
const FORWARD_REQUEST_HEADERS = ['accept', 'content-type'];
const DROP_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'set-cookie',
]);
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const PAGE_CSP = "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export class GatewayConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class GwError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function intIn(v, lo, hi, dflt, name) {
  if (v === undefined) return dflt;
  if (!Number.isInteger(v) || v < lo || v > hi) throw new GatewayConfigError('BAD_CONFIG', `${name} 必须是 ${lo}..${hi} 的整数`);
  return v;
}

export function validateConfig(raw) {
  const c = raw ?? {};
  if (c.enabled !== true) throw new GatewayConfigError('DISABLED', '网关默认关闭：配置中 enabled 必须显式为 true');
  if (typeof c.listenHost !== 'string' || !isIP(c.listenHost) || !isPrivateAddress(c.listenHost)) {
    throw new GatewayConfigError('BIND_NOT_PRIVATE', 'listenHost 必须是具体的 loopback/私网 IP（不接受 0.0.0.0、::、主机名或公网地址）');
  }
  const publicHost = String(c.publicHost ?? '').toLowerCase();
  const ipv4Host = isIP(publicHost) === 4;
  if (!(HOSTNAME_RE.test(publicHost) && !/^\d+(\.\d+)*$/.test(publicHost)) && !(ipv4Host && isPrivateAddress(publicHost))) {
    throw new GatewayConfigError('BAD_PUBLIC_HOST', 'publicHost 必须是主机名或私网 IPv4');
  }
  if (!c.tls && (typeof c.tlsCertFile !== 'string' || typeof c.tlsKeyFile !== 'string')) {
    throw new GatewayConfigError('BAD_CONFIG', '需要 tlsCertFile 与 tlsKeyFile');
  }
  return {
    listenHost: c.listenHost,
    listenPort: intIn(c.listenPort, 0, 65535, 4443, 'listenPort'),
    publicHost,
    publicHostIsIp: ipv4Host,
    tlsCertFile: c.tlsCertFile,
    tlsKeyFile: c.tlsKeyFile,
    tls: c.tls,
    upstreamPort: intIn(c.upstreamPort, 1, 65535, 4317, 'upstreamPort'),
    sessionTtlMs: intIn(c.sessionTtlMinutes, 1, 1440, 480, 'sessionTtlMinutes') * 60_000,
    pairingTtlMs: intIn(c.pairingTtlMinutes, 1, 15, 5, 'pairingTtlMinutes') * 60_000,
  };
}

function loadTls(cfg) {
  if (cfg.tls) return cfg.tls;
  let st;
  try {
    st = statSync(cfg.tlsKeyFile);
  } catch {
    throw new GatewayConfigError('TLS_MISSING', '找不到 TLS 私钥文件');
  }
  if ((st.mode & 0o077) !== 0) throw new GatewayConfigError('KEY_PERMISSIONS', 'TLS 私钥对组或其他用户可读；请 chmod 600');
  try {
    return { cert: readFileSync(cfg.tlsCertFile), key: readFileSync(cfg.tlsKeyFile) };
  } catch {
    throw new GatewayConfigError('TLS_MISSING', '无法读取 TLS 证书或私钥');
  }
}

function sendJson(res, status, code, message, extraHeaders = {}) {
  res.writeHead(status, { ...BASE_HEADERS, ...extraHeaders, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { code, message } }));
}

function loginPage(message) {
  // Only constant strings are interpolated; no request data is echoed.
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>记忆评测 · 配对</title></head>
<body>
<h1>记忆评测台 · 私有入口</h1>
<p>请输入 Mac 终端上显示的一次性配对码。配对码几分钟内有效，只能使用一次。</p>
${message ? `<p role="alert"><strong>${message}</strong></p>` : ''}
<form method="post" action="/__gw/login">
<label>配对码 <input name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="32" required></label>
<button type="submit">登录</button>
</form>
<form method="post" action="/__gw/logout"><button type="submit">退出本设备会话</button></form>
</body></html>`;
}

function sendPage(res, status, message, extraHeaders = {}) {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Security-Policy': PAGE_CSP, ...extraHeaders, 'Content-Type': 'text/html; charset=utf-8' });
  res.end(loginPage(message));
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(303, { ...BASE_HEADERS, ...extraHeaders, Location: location });
  res.end();
}

function readCookie(req) {
  const raw = req.headers.cookie;
  if (typeof raw !== 'string') return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return undefined;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      return reject(new GwError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.removeAllListeners('data');
        req.resume();
        reject(new GwError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => reject(new GwError(400, 'BAD_REQUEST', '请求读取失败')));
  });
}

const defaultLog = (msg) => process.stderr.write(`[memory-bench-gateway] ${msg}\n`);

/**
 * Start the gateway. Throws GatewayConfigError before opening any socket if the config is unsafe.
 * Returns { port, origin, issuePairingCode(), revokeAll(), close() }.
 */
export async function startGateway(rawConfig, { now = Date.now, log = defaultLog } = {}) {
  const cfg = validateConfig(rawConfig);
  const tls = loadTls(cfg);
  const auth = createAuth({ now, pairingTtlMs: cfg.pairingTtlMs, sessionTtlMs: cfg.sessionTtlMs });
  const cookieAttrs = `Path=/; Secure; HttpOnly; SameSite=Strict`;
  let origin = '';
  let allowedHosts = new Set();
  let loginWindow = { start: 0, count: 0 };

  function checkTransport(req) {
    if (!isPrivateAddress(req.socket.remoteAddress)) throw new GwError(403, 'FORBIDDEN_PEER', '只接受私网来源');
    const sni = req.socket.servername;
    if (sni ? sni.toLowerCase() !== cfg.publicHost : !cfg.publicHostIsIp) {
      throw new GwError(421, 'MISDIRECTED_REQUEST', 'TLS 服务器名不匹配');
    }
    const host = String(req.headers.host ?? '').toLowerCase();
    if (!allowedHosts.has(host)) throw new GwError(403, 'FORBIDDEN_HOST', 'Host 不在允许列表');
    if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) {
      throw new GwError(400, 'BAD_REQUEST', '请求目标无效');
    }
  }

  function checkSameOrigin(req, pathname) {
    const unsafe = req.method !== 'GET' && req.method !== 'HEAD';
    if (unsafe && req.headers.origin !== origin) throw new GwError(403, 'FORBIDDEN_ORIGIN', '跨源或缺少 Origin 的写入被拒绝');
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && (unsafe || pathname.startsWith('/api/'))) {
      throw new GwError(403, 'FORBIDDEN_ORIGIN', '跨站请求被拒绝');
    }
  }

  async function login(req, res) {
    const t = now();
    if (t - loginWindow.start >= LOGIN_WINDOW_MS) loginWindow = { start: t, count: 0 };
    if (++loginWindow.count > LOGIN_MAX_PER_WINDOW) throw new GwError(429, 'TOO_MANY_ATTEMPTS', '尝试过于频繁');
    if (!/^application\/x-www-form-urlencoded(\s*;|$)/i.test(String(req.headers['content-type'] ?? ''))) {
      req.resume();
      throw new GwError(415, 'UNSUPPORTED_MEDIA_TYPE', '需要表单提交');
    }
    const body = await readBody(req, MAX_LOGIN_BODY);
    const token = auth.redeem(new URLSearchParams(body.toString('utf8')).get('code'));
    if (!token) {
      log('login failed');
      return sendPage(res, 401, '配对码无效、已用过或已过期。请在 Mac 终端生成新码。');
    }
    log('login ok');
    return redirect(res, '/', { 'Set-Cookie': `${COOKIE}=${token}; ${cookieAttrs}; Max-Age=${Math.floor(auth.sessionTtlMs / 1000)}` });
  }

  async function proxy(req, res) {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const body = hasBody ? await readBody(req, MAX_BODY) : Buffer.alloc(0);
    if (!hasBody) req.resume();
    const headers = { host: `127.0.0.1:${cfg.upstreamPort}` };
    for (const h of FORWARD_REQUEST_HEADERS) if (req.headers[h] !== undefined) headers[h] = req.headers[h];
    if (hasBody) headers['content-length'] = String(body.length);
    await new Promise((done) => {
      const up = httpRequest(
        { host: '127.0.0.1', port: cfg.upstreamPort, method: req.method, path: req.url, headers, agent: false, timeout: UPSTREAM_TIMEOUT_MS },
        (ur) => {
          const out = {};
          for (const [k, v] of Object.entries(ur.headers)) if (!DROP_RESPONSE_HEADERS.has(k)) out[k] = v;
          res.writeHead(ur.statusCode ?? 502, out);
          ur.pipe(res);
          ur.on('end', done);
          ur.on('error', () => {
            res.destroy();
            done();
          });
        },
      );
      up.on('timeout', () => up.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
      up.on('error', (e) => {
        if (!res.headersSent) {
          log('upstream unavailable');
          if (e.code === 'ETIMEDOUT') sendJson(res, 504, 'UPSTREAM_TIMEOUT', 'Mac 上的审核服务超时');
          else sendJson(res, 502, 'UPSTREAM_UNAVAILABLE', 'Mac 上的审核服务未运行');
        } else res.destroy();
        done();
      });
      up.end(hasBody ? body : undefined);
    });
  }

  async function handle(req, res) {
    checkTransport(req);
    const { pathname } = new URL(req.url, origin);
    checkSameOrigin(req, pathname);

    if (pathname === '/__gw/login') {
      if (req.method === 'GET' || req.method === 'HEAD') return sendPage(res, 200, '');
      if (req.method === 'POST') return login(req, res);
      throw new GwError(405, 'METHOD_NOT_ALLOWED', '不支持的方法');
    }
    if (pathname === '/__gw/logout') {
      if (req.method !== 'POST') throw new GwError(405, 'METHOD_NOT_ALLOWED', '不支持的方法');
      req.resume();
      auth.revoke(readCookie(req));
      return redirect(res, '/__gw/login', { 'Set-Cookie': `${COOKIE}=; ${cookieAttrs}; Max-Age=0` });
    }
    if (pathname.startsWith('/__gw/')) throw new GwError(404, 'NOT_FOUND', '不存在');

    if (!auth.verify(readCookie(req))) {
      req.resume();
      if (!pathname.startsWith('/api/') && (req.method === 'GET' || req.method === 'HEAD')) return redirect(res, '/__gw/login');
      throw new GwError(401, 'UNAUTHENTICATED', '需要先在本设备完成配对登录');
    }
    return proxy(req, res);
  }

  const server = createHttpsServer(
    { cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2', requestTimeout: 30_000, headersTimeout: 10_000, maxHeaderSize: 16 * 1024 },
    (req, res) => {
      handle(req, res).catch((err) => {
        req.resume();
        if (res.headersSent) return res.destroy();
        if (err instanceof GwError) {
          if (err.status === 403 || err.status === 421) log(`denied ${err.code}`);
          return sendJson(res, err.status, err.code, err.message);
        }
        log(`internal error ${err?.code ?? err?.name ?? 'unknown'}`);
        return sendJson(res, 500, 'INTERNAL', '内部错误');
      });
    },
  );
  // Drop non-private peers before the TLS handshake.
  server.on('connection', (sock) => {
    if (!isPrivateAddress(sock.remoteAddress)) sock.destroy();
  });
  server.on('tlsClientError', () => {});

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(cfg.listenPort, cfg.listenHost, () => {
      const { port } = server.address();
      const hostPort = port === 443 ? cfg.publicHost : `${cfg.publicHost}:${port}`;
      origin = `https://${hostPort}`;
      allowedHosts = new Set(port === 443 ? [cfg.publicHost, `${cfg.publicHost}:443`] : [hostPort]);
      server.off('error', fail);
      ok();
    });
  });
  log('listening');

  return {
    port: server.address().port,
    origin,
    issuePairingCode() {
      log('pairing code issued');
      return auth.issuePairingCode();
    },
    revokeAll: () => auth.revokeAll(),
    close() {
      auth.revokeAll();
      return new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      });
    },
  };
}
