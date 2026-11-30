// 冒烟验收：本机 headless Chrome + CDP，只用 Node 22 内建模块，无依赖。
// 用法：node tools/memory-bench/web/tests/smoke.mjs [--chrome=/path/to/chrome] [--shots=/tmp/dir]
// 只在 127.0.0.1 起静态服务，临时浏览器配置目录用后删除；不访问外网。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
const CHROME = args.chrome || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = args.shots || fs.mkdtempSync(path.join(os.tmpdir(), 'mb-shots-'));
fs.mkdirSync(SHOTS, { recursive: true });

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('no backend'); return; }
  const p = path.join(WEB, u.pathname === '/' ? 'index.html' : path.normalize(u.pathname));
  if (!p.startsWith(WEB) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-chrome-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
  '--disable-background-networking', '--disable-component-update', '--metrics-recording-only',
  '--hide-scrollbars', 'about:blank'
], { stdio: 'ignore' });

async function waitFile(f, ms = 15000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (fs.existsSync(f)) { const s = fs.readFileSync(f, 'utf8'); if (s.includes('\n')) return s; } await sleep(100); }
  throw new Error('Chrome 未启动');
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const port = (await waitFile(path.join(profile, 'DevToolsActivePort'))).split('\n')[0];
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seq = 0; const pending = new Map(); const consoleErrors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.j(new Error(d.error.message)) : p.r(d.result); }
  if (d.method === 'Runtime.exceptionThrown') consoleErrors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
  if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error' && !/api\/v1|favicon/.test(d.params.entry.url || '') && !/404/.test(d.params.entry.text)) consoleErrors.push(d.params.entry.text);
};
const cdp = (method, params = {}) => new Promise((r, j) => { const id = ++seq; pending.set(id, { r, j }); ws.send(JSON.stringify({ id, method, params })); });
await cdp('Runtime.enable'); await cdp('Log.enable'); await cdp('Page.enable');

async function ev(expr) {
  const r = await cdp('Runtime.evaluate', { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function until(expr, label, ms = 6000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try { if (await ev(`return !!(${expr})`)) return; } catch { /* 导航中上下文切换，重试 */ }
    await sleep(80);
  }
  throw new Error('等待超时：' + label);
}
async function viewport(w, hgt = 860) {
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: 1, mobile: w < 600 });
}
let navSeq = 0;
async function go(url) {
  // 加唯一参数强制整页重载，让每个用例拿到全新的内存 mock 和草稿
  const u = new URL(url);
  u.searchParams.set('t', String(++navSeq));
  url = u.href;
  await cdp('Page.navigate', { url });
  await until(`performance.getEntriesByType('navigation')[0] && location.search.includes('t=${navSeq}')`, 'nav ' + url);
  await until(`document.readyState==='complete' && document.querySelector('.topbar')`, 'load ' + url);
}
async function shot(name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(r.data, 'base64'));
}
const helpers = `
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const byText = (sel, t) => $$(sel).find((e) => e.textContent.includes(t));
  const click = (el) => { if (!el) throw new Error('元素不存在'); el.click(); };
`;
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['ok', name]); }
  catch (e) { results.push(['FAIL', name + ' — ' + e.message]); }
}
function assert(c, m) { if (!c) throw new Error(m); }

const MOCK = ORIGIN + '/?source=mock';

