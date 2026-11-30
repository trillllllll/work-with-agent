/* 指标页：运行摘要 + 运行列表。只读。 */
(function (root) {
  'use strict';
  var U = root.MBUtil, h = U.h;

  function metric(name, value, hint) {
    return h('div', { class: 'metric' },
      h('div', { class: 'metric-name' }, name),
      h('div', { class: 'metric-value' + (value === '未计算' ? ' is-null' : '') }, value),
      hint ? h('div', { class: 'metric-hint' }, hint) : null);
  }

  function metricsGrid(m, k) {
    m = m || {};
    var kk = typeof k === 'number' ? k : 'K';
    return h('div', { class: 'metric-grid' },
      metric('Precision@' + kk, U.fmtPct(m.precisionAtK)),
      metric('Recall@' + kk, U.fmtPct(m.recallAtK)),
      metric('无证据误命中率', U.fmtPct(m.noEvidenceFalsePositiveRate)),
      metric('p95 延时', U.fmtMs(m.p95Ms)));
  }

  function statusTag(s) {
    var cls = s === 'completed' ? 'ok' : s === 'failed' ? 'bad' : 'muted';
    return h('span', { class: 'tag tag-' + cls }, U.label(U.RUN_STATUS, s));
  }

  function runMeta(r) {
    var m = r.metrics || {};
    return h('dl', { class: 'meta' },
      h('div', null, h('dt', null, '数据集'), h('dd', null, String(r.datasetVersion || '—'))),
      h('div', null, h('dt', null, '检索器'), h('dd', null, String(r.retriever || '—'))),
      h('div', null, h('dt', null, 'K / 题数'), h('dd', null, U.fmtInt(m.k) + ' / ' + U.fmtInt(m.caseCount))),
      h('div', null, h('dt', null, '创建'), h('dd', null, U.fmtTime(r.createdAt))));
  }

  function render(app) {
    var st = app.state.runs;
    var wrap = h('section', { class: 'page runs', 'aria-labelledby': 'runs-title' },
      h('h1', { id: 'runs-title', class: 'page-title' }, '运行摘要与指标'));

    if (st.loading && !st.items) {
      wrap.appendChild(h('p', { class: 'state', role: 'status' }, '正在加载运行记录…'));
      return wrap;
    }
    if (st.error) {
      wrap.appendChild(app.errorState(st.error, function () { app.loadRuns(); }));
      return wrap;
    }
    var items = st.items || [];
    if (!items.length) {
      wrap.appendChild(h('div', { class: 'state empty' },
        h('p', { class: 'state-title' }, '还没有评测运行'),
        h('p', null, '冻结数据集并完成一轮评测后，这里会显示 Precision@K、Recall@K、无证据误命中率和 p95 延时。')));
      return wrap;
    }

    var latest = items.filter(function (r) { return r.status === 'completed'; })[0];
    if (latest) {
      wrap.appendChild(h('article', { class: 'card summary' },
        h('div', { class: 'card-head' },
          h('h2', null, '最近完成'),
          h('span', { class: 'mono subtle' }, String(latest.id))),
        metricsGrid(latest.metrics, latest.metrics && latest.metrics.k),
        runMeta(latest)));
    } else {
      wrap.appendChild(h('p', { class: 'state' }, '暂无已完成的运行；下列记录的指标尚未计算。'));
    }

    wrap.appendChild(h('h2', { class: 'section-title' }, '全部运行（' + items.length + '）'));
    var list = h('div', { class: 'run-list' });
    items.forEach(function (r) {
      list.appendChild(h('article', { class: 'card run' },
        h('div', { class: 'card-head' }, h('span', { class: 'mono' }, String(r.id)), statusTag(r.status)),
        metricsGrid(r.metrics, r.metrics && r.metrics.k),
        runMeta(r)));
    });
    wrap.appendChild(list);

    wrap.appendChild(h('details', { class: 'card definitions' },
      h('summary', null, '指标口径'),
      h('ul', null,
        h('li', null, '每轮锁定一个冻结数据集、检索器版本和 K，审核变化不影响已有运行；运行记录不可覆盖。'),
        h('li', null, 'Recall@K：每组等价证据只需命中一个成员，重复命中不提高 recall。'),
        h('li', null, '各指标按评测服务的口径计算，本页只展示，不在浏览器重算。'),
        h('li', null, '“未计算”表示服务返回 null，不是 0。'))));
    return wrap;
  }

  root.MBRuns = { render: render };
})(window);
