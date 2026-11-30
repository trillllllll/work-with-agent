// Gateway tests: synthetic data only, temp dir outside the repo, everything on 127.0.0.1 ephemeral ports.
// A throwaway private CA + server cert for "bench.test" is generated with the system openssl per run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { reviewHistory } from '../../core/src/cases.js';
import { CORE_DIR, openDb } from '../../core/src/db.js';
import { runLabeling } from '../../core/src/labeling/runner.js';
import { startServer } from '../../core/src/server.js';
import { importSnapshot } from '../../core/src/snapshot.js';
import { createAuth } from '../src/auth.js';
import { COOKIE, startGateway } from '../src/gateway.js';
import { isPrivateAddress } from '../src/netpolicy.js';

const HOST = 'bench.test';
const fixture = (name) => readFileSync(join(CORE_DIR, 'fixtures', name), 'utf8');

let dir, db, core, gw, caPem, certFile, keyFile;
let clock = Date.now();
const logs = [];
const secrets = []; // every pairing code and session token seen, to check they never reach logs

function makeCerts(tlsDir) {
  const ssl = (...args) => execFileSync('openssl', args, { cwd: tlsDir, stdio: ['ignore', 'ignore', 'pipe'] });
  writeFileSync(join(tlsDir, 'ext.cnf'), [
    '[req]',
    'distinguished_name=dn',
    '[dn]',
    '[v3]',
    `subjectAltName=DNS:${HOST},IP:127.0.0.1`,
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    '[ca]',
    'basicConstraints=critical,CA:TRUE',
    'keyUsage=critical,keyCertSign,cRLSign',
    '',
  ].join('\n'));
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1',
    '-subj', '/CN=memory-bench test CA', '-config', 'ext.cnf', '-extensions', 'ca');
  ssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', `/CN=${HOST}`, '-config', 'ext.cnf');
  ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '01', '-days', '1',
    '-extfile', 'ext.cnf', '-extensions', 'v3', '-out', 'server.pem');
  chmodSync(join(tlsDir, 'server.key'), 0o600);
  return { ca: readFileSync(join(tlsDir, 'ca.pem')), cert: join(tlsDir, 'server.pem'), key: join(tlsDir, 'server.key') };
}

function hreq(port, method, path, { body, form, headers = {}, host = `${HOST}:${port}`, servername = HOST, checkServerIdentity } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: host, ...headers };
    let data;
    if (form !== undefined) {
      data = new URLSearchParams(form).toString();
      h['Content-Type'] ??= 'application/x-www-form-urlencoded';
    } else if (body !== undefined) {
      data = typeof body === 'string' ? body : JSON.stringify(body);
      h['Content-Type'] ??= 'application/json';
    }
    if (data !== undefined) h['Content-Length'] = Buffer.byteLength(data);
    const req = httpsRequest(
      { host: '127.0.0.1', port, method, path, headers: h, ca: caPem, servername, agent: false, ...(checkServerIdentity ? { checkServerIdentity } : {}) },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* html / empty */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

/** One browser/phone: its own cookie jar. */
class Client {
  constructor(g) {
    this.g = g;
    this.cookie = undefined;
  }
  async login(code) {
    const r = await hreq(this.g.port, 'POST', '/__gw/login', { form: { code }, headers: { Origin: this.g.origin } });
    const sc = (r.headers['set-cookie'] ?? [])[0];
    if (r.status === 303 && sc) {
      this.cookie = sc.split(';')[0];
      secrets.push(this.cookie.slice(COOKIE.length + 1));
    }
    return r;
  }
  req(method, path, opts = {}) {
    const headers = { ...(this.cookie ? { Cookie: this.cookie } : {}), ...(opts.headers ?? {}) };
    return hreq(this.g.port, method, path, { ...opts, headers });
  }
  write(method, path, body, headers = {}) {
    return this.req(method, path, { body, headers: { Origin: this.g.origin, ...headers } });
  }
}

const code = (g = gw) => {
  const c = g.issuePairingCode();
  secrets.push(c, c.replace('-', ''));
  return c;
};

const gwConfig = (extra = {}) => ({
  enabled: true,
  listenHost: '127.0.0.1',
  listenPort: 0,
  publicHost: HOST,
  tlsCertFile: certFile,
  tlsKeyFile: keyFile,
  upstreamPort: core.address().port,
  ...extra,
});

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'memory-bench-gateway-'));
  const tlsDir = mkdtempSync(join(dir, 'tls-'));
  ({ ca: caPem, cert: certFile, key: keyFile } = makeCerts(tlsDir));

  db = openDb(join(dir, 'bench.sqlite'));
  assert.equal(importSnapshot(db, fixture('synthetic-snapshot.ndjson')).status, 'imported');
  const providerConfig = { ...JSON.parse(fixture('synthetic-provider.json')), hang: [] };
  const s = await runLabeling(db, { providerConfig, concurrency: 3, timeoutMs: 5000, maxAttempts: 2 });
  assert.equal(s.failed, 0);
  core = await startServer({ db, host: '127.0.0.1', port: 0 });
  gw = await startGateway(gwConfig(), { now: () => clock, log: (m) => logs.push(m) });
});