try {
  for (const w of [320, 390, 430, 1280]) {
    await viewport(w);
    await check(`[${w}] 队列加载且无横向溢出`, async () => {
      await go(MOCK + '#/queue');
      await until(`document.querySelectorAll('.queue-item').length>0`, 'queue');
      const o = await ev(`return {sw:document.documentElement.scrollWidth, iw:innerWidth, n:document.querySelectorAll('.queue-item').length, badge:document.querySelector('.source-badge').textContent}`);
      assert(o.sw <= o.iw, `scrollWidth ${o.sw} > ${o.iw}`);
      assert(o.badge === '合成数据', '缺少合成数据标识');
      await shot(`${w}-queue`);
    });
    await check(`[${w}] 详情：A/B、证据、晚于 asOf 不可选，无横向溢出`, async () => {
      await go(MOCK + '#/case/syn-001');
      await until(`document.querySelector('.ev-list')`, 'detail');
      const o = await ev(helpers + `
        const items = $$('.ev');
        const late = items.find((li) => li.textContent.includes('ev-001-c'));
        return { sw: document.documentElement.scrollWidth, iw: innerWidth, ab: $$('.label-card').length,
          lateSelect: !!late.querySelector('select'), lateBlocked: late.textContent.includes('不能作为答案'),
          diff: $$('.kv.is-diff').length,
          visibleBtns: $$('.action-bar button').filter(b => b.offsetParent && !b.closest('.menu')).length };`);
      assert(o.sw <= o.iw, `scrollWidth ${o.sw} > ${o.iw}`);
      assert(o.ab === 2, 'A/B 卡片数量');
      assert(!o.lateSelect && o.lateBlocked, '晚于 asOf 的证据仍可选');
      assert(o.diff > 0, '没有标出分歧');
      assert(o.visibleBtns <= 3, '操作栏可见按钮 > 3');
      await shot(`${w}-detail`);
      await ev(`window.scrollTo(0, document.body.scrollHeight)`); await sleep(100);
      await shot(`${w}-detail-bottom`);
    });
    await check(`[${w}] 指标页`, async () => {
      await go(MOCK + '#/runs');
      await until(`document.querySelector('.summary')`, 'runs');
      const o = await ev(`return {sw:document.documentElement.scrollWidth, iw:innerWidth, t:document.querySelector('.runs').textContent}`);
      assert(o.sw <= o.iw, `scrollWidth ${o.sw} > ${o.iw}`);
      assert(o.t.includes('41.3%') && o.t.includes('73.3%') && o.t.includes('182 ms'), '指标数值');
      assert(o.t.includes('未计算'), 'null 应显示未计算');
      await shot(`${w}-runs`);
    });
  }

  await viewport(390);

  await check('转义：fixture 中的 HTML 原样显示，不执行', async () => {
    await go(MOCK + '#/case/syn-003');
    await until(`document.querySelector('.question')`, 'detail');
    const o = await ev(`return { img: document.querySelectorAll('#app img, #app script, #app b, #app i, #app a[href^="javascript"]').length, x: window.__x, q: document.querySelector('.question').textContent }`);
    assert(o.img === 0, '出现了注入的元素');
    assert(o.x === undefined, '注入脚本被执行');
    assert(o.q.includes('<img src=x onerror=alert(1)>'), '文本未原样显示');
  });

  await check('提交：选证据组 → 成功 → rev+1，下一题；同 requestId', async () => {
    await go(MOCK + '#/queue');
    await until(`document.querySelectorAll('.queue-item').length>0`, 'queue');
    await ev(helpers + `click($('.queue-item[href="#/case/syn-001"]'))`);
    await until(`document.querySelector('.ev-list')`, 'detail');
    await ev(helpers + `
      window.__payloads = [];
      const orig = MBApp.client.putReview;
      MBApp.client.putReview = (id, p) => { window.__payloads.push(JSON.parse(JSON.stringify(p))); return orig(id, p); };
      click($('#dec-answerable'));`);
    await ev(helpers + `const s = $('#ev-sel-0'); s.value='new'; s.dispatchEvent(new Event('change'));`);
    await ev(helpers + `const s = $('#ev-sel-1'); s.value='0'; s.dispatchEvent(new Event('change'));`);
    const draftTag = await ev(helpers + `return $('.action-status').textContent`);
    assert(draftTag.includes('草稿未保存'), '未提示草稿状态');
    await ev(helpers + `click(byText('.action-bar button', '提交审核'))`);
    await until(`document.querySelector('.action-status').textContent.includes('已保存')`, 'saved');
    const o = await ev(`return { p: window.__payloads, s: document.querySelector('.action-status').textContent, next: !!Array.from(document.querySelectorAll('.action-bar button')).find(b=>b.textContent==='下一题') }`);
    assert(o.p.length === 1 && o.p[0].expectedRevision === 1 && JSON.stringify(o.p[0].goldEvidenceGroups) === '[["ev-001-a","ev-001-b"]]', '请求体 ' + JSON.stringify(o.p));
    assert(typeof o.p[0].requestId === 'string' && o.p[0].requestId.length >= 32, 'requestId');
    assert(o.s.includes('rev 2'), o.s);
    assert(o.next, '应出现“下一题”');
  });

  await check('离线失败：保留草稿、重试复用同一 requestId、成功', async () => {
    await go(MOCK + '#/queue');
    await until(`document.querySelectorAll('.queue-item').length>0`, 'queue');
    await ev(helpers + `click($('.queue-item[href="#/case/syn-006"]'))`);
    await until(`document.querySelector('.ev-list')`, 'detail');
    await ev(helpers + `
      window.__payloads = [];
      const orig = MBApp.client.putReview;
      MBApp.client.putReview = (id, p) => { window.__payloads.push(JSON.parse(JSON.stringify(p))); return orig(id, p); };
      click($('#dec-needs_clarification'));
      const t = $('#review-note'); t.value = '离线测试备注'; t.dispatchEvent(new Event('input'));`);
    // 打开菜单切到离线场景
    await ev(helpers + `click($('.topbar .btn-icon')); click(byText('.topbar .menu-item', '离线'));`);
    await until(`document.querySelector('.ev-list')`, 'detail after scenario');
    await ev(helpers + `click(byText('.action-bar button', '提交审核'))`);
    await until(`Array.from(document.querySelectorAll('.action-bar button')).some(b=>b.textContent==='重试提交')`, 'retry button');
    const s1 = await ev(helpers + `return { s: $('.action-status').textContent, note: $('#review-note').value, ls: localStorage.length + sessionStorage.length, tag: !!$('.banner') }`);
    assert(s1.s.includes('未提交') && s1.s.includes('未保存'), s1.s);
    assert(s1.note === '离线测试备注', '草稿丢失');
    assert(s1.ls === 0, 'Web Storage 被写入');
    await ev(helpers + `click($('.topbar .btn-icon')); click(byText('.topbar .menu-item', '正常'));`);
    await until(`document.querySelector('.ev-list')`, 'detail after normal');
    const s2 = await ev(helpers + `return $('#review-note').value`);
    assert(s2 === '离线测试备注', '切换场景后草稿丢失');
    await ev(helpers + `click(byText('.action-bar button', '重试提交'))`);
    await until(`document.querySelector('.action-status').textContent.includes('已保存')`, 'saved');
    const p = await ev(`return window.__payloads`);
    assert(p.length === 2 && p[0].requestId === p[1].requestId, 'requestId 未复用 ' + JSON.stringify(p.map(x => x.requestId)));
    assert(p[1].goldEvidenceGroups.length === 0, '需澄清不应提交金证据');
  });

  await check('409：并排最新/本机草稿，不自动重放，手动处理后提交', async () => {
    await go(MOCK + '#/case/syn-002');
    await until(`document.querySelector('.ev-list')`, 'detail');
    await ev(helpers + `
      window.__payloads = [];
      const orig = MBApp.client.putReview;
      MBApp.client.putReview = (id, p) => { window.__payloads.push(JSON.parse(JSON.stringify(p))); return orig(id, p); };
      click($('.topbar .btn-icon')); click(byText('.topbar .menu-item', '409'));`);
    await ev(helpers + `click($('#dec-answerable')); const s = $('#ev-sel-0'); s.value='new'; s.dispatchEvent(new Event('change'));`);
    await ev(helpers + `click(byText('.action-bar button', '提交审核'))`);
    await until(`document.querySelector('.conflict')`, 'conflict panel');
    await sleep(600);
    const o = await ev(helpers + `return { cols: $$('.compare-col').length, t: $('.conflict').textContent, n: window.__payloads.length,
      submitDisabled: byText('.action-bar button', '提交审核').disabled }`);
    assert(o.cols === 2, '没有并排两栏');
    assert(o.t.includes('rev 3') && o.t.includes('本机草稿') && o.t.includes('另一位审核者'), o.t);
    assert(o.n === 1, '发生了自动重放');
    assert(o.submitDisabled, '冲突未处理时不应可提交');
    await shot('390-conflict');
    await viewport(1280); await sleep(100); await shot('1280-conflict'); await viewport(390);
    await ev(helpers + `click(byText('.conflict button', '保留草稿'))`);
    await ev(helpers + `click(byText('.action-bar button', '提交审核'))`);
    await until(`document.querySelector('.action-status').textContent.includes('已保存')`, 'saved after conflict');
    const p = await ev(`return window.__payloads`);
    assert(p.length === 2 && p[1].expectedRevision === 3 && p[1].requestId !== p[0].requestId, JSON.stringify(p));
  });

  await check('空数据：队列与指标显示空状态', async () => {
    await go(MOCK + '#/queue');
    await until(`document.querySelectorAll('.queue-item').length>0`, 'queue');
    await ev(helpers + `click($('.topbar .btn-icon')); click(byText('.topbar .menu-item', '空数据'));`);
    await until(`document.querySelector('.state.empty')`, 'empty queue');
    await shot('390-empty-queue');
    await ev(`location.hash = '#/runs'`);
    await until(`document.querySelector('.runs .state.empty')`, 'empty runs');
  });

  await check('服务错误：显示错误码与重试', async () => {
    await go(MOCK + '#/queue');
    await until(`document.querySelectorAll('.queue-item').length>0`, 'queue');
    await ev(helpers + `click($('.topbar .btn-icon')); click(byText('.topbar .menu-item', '服务错误'));`);
    await until(`document.querySelector('.state.error')`, 'error state');
    const t = await ev(`return document.querySelector('.state.error').textContent`);
    assert(t.includes('SERVICE_UNAVAILABLE') && t.includes('重试'), t);
    await shot('390-error');
  });

  await check('真实 API 模式无后端：报错，不静默转 mock', async () => {
    await go(ORIGIN + '/#/queue');
    await until(`document.querySelector('.state.error')`, 'api error');
    const o = await ev(`return { badge: document.querySelector('.source-badge').textContent, items: document.querySelectorAll('.queue-item').length, t: document.querySelector('.state.error').textContent }`);
    assert(o.badge === '本机服务', o.badge);
    assert(o.items === 0, '出现了 mock 数据');
    assert(o.t.includes('不是 JSON'), o.t);
    await shot('390-api-down');
  });

  await check('file:// 直接打开可运行（CSP 不拦截）', async () => {
    await go(pathToFileURL(path.join(WEB, 'index.html')).href + '#/queue');
    await until(`document.querySelectorAll('.queue-item').length>0`, 'file queue');
    const b = await ev(`return document.querySelector('.source-badge').textContent`);
    assert(b === '合成数据', b);
  });

  await check('无未捕获脚本错误', async () => { assert(consoleErrors.length === 0, consoleErrors.join(' | ')); });
} finally {
  ws.close();
  chrome.kill();
  server.close();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true });
}

for (const [s, n] of results) console.log(`${s === 'ok' ? '✓' : '✗'} ${n}`);
console.log('截图：' + SHOTS);
process.exit(results.some(([s]) => s !== 'ok') ? 1 : 0);
