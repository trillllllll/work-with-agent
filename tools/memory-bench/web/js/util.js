/* 通用工具：DOM 构造（只用 textContent，不拼 HTML）、格式化、证据可用性。 */
(function (root) {
  'use strict';

  /**
   * h('div', {class:'x', onclick: fn, 'aria-label': '...'}, child, ...)
   * 子节点为字符串时作为文本节点插入；null/false 忽略；数组展开。
   */
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        var v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }

  function append(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { append(el, x); }); return; }
    if (typeof c === 'string' || typeof c === 'number') { el.appendChild(document.createTextNode(String(c))); return; }
    el.appendChild(c);
  }

  var dtf;
  try {
    dtf = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch (e) { dtf = null; }

  function fmtTime(iso) {
    if (typeof iso !== 'string') return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime()) || !dtf) return iso;
    return dtf.format(d).replace(/\//g, '-');
  }

  function fmtPct(v) { return typeof v === 'number' && isFinite(v) ? (v * 100).toFixed(1) + '%' : '未计算'; }
  function fmtMs(v) { return typeof v === 'number' && isFinite(v) ? Math.round(v) + ' ms' : '未计算'; }
  function fmtInt(v) { return typeof v === 'number' && isFinite(v) ? String(v) : '未计算'; }

  var VERDICT = { supports: '支持', irrelevant: '无关', insufficient: '不足' };
  var DECISION = { answerable: '可回答', unanswerable: '不可回答', needs_clarification: '需澄清' };
  var STATUS = { pending: '待审', reviewed: '已审' };
  var RUN_STATUS = { completed: '已完成', running: '运行中', queued: '排队中', failed: '失败' };

  function label(map, v) { return Object.prototype.hasOwnProperty.call(map, v) ? map[v] : String(v == null ? '—' : v); }

  /**
   * 证据可否作为金证据：服务端 eligible 为准，客户端再按 occurredAt > asOf 兜底。
   * 返回 {ok, reason}
   */
  function eligibility(ev, asOf) {
    var t = Date.parse(ev.occurredAt), a = Date.parse(asOf);
    var late = !isNaN(t) && !isNaN(a) && t > a;
    if (late) return { ok: false, reason: '晚于 asOf，仅供理解意图' };
    if (ev.eligible !== true) return { ok: false, reason: '服务端标记为不可作答' };
    return { ok: true, reason: '' };
  }

  function uuid() {
    var c = root.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    var b = new Uint8Array(16);
    c.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var s = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20);
  }

  function sameSet(a, b) {
    a = a || []; b = b || [];
    if (a.length !== b.length) return false;
    var s = new Set(a);
    return b.every(function (x) { return s.has(x); });
  }

  root.MBUtil = {
    h: h, fmtTime: fmtTime, fmtPct: fmtPct, fmtMs: fmtMs, fmtInt: fmtInt,
    VERDICT: VERDICT, DECISION: DECISION, STATUS: STATUS, RUN_STATUS: RUN_STATUS,
    label: label, eligibility: eligibility, uuid: uuid, sameSet: sameSet
  };
})(window);