after(async () => {
  await gw?.close();
  if (core) await new Promise((r) => core.close(r));
  db?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('address policy: loopback/private/CGNAT/ULA only', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:192.168.1.2', '10.1.2.3', '172.20.0.1', '100.101.102.103', 'fd12:3456::1']) assert.ok(isPrivateAddress(a), a);
  for (const a of ['0.0.0.0', '::', '8.8.8.8', '172.32.0.1', '169.254.1.1', '2001:4860::1', 'localhost', '', undefined]) assert.ok(!isPrivateAddress(a), String(a));
});

test('unsafe configs are refused before any socket opens', async () => {
  await assert.rejects(startGateway({ ...gwConfig(), enabled: undefined }), { code: 'DISABLED' });
  await assert.rejects(startGateway({ ...gwConfig(), enabled: 'true' }), { code: 'DISABLED' });
  for (const listenHost of ['0.0.0.0', '::', '8.8.8.8', 'localhost', 'bench.test']) {
    await assert.rejects(startGateway(gwConfig({ listenHost })), { code: 'BIND_NOT_PRIVATE' }, listenHost);
  }
  for (const publicHost of ['evil host', '', '8.8.8.8', 'a..b', '[::1]']) {
    await assert.rejects(startGateway(gwConfig({ publicHost })), { code: 'BAD_PUBLIC_HOST' }, publicHost);
  }
  const loose = join(dir, 'loose.key');
  copyFileSync(keyFile, loose);
  chmodSync(loose, 0o644);
  await assert.rejects(startGateway(gwConfig({ tlsKeyFile: loose })), { code: 'KEY_PERMISSIONS' });
});

test('credentials: single use, expiry, attempt limit', () => {
  let t = 0;
  const a = createAuth({ now: () => t, pairingTtlMs: 1000, sessionTtlMs: 5000, maxCodeAttempts: 3 });
  assert.equal(a.redeem('anything'), null, 'no active code');
  const c1 = a.issuePairingCode();
  assert.match(c1, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  const tok = a.redeem(c1.toLowerCase().replace('-', ' '));
  assert.ok(a.verify(tok));
  assert.equal(a.redeem(c1), null, 'code is single use');
  const c2 = a.issuePairingCode();
  t += 1000;
  assert.equal(a.redeem(c2), null, 'expired code');
  const c3 = a.issuePairingCode();
  for (let i = 0; i < 3; i++) assert.equal(a.redeem('00000-00000'), null);
  assert.equal(a.redeem(c3), null, 'code burned after max attempts');
  t += 5000;
  assert.equal(a.verify(tok), false, 'session expired');
  assert.equal(a.verify('x'.repeat(43)), false);
});

test('unauthenticated and forged requests get nothing', async () => {
  const anon = new Client(gw);
  const list = await anon.req('GET', '/api/v1/cases');
  assert.equal(list.status, 401);
  assert.equal(list.json.error.code, 'UNAUTHENTICATED');
  assert.equal(list.headers['cache-control'], 'no-store');
  assert.ok(!list.text.includes('c01') && !list.text.includes('团子'));
  assert.equal((await anon.req('GET', '/api/v1/cases/c01')).status, 401);
  assert.equal((await anon.req('GET', '/api/v1/runs')).status, 401);

  const root = await anon.req('GET', '/');
  assert.equal(root.status, 303);
  assert.equal(root.headers.location, '/__gw/login');
  const page = await anon.req('GET', '/__gw/login');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.match(page.text, /action="\/__gw\/login"/);

  const review = { expectedRevision: 2, requestId: 'req-gw-anon-01', decision: 'unanswerable', goldEvidenceGroups: [], note: '' };
  assert.equal((await anon.write('PUT', '/api/v1/cases/c01/review', review)).status, 401);

  const forged = [
    { Cookie: `${COOKIE}=${'A'.repeat(43)}` },
    { Cookie: `${COOKIE}=../../etc` },
    { Authorization: 'Bearer anything' },
    { 'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1', Forwarded: `for=127.0.0.1;host=${HOST};proto=https`, 'X-Forwarded-Proto': 'https', 'X-Forwarded-User': 'admin', 'X-Remote-User': 'admin' },
  ];
  for (const headers of forged) {
    assert.equal((await anon.req('GET', '/api/v1/cases', { headers })).status, 401, JSON.stringify(headers));
    assert.equal((await anon.write('PUT', '/api/v1/cases/c01/review', review, headers)).status, 401);
  }
  assert.equal(reviewHistory(db, 'c01').length, 0);
});

test('Host, SNI and request target must match the configured origin', async () => {
  const u = new Client(gw);
  await u.login(code());
  assert.ok(u.cookie);
  const p = gw.port;
  for (const host of ['evil.example', `evil.example:${p}`, HOST, `${HOST}:${p + 1}`, `127.0.0.1:${p}`]) {
    const r = await u.req('GET', '/api/v1/cases', { host });
    assert.equal(r.status, 403, host);
    assert.equal(r.json.error.code, 'FORBIDDEN_HOST');
  }
  const xfh = await u.req('GET', '/api/v1/cases', { host: 'evil.example', headers: { 'X-Forwarded-Host': `${HOST}:${p}`, Forwarded: `host=${HOST}:${p}` } });
  assert.equal(xfh.status, 403, 'forwarding headers cannot override Host');

  const sni = await hreq(p, 'GET', '/api/v1/cases', { servername: 'other.test', checkServerIdentity: () => undefined, headers: { Cookie: u.cookie } });
  assert.equal(sni.status, 421);

  const abs = await u.req('GET', `https://evil.example/api/v1/cases`);
  assert.equal(abs.status, 400);
  assert.equal((await u.req('GET', '/api/v1/cases')).status, 200);
});

test('login: same-origin form only, codes single use, burned after failures, expire', async () => {
  const c = new Client(gw);
  const k = code();
  assert.equal((await hreq(gw.port, 'POST', '/__gw/login', { form: { code: k } })).status, 403, 'no Origin');
  assert.equal((await hreq(gw.port, 'POST', '/__gw/login', { form: { code: k }, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await hreq(gw.port, 'POST', '/__gw/login', { form: { code: k }, headers: { Origin: `http://${HOST}:${gw.port}` } })).status, 403, 'http origin');
  assert.equal((await hreq(gw.port, 'POST', '/__gw/login', { form: { code: k }, headers: { Origin: gw.origin, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await hreq(gw.port, 'POST', '/__gw/login', { body: { code: k }, headers: { Origin: gw.origin } })).status, 415);

  const wrong = (k[0] === '0' ? '1' : '0') + k.slice(1);
  assert.equal((await c.login(wrong)).status, 401);
  assert.equal(c.cookie, undefined);
  const ok = await c.login(k.toLowerCase().replace('-', ''));
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, '/');
  assert.match(ok.headers['set-cookie'][0], new RegExp(`^${COOKIE}=[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=28800$`));
  assert.equal((await new Client(gw).login(k)).status, 401, 'code already used');

  const burned = code();
  for (let i = 0; i < 5; i++) await new Client(gw).login('00000-00000');
  assert.equal((await new Client(gw).login(burned)).status, 401, 'burned after 5 wrong attempts');

  const late = code();
  clock += 6 * 60_000;
  assert.equal((await new Client(gw).login(late)).status, 401, 'expired');
});

test('authenticated client reaches the same core API and web through the gateway', async () => {
  const c = new Client(gw);
  await c.login(code());
  const list = await c.req('GET', '/api/v1/cases');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.items.map((x) => x.id), ['c01', 'c02', 'c05']);
  assert.equal(list.headers['cache-control'], 'no-store');
  assert.match(list.headers['content-security-policy'], /connect-src 'self'/);
  const index = await c.req('GET', '/');
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'], /^text\/html/);
  assert.equal((await c.req('GET', '/js/api.js')).status, 200);
});

test('cross-origin or cross-site writes and reads are refused even with a valid session', async () => {
  const c = new Client(gw);
  await c.login(code());
  const review = { expectedRevision: 2, requestId: 'req-gw-xorigin1', decision: 'unanswerable', goldEvidenceGroups: [], note: '' };
  const path = '/api/v1/cases/c01/review';
  const cases = [
    { Origin: 'https://evil.example' },
    { Origin: `http://${HOST}:${gw.port}` },
    { Origin: `https://${HOST}:${gw.port + 1}` },
    { Origin: 'null' },
    { Sec_Fetch_Site: 'cross-site' },
    { Sec_Fetch_Site: 'same-site' },
  ];
  for (const x of cases) {
    const headers = x.Sec_Fetch_Site ? { 'Sec-Fetch-Site': x.Sec_Fetch_Site } : x;
    const r = await c.write('PUT', path, review, headers);
    assert.equal(r.status, 403, JSON.stringify(x));
    assert.equal(r.json.error.code, 'FORBIDDEN_ORIGIN');
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  }
  const noOrigin = await c.req('PUT', path, { body: review });
  assert.equal(noOrigin.status, 403, 'writes need an Origin');
  const pre = await c.req('OPTIONS', path, { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'PUT' } });
  assert.equal(pre.status, 403);
  assert.equal(pre.headers['access-control-allow-origin'], undefined);
  const xsRead = await c.req('GET', '/api/v1/cases/c01', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(xsRead.status, 403);
  assert.ok(!xsRead.text.includes('团子'));
  assert.equal(reviewHistory(db, 'c01').length, 0);
  const big = await c.write('PUT', path, 'x'.repeat(70 * 1024));
  assert.equal(big.status, 413);
});

test('two phones edit the same case: second writer gets 409 with the current record', async () => {
  const alice = new Client(gw);
  const bob = new Client(gw);
  await alice.login(code());
  await bob.login(code());
  assert.notEqual(alice.cookie, bob.cookie);

  const a0 = (await alice.req('GET', '/api/v1/cases/c01')).json.case;
  const b0 = (await bob.req('GET', '/api/v1/cases/c01')).json.case;
  assert.equal(a0.revision, b0.revision);
  const rev = a0.revision;

  const aliceBody = { expectedRevision: rev, requestId: 'req-gw-alice-01', decision: 'answerable', goldEvidenceGroups: [['c01-e1', 'c01-e2']], note: '合成' };
  const a1 = await alice.write('PUT', '/api/v1/cases/c01/review', aliceBody);
  assert.equal(a1.status, 200, a1.text);
  assert.equal(a1.json.case.revision, rev + 1);

  const b1 = await bob.write('PUT', '/api/v1/cases/c01/review', { expectedRevision: rev, requestId: 'req-gw-bob-0001', decision: 'unanswerable', goldEvidenceGroups: [], note: '' });
  assert.equal(b1.status, 409);
  assert.equal(b1.json.error.code, 'REVISION_CONFLICT');
  assert.equal(b1.json.current.revision, rev + 1);
  assert.equal(b1.json.current.review.decision, 'answerable');

  const retry = await alice.write('PUT', '/api/v1/cases/c01/review', aliceBody);
  assert.equal(retry.status, 200, 'idempotent retry through the gateway');
  assert.equal(retry.json.case.revision, rev + 1);
  assert.equal(reviewHistory(db, 'c01').length, 1, 'single store, one event');
});

test('logout and session expiry revoke access', async () => {
  const c = new Client(gw);
  await c.login(code());
  assert.equal((await c.req('GET', '/api/v1/runs')).status, 200);
  const out = await c.write('POST', '/__gw/logout');
  assert.equal(out.status, 303);
  assert.match(out.headers['set-cookie'][0], /Max-Age=0/);
  assert.equal((await c.req('GET', '/api/v1/runs')).status, 401, 'old cookie revoked server-side');

  const d = new Client(gw);
  await d.login(code());
  clock += 8 * 3_600_000 + 1;
  assert.equal((await d.req('GET', '/api/v1/runs')).status, 401);
});

test('only allowlisted headers reach the upstream; upstream cookies are dropped', async () => {
  const seen = [];
  const fake = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body, url: req.url, method: req.method });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'upstream=1' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const g = await startGateway(gwConfig({ upstreamPort: fake.address().port }), { now: () => clock, log: (m) => logs.push(m) });
  try {
    const c = new Client(g);
    await c.login(code(g));
    const r = await c.write('PUT', '/api/v1/cases/c01/review?x=1', { a: 1 }, {
      'X-Forwarded-For': '1.2.3.4', 'X-Forwarded-Host': 'evil.example', Forwarded: 'for=1.2.3.4', 'X-Real-IP': '1.2.3.4', Authorization: 'Bearer z', 'X-Custom': 'y',
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers['set-cookie'], undefined);
    const [s] = seen;
    assert.equal(s.method, 'PUT');
    assert.equal(s.url, '/api/v1/cases/c01/review?x=1');
    assert.equal(s.body, '{"a":1}');
    assert.equal(s.headers.host, `127.0.0.1:${fake.address().port}`);
    assert.equal(s.headers['content-type'], 'application/json');
    for (const h of ['cookie', 'origin', 'authorization', 'x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'x-custom', 'sec-fetch-site']) {
      assert.equal(s.headers[h], undefined, h);
    }
  } finally {
    await g.close();
    await new Promise((r) => fake.close(r));
  }
});

test('core not running on the Mac: authenticated request gets 502, no data', async () => {
  const tmp = createHttpServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const deadPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));
  const g = await startGateway(gwConfig({ upstreamPort: deadPort }), { now: () => clock, log: (m) => logs.push(m) });
  try {
    const c = new Client(g);
    await c.login(code(g));
    const r = await c.req('GET', '/api/v1/cases');
    assert.equal(r.status, 502);
    assert.equal(r.json.error.code, 'UPSTREAM_UNAVAILABLE');
  } finally {
    await g.close();
  }
});

test('logs carry no credentials, paths, case ids or text', () => {
  const all = logs.join('\n');
  assert.ok(logs.length > 0);
  for (const s of secrets) assert.ok(!all.includes(s), 'secret leaked into log');
  for (const s of ['c01', '/api/', '团子', 'review', 'evil.example', 'Bearer']) assert.ok(!all.includes(s), s);
});
