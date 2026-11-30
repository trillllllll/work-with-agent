/*
 * API 客户端：同一接口，两个数据源。
 *  - api：同源 /api/v1，真实审核服务。
 *  - mock：浏览器内合成数据（MBMock）。
 * 数据源在页面启动时确定，运行期间不会因故障自动切换到 mock。
 */
(function (root) {
  'use strict';

  var BASE = '/api/v1';
  var TIMEOUT_MS = 15000;

  /** ApiError.kind: offline | timeout | http | conflict | format */
  function ApiError(kind, message, extra) {
    this.name = 'ApiError';
    this.kind = kind;
    this.message = message;
    if (extra) for (var k in extra) this[k] = extra[k];
  }
  ApiError.prototype = Object.create(Error.prototype);

  function pickSource(loc) {
    var q = new URLSearchParams(loc.search).get('source');
    if (q === 'mock' || q === 'api') return q;
    // file:// 无同源服务，只能用合成数据；http(s) 默认走同源真实 API。
    return loc.protocol === 'file:' ? 'mock' : 'api';
  }

  function realTransport(method, path, body) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS);
    var init = {
      method: method,
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: ctrl.signal
    };
    if (body != null) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(BASE + path, init).then(function (res) {
      clearTimeout(timer);
      var ct = res.headers.get('Content-Type') || '';
      if (ct.indexOf('application/json') < 0) {
        return { status: res.status, body: null, notJson: true };
      }
      return res.json().then(
        function (j) { return { status: res.status, body: j }; },
        function () { return { status: res.status, body: null, notJson: true }; }
      );
    }, function (e) {
      clearTimeout(timer);
      if (e && e.name === 'AbortError') throw new ApiError('timeout', '请求超时（' + TIMEOUT_MS / 1000 + ' 秒）。');
      throw new ApiError('offline', '无法连接审核服务。');
    });
  }

  function mockTransport(mock) {
    return function (method, path, body) {
      return mock.handle(method, path, body).catch(function () {
        throw new ApiError('offline', '无法连接审核服务（合成离线）。');
      });
    };
  }

  function createClient(source, mock) {
    var transport = source === 'mock' ? mockTransport(mock) : realTransport;

    function call(method, path, body) {
      return transport(method, path, body).then(function (r) {
        if (r.notJson) throw new ApiError('format', '服务返回的不是 JSON（HTTP ' + r.status + '）。');
        var b = r.body || {};
        if (r.status === 409 && b.error && b.error.code === 'REVISION_CONFLICT') {
          if (!b.current || typeof b.current !== 'object') throw new ApiError('format', '409 响应缺少 current。');
          throw new ApiError('conflict', b.error.message || '版本冲突。', { status: 409, code: b.error.code, current: b.current });
        }
        if (r.status < 200 || r.status >= 300) {
          var e = b.error || {};
          throw new ApiError('http', e.message || ('HTTP ' + r.status), { status: r.status, code: e.code || 'HTTP_' + r.status });
        }
        return b;
      });
    }

    function need(cond, what) {
      if (!cond) throw new ApiError('format', '响应不符合合同：' + what);
    }

    return {
      source: source,
      listCases: function (filter, cursor, limit) {
        var q = new URLSearchParams({ filter: filter, limit: String(limit || 20) });
        if (cursor) q.set('cursor', cursor);
        return call('GET', '/cases?' + q.toString()).then(function (b) {
          need(Array.isArray(b.items), 'items 应为数组');
          return b;
        });
      },
      getCase: function (id) {
        return call('GET', '/cases/' + encodeURIComponent(id)).then(function (b) {
          need(b.case && Array.isArray(b.case.evidence) && Array.isArray(b.case.context) && b.case.labels, 'case 详情不完整');
          return b.case;
        });
      },
      putReview: function (id, payload) {
        return call('PUT', '/cases/' + encodeURIComponent(id) + '/review', payload).then(function (b) {
          need(b.case && typeof b.case.revision === 'number', '缺少 case');
          return b.case;
        });
      },
      listRuns: function () {
        return call('GET', '/runs').then(function (b) {
          need(Array.isArray(b.items), 'items 应为数组');
          return b.items;
        });
      }
    };
  }

  root.MBApi = { createClient: createClient, pickSource: pickSource, ApiError: ApiError };
})(typeof window !== 'undefined' ? window : globalThis);
