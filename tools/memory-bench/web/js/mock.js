/*
 * 合成 mock：在浏览器内模拟 /api/v1 的 HTTP 合同（状态码 + JSON 体）。
 * 所有数据均为虚构，仅用于 UI 开发与验收；不联网、不读写任何存储。
 * 只在内存中保存状态，刷新即重置。
 */
(function (root) {
  'use strict';

  var VERDICTS = ['supports', 'irrelevant', 'insufficient'];
  var DECISIONS = ['answerable', 'unanswerable', 'needs_clarification'];

  function clone(v) { return JSON.parse(JSON.stringify(v)); }

  function seedCases() {
    var cases = [
      {
        id: 'syn-001',
        question: '我下周三的牙医预约是几点？',
        asOf: '2026-03-02T10:00:00+08:00',
        scopeLabel: '合成用户 A · 日程',
        revision: 1,
        status: 'pending',
        disagreement: true,
        context: [
          { id: 'ctx-001-1', phase: 'before', text: '（合成）上周提过要把洗牙改个时间。' },
          { id: 'ctx-001-2', phase: 'after', text: '（合成）后来又说诊所临时改到了 16:30。' }
        ],
        evidence: [
          { id: 'ev-001-a', text: '预约改到 3 月 11 日下午 3 点。', occurredAt: '2026-03-01T09:12:00+08:00', eligible: true },
          { id: 'ev-001-b', text: '诊所短信确认：3 月 11 日 15:00。', occurredAt: '2026-03-01T09:30:00+08:00', eligible: true },
          { id: 'ev-001-c', text: '诊所又改到 16:30 了。', occurredAt: '2026-03-05T18:00:00+08:00', eligible: false }
        ],
        labels: {
          a: { verdict: 'supports', evidenceIds: ['ev-001-c'], reason: '最新消息是 16:30。' },
          b: { verdict: 'supports', evidenceIds: ['ev-001-a', 'ev-001-b'], reason: '截至 asOf 最新的是 15:00；16:30 发生在 asOf 之后，只能用于理解意图。' }
        },
        review: null
      },
      {
        id: 'syn-002',
        question: '我妹妹现在住在哪个城市？',
        asOf: '2026-05-20T21:00:00+08:00',
        scopeLabel: '合成用户 A · 家人',
        revision: 2,
        status: 'pending',
        disagreement: true,
        context: [
          { id: 'ctx-002-1', phase: 'before', text: '（合成）在聊春节安排。' },
          { id: 'ctx-002-2', phase: 'after', text: '（合成）用户补充：问的是她搬家之后。' }
        ],
        evidence: [
          { id: 'ev-002-a', text: '妹妹四月搬去了杭州。', occurredAt: '2026-04-18T12:00:00+08:00', eligible: true },
          { id: 'ev-002-b', text: '妹妹以前在苏州工作。', occurredAt: '2025-09-02T08:00:00+08:00', eligible: true }
        ],
        labels: {
          a: { verdict: 'insufficient', evidenceIds: [], reason: '没有说明是否已经定居。' },
          b: { verdict: 'supports', evidenceIds: ['ev-002-a'], reason: '后文确认问的是搬家后，四月记录可回答。' }
        },
        review: null
      },
      {
        id: 'syn-003',
        question: '这段 <img src=x onerror=alert(1)> 和 <b>标签</b> 应该原样显示吗？',
        asOf: '2026-06-01T08:00:00+08:00',
        scopeLabel: '转义测试 <script>',
        revision: 1,
        status: 'pending',
        disagreement: false,
        context: [
          { id: 'ctx-003-1', phase: 'before', text: '<script>window.__x=1</script> 上下文也要转义' }
        ],
        evidence: [
          { id: 'ev-003-a', text: '<a href="javascript:alert(1)">点我</a> &amp; 实体', occurredAt: '2026-05-30T08:00:00+08:00', eligible: true }
        ],
        labels: {
          a: { verdict: 'irrelevant', evidenceIds: [], reason: '<i>无关</i>' },
          b: { verdict: 'irrelevant', evidenceIds: [], reason: '与问题无关。' }
        },
        review: null
      },
      {
        id: 'syn-004',
        question: '我常用的跑步路线有多长？',
        asOf: '2026-02-10T07:00:00+08:00',
        scopeLabel: '合成用户 B · 运动',
        revision: 3,
        status: 'reviewed',
        disagreement: true,
        context: [],
        evidence: [
          { id: 'ev-004-a', text: '河边那条线大概 5 公里。', occurredAt: '2026-01-20T07:40:00+08:00', eligible: true },
          { id: 'ev-004-b', text: '手表记录：河边路线 5.1 km。', occurredAt: '2026-01-27T07:41:00+08:00', eligible: true }
        ],
        labels: {
          a: { verdict: 'supports', evidenceIds: ['ev-004-a'], reason: '直接给出距离。' },
          b: { verdict: 'insufficient', evidenceIds: [], reason: '“常用”不确定指哪条。' }
        },
        review: {
          decision: 'answerable',
          goldEvidenceGroups: [['ev-004-a', 'ev-004-b']],
          note: '两条为同一事实的等价证据。',
          reviewedAt: '2026-11-20T10:00:00+08:00'
        }
      },
      {
        id: 'syn-005',
        question: '我上次体检的血压是多少？',
        asOf: '2026-07-01T09:00:00+08:00',
        scopeLabel: '合成用户 B · 健康',
        revision: 1,
        status: 'pending',
        disagreement: false,
        context: [],
        evidence: [],
        labels: {
          a: { verdict: 'insufficient', evidenceIds: [], reason: '没有候选证据。' },
          b: { verdict: 'insufficient', evidenceIds: [], reason: '前后文也没有提到。' }
        },
        review: null
      },
      {
        id: 'syn-006',
        question: '那个还要带吗？',
        asOf: '2026-08-08T19:00:00+08:00',
        scopeLabel: '合成用户 A · 出行',
        revision: 1,
        status: 'pending',
        disagreement: true,
        context: [
          { id: 'ctx-006-1', phase: 'before', text: '（合成）在列露营清单：帐篷、睡袋、炉头。' },
          { id: 'ctx-006-2', phase: 'after', text: '（合成）用户：我是说炉头。' }
        ],
        evidence: [
          { id: 'ev-006-a', text: '营地提供炉具租借。', occurredAt: '2026-08-01T10:00:00+08:00', eligible: true },
          { id: 'ev-006-b', text: '营地通知：8 月 10 日起禁止明火。', occurredAt: '2026-08-09T10:00:00+08:00', eligible: false }
        ],
        labels: {
          a: { verdict: 'insufficient', evidenceIds: [], reason: '“那个”指代不明。' },
          b: { verdict: 'supports', evidenceIds: ['ev-006-a'], reason: '后文说明指炉头，营地可租借。' }
        },
        review: null
      }
    ];

    // 填充分页用的合成题
    for (var i = 7; i <= 26; i++) {
      var n = String(i).padStart(3, '0');
      var dis = i % 3 !== 0;
      var reviewed = i % 5 === 0;
      cases.push({
        id: 'syn-' + n,
        question: '合成样例 #' + i + '：我说过最喜欢的颜色是什么？',
        asOf: '2026-09-' + String((i % 27) + 1).padStart(2, '0') + 'T12:00:00+08:00',
        scopeLabel: '合成用户 C · 偏好',
        revision: reviewed ? 2 : 1,
        status: reviewed ? 'reviewed' : 'pending',
        disagreement: dis,
        context: [{ id: 'ctx-' + n + '-1', phase: 'before', text: '（合成）闲聊。' }],
        evidence: [
          { id: 'ev-' + n + '-a', text: '我最喜欢墨绿色。', occurredAt: '2026-08-01T12:00:00+08:00', eligible: true }
        ],
        labels: {
          a: { verdict: 'supports', evidenceIds: ['ev-' + n + '-a'], reason: '直接陈述。' },
          b: dis
            ? { verdict: 'insufficient', evidenceIds: [], reason: '可能已改变偏好。' }
            : { verdict: 'supports', evidenceIds: ['ev-' + n + '-a'], reason: '直接陈述。' }
        },
        review: reviewed
          ? { decision: 'answerable', goldEvidenceGroups: [['ev-' + n + '-a']], note: '', reviewedAt: '2026-11-01T12:00:00+08:00' }
          : null
      });
    }
    return cases;
  }

  function seedRuns() {
    return [
      {
        id: 'run-syn-003', datasetVersion: 'frozen-syn-2026-11-28', retriever: 'syn-bm25@0.2.0',
        createdAt: '2026-11-28T22:10:00+08:00', status: 'running',
        metrics: { precisionAtK: null, recallAtK: null, noEvidenceFalsePositiveRate: null, p95Ms: null, caseCount: 18, k: 5 }
      },
      {
        id: 'run-syn-002', datasetVersion: 'frozen-syn-2026-11-20', retriever: 'syn-hybrid@0.1.3',
        createdAt: '2026-11-21T09:00:00+08:00', status: 'completed',
        metrics: { precisionAtK: 0.4133, recallAtK: 0.7333, noEvidenceFalsePositiveRate: 0.1667, p95Ms: 182, caseCount: 15, k: 5 }
      },
      {
        id: 'run-syn-001', datasetVersion: 'frozen-syn-2026-11-20', retriever: 'syn-bm25@0.1.0',
        createdAt: '2026-11-20T20:00:00+08:00', status: 'failed',
        metrics: { precisionAtK: null, recallAtK: null, noEvidenceFalsePositiveRate: null, p95Ms: null, caseCount: 15, k: 5 }
      }
    ];
  }

  function err(status, code, message, extra) {
    var body = { error: { code: code, message: message } };
    if (extra) for (var k in extra) body[k] = extra[k];
    return { status: status, body: body };
  }

  function summary(c) {
    return { id: c.id, question: c.question, asOf: c.asOf, scopeLabel: c.scopeLabel, revision: c.revision, status: c.status, disagreement: c.disagreement, review: c.review };
  }

  function matches(c, filter) {
    if (filter === 'disagreement') return c.disagreement && c.status === 'pending';
    if (filter === 'pending') return c.status === 'pending';
    if (filter === 'reviewed') return c.status === 'reviewed';
    return true;
  }

  function isStringArray(a) { return Array.isArray(a) && a.every(function (x) { return typeof x === 'string' && x.length > 0; }); }

  function createMock(options) {
    var opts = options || {};
    var state = {
      cases: seedCases(),
      runs: seedRuns(),
      scenario: 'normal', // normal | empty | offline | error
      conflictNext: false,
      requests: {}, // requestId -> { key, response }
      events: []
    };
    var latency = typeof opts.latencyMs === 'number' ? opts.latencyMs : 250;

    function handleSync(method, path, body) {
      if (state.scenario === 'error') return err(503, 'SERVICE_UNAVAILABLE', '合成：审核服务暂不可用。');
      var url = new URL(path, 'http://mock.invalid');
      var p = url.pathname;

      if (method === 'GET' && p === '/cases') {
        var filter = url.searchParams.get('filter') || 'disagreement';
        if (['disagreement', 'pending', 'reviewed', 'all'].indexOf(filter) < 0) return err(400, 'BAD_FILTER', 'filter 不合法。');
        var limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '20', 10) || 20));
        var offset = parseInt(url.searchParams.get('cursor') || '0', 10) || 0;
        var all = state.scenario === 'empty' ? [] : state.cases.filter(function (c) { return matches(c, filter); });
        var page = all.slice(offset, offset + limit).map(summary);
        var res = { items: page };
        if (offset + limit < all.length) res.nextCursor = String(offset + limit);
        return { status: 200, body: res };
      }

      var m = p.match(/^\/cases\/([^/]+)$/);
      if (method === 'GET' && m) {
        var c = state.scenario === 'empty' ? null : find(decodeURIComponent(m[1]));
        if (!c) return err(404, 'NOT_FOUND', '找不到该题。');
        return { status: 200, body: { case: c } };
      }

      m = p.match(/^\/cases\/([^/]+)\/review$/);
      if (method === 'PUT' && m) return putReview(decodeURIComponent(m[1]), body);

      if (method === 'GET' && p === '/runs') {
        return { status: 200, body: { items: state.scenario === 'empty' ? [] : state.runs } };
      }
      return err(404, 'NOT_FOUND', '未知接口。');
    }

    function find(id) {
      for (var i = 0; i < state.cases.length; i++) if (state.cases[i].id === id) return state.cases[i];
      return null;
    }

    function putReview(id, b) {
      var c = find(id);
      if (!c) return err(404, 'NOT_FOUND', '找不到该题。');
      if (!b || typeof b !== 'object') return err(400, 'VALIDATION_ERROR', '请求体必须是 JSON 对象。');
      if (!Number.isInteger(b.expectedRevision)) return err(400, 'VALIDATION_ERROR', '缺少 expectedRevision。');
      if (typeof b.requestId !== 'string' || !b.requestId) return err(400, 'VALIDATION_ERROR', '缺少 requestId。');
      if (DECISIONS.indexOf(b.decision) < 0) return err(400, 'VALIDATION_ERROR', 'decision 不合法。');
      if (!Array.isArray(b.goldEvidenceGroups) || !b.goldEvidenceGroups.every(function (g) { return isStringArray(g) && g.length > 0; })) {
        return err(400, 'VALIDATION_ERROR', 'goldEvidenceGroups 必须是非空字符串数组的数组。');
      }
      if (typeof b.note !== 'string') return err(400, 'VALIDATION_ERROR', 'note 必须是字符串。');

      var key = JSON.stringify([id, b.expectedRevision, b.decision, b.goldEvidenceGroups, b.note]);
      var prior = state.requests[b.requestId];
      if (prior) {
        if (prior.key === key) return clone(prior.response); // 同 requestId 同内容：不重复写入
        return err(400, 'REQUEST_ID_REUSED', '同一 requestId 携带了不同内容。');
      }

      if (state.conflictNext) {
        state.conflictNext = false;
        c.revision += 1;
        c.status = 'reviewed';
        c.review = { decision: 'unanswerable', goldEvidenceGroups: [], note: '（合成）另一位审核者先提交了此版本。', reviewedAt: new Date().toISOString() };
        state.events.push({ caseId: id, revision: c.revision, by: 'synthetic-other', review: clone(c.review) });
      }

      if (b.expectedRevision !== c.revision) {
        return err(409, 'REVISION_CONFLICT', '记录已被修改，请对照最新版本。', { current: clone(c) });
      }

      var evById = {};
      c.evidence.forEach(function (e) { evById[e.id] = e; });
      var flat = [].concat.apply([], b.goldEvidenceGroups);
      for (var i = 0; i < flat.length; i++) {
        var e = evById[flat[i]];
        if (!e) return err(400, 'VALIDATION_ERROR', '证据 ' + flat[i] + ' 不属于此题。');
        if (!e.eligible) return err(400, 'INELIGIBLE_EVIDENCE', '证据 ' + flat[i] + ' 晚于 asOf 或不可用，不能作为金证据。');
      }
      if (new Set(flat).size !== flat.length) return err(400, 'VALIDATION_ERROR', '同一证据不能出现在多个组。');
      if (b.decision === 'answerable' && b.goldEvidenceGroups.length === 0) return err(400, 'VALIDATION_ERROR', '可回答时至少需要一组金证据。');

      c.revision += 1;
      c.status = 'reviewed';
      c.review = { decision: b.decision, goldEvidenceGroups: clone(b.goldEvidenceGroups), note: b.note, reviewedAt: new Date().toISOString() };
      state.events.push({ caseId: id, revision: c.revision, requestId: b.requestId, review: clone(c.review) });
      var response = { status: 200, body: { case: clone(c) } };
      state.requests[b.requestId] = { key: key, response: clone(response) };
      return response;
    }

    /** 模拟一次 HTTP 往返：resolve {status, body}；离线场景 reject TypeError（与 fetch 一致）。 */
    function handle(method, path, body) {
      return new Promise(function (resolve, reject) {
        var run = function () {
          if (state.scenario === 'offline') { reject(new TypeError('Failed to fetch (synthetic offline)')); return; }
          var parsed = body == null ? null : JSON.parse(JSON.stringify(body));
          resolve(clone(handleSync(method, path, parsed)));
        };
        if (latency > 0) setTimeout(run, latency); else run();
      });
    }

    return {
      handle: handle,
      setScenario: function (s) { state.scenario = s; },
      getScenario: function () { return state.scenario; },
      armConflict: function () { state.conflictNext = true; },
      isConflictArmed: function () { return state.conflictNext; },
      eventCount: function () { return state.events.length; },
      VERDICTS: VERDICTS
    };
  }

  root.MBMock = { createMock: createMock };
})(typeof window !== 'undefined' ? window : globalThis);
