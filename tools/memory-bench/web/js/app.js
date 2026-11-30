/* 应用外壳：数据源、路由、队列、菜单、提示、离线/错误状态。 */
(function (root) {
  'use strict';
  var U = root.MBUtil, h = U.h;
  var PAGE_SIZE = 20;
  var FILTERS = [
    { v: 'disagreement', label: '分歧待审' },
    { v: 'pending', label: '全部待审' },
    { v: 'reviewed', label: '已审核' },
    { v: 'all', label: '全部' }
  ];

  var source = root.MBApi.pickSource(location);
  var mock = source === 'mock' ? root.MBMock.createMock({ latencyMs: 250 }) : null;
  var client = root.MBApi.createClient(source, mock);

  var state = {
    online: navigator.onLine !== false,
    queue: { filter: 'disagreement', items: null, nextCursor: null, loading: false, error: null, moreError: null, seq: 0 },
    detail: { id: null, case: null, loading: false, error: null, seq: 0 },
    runs: { items: null, loading: false, error: null, loaded: false }
  };

  var app = {
    state: state,
    client: client,
    render: render,
    navigate: function (hash) { if (location.hash === hash) onRoute(); else location.hash = hash; },
    toast: toast,
    menuButton: menuButton,
    errorState: errorState,
    loadRuns: loadRuns,
    onCaseUpdated: onCaseUpdated,
    nextCaseId: nextCaseId
  };

  // ---------- 路由 ----------

  function route() {
    var hs = location.hash || '#/queue';
    var m = hs.match(/^#\/case\/(.+)$/);
    if (m) {
      var id;
      try { id = decodeURIComponent(m[1]); } catch (e) { id = m[1]; }
      return { name: 'case', id: id };
    }
    if (hs === '#/runs') return { name: 'runs' };
    return { name: 'queue' };
  }

  function onRoute() {
    var r = route();
    if (r.name === 'case' && state.detail.id !== r.id) loadCase(r.id);
    if (r.name !== 'runs' && state.queue.items === null && !state.queue.loading) loadQueue(true);
    if (r.name === 'runs' && !state.runs.loaded && !state.runs.loading) loadRuns();
    render();
    var main = document.getElementById('main');
    if (main && r.name === 'case' && !isWide()) window.scrollTo(0, 0);
  }

  function isWide() { return window.matchMedia('(min-width: 960px)').matches; }

  // ---------- 数据加载 ----------

  function loadQueue(reset) {
    var q = state.queue;
    var seq = ++q.seq;
    q.loading = true;
    if (reset) { q.error = null; q.moreError = null; }
    render();
    client.listCases(q.filter, reset ? null : q.nextCursor, PAGE_SIZE).then(function (b) {
      if (seq !== q.seq) return;
      q.items = reset ? b.items : (q.items || []).concat(b.items);
      q.nextCursor = typeof b.nextCursor === 'string' && b.nextCursor ? b.nextCursor : null;
      q.loading = false; q.error = null; q.moreError = null;
      render();
    }, function (e) {
      if (seq !== q.seq) return;
      q.loading = false;
      if (reset) { q.error = e; q.items = null; } else q.moreError = e;
      render();
    });
  }

  function loadCase(id) {
    var d = state.detail;
    var seq = ++d.seq;
    d.id = id; d.loading = true; d.error = null;
    if (d.case && d.case.id !== id) d.case = null;
    render();
    client.getCase(id).then(function (c) {
      if (seq !== d.seq) return;
      d.case = c; d.loading = false;
      render();
    }, function (e) {
      if (seq !== d.seq) return;
      d.loading = false; d.error = e;
      render();
    });
  }

  function loadRuns() {
    var r = state.runs;
    r.loading = true; r.error = null;
    render();
    client.listRuns().then(function (items) {
      r.items = items; r.loading = false; r.loaded = true; render();
    }, function (e) {
      r.loading = false; r.error = e; r.loaded = true; render();
    });
  }

  function onCaseUpdated(c) {
    if (state.detail.id === c.id) state.detail.case = c;
    var items = state.queue.items;
    if (items) {
      for (var i = 0; i < items.length; i++) {
        if (items[i].id === c.id) {
          items[i] = { id: c.id, question: c.question, asOf: c.asOf, scopeLabel: c.scopeLabel, revision: c.revision, status: c.status, disagreement: c.disagreement, review: c.review };
        }
      }
    }
    render();
  }

  function nextCaseId(id) {
    var items = state.queue.items || [];
    var idx = -1;
    for (var i = 0; i < items.length; i++) if (items[i].id === id) { idx = i; break; }
    for (var j = idx + 1; j < items.length; j++) {
      if (items[j].status === 'pending' || state.queue.filter === 'reviewed' || state.queue.filter === 'all') return items[j].id;
    }
    return null;
  }

  // ---------- 小组件 ----------

  var toastTimer = null;
  function toast(msg) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 4500);
  }

  var openMenu = null;
  function closeMenu() {
    if (!openMenu) return;
    openMenu.panel.hidden = true;
    openMenu.button.setAttribute('aria-expanded', 'false');
    openMenu = null;
  }
  document.addEventListener('click', function (e) {
    if (openMenu && !openMenu.wrap.contains(e.target)) closeMenu();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && openMenu) { var b = openMenu.button; closeMenu(); b.focus(); }
  });

  var menuSeq = 0;
  /** items: [{label, run, disabled, danger, checked}] | {heading} | null */
  function menuButton(label, items, opts) {
    var id = 'menu-' + (++menuSeq);
    var panel = h('div', { class: 'menu' + (opts && opts.alignLeft ? ' menu-left' : ''), role: 'menu', id: id, hidden: true });
    var btn = h('button', {
      type: 'button', class: 'btn btn-icon', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': id, 'aria-label': label, title: label
    }, '⋯');
    var wrap = h('div', { class: 'menu-wrap' }, btn, panel);
    items.filter(Boolean).forEach(function (it) {
      if (it.heading) { panel.appendChild(h('div', { class: 'menu-heading', role: 'presentation' }, it.heading)); return; }
      panel.appendChild(h('button', {
        type: 'button', role: it.checked === undefined ? 'menuitem' : 'menuitemradio',
        'aria-checked': it.checked === undefined ? null : String(!!it.checked),
        class: 'menu-item' + (it.danger ? ' danger' : '') + (it.checked ? ' checked' : ''),
        disabled: it.disabled,
        onclick: function () { closeMenu(); it.run(); }
      }, it.label));
    });
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      var wasOpen = openMenu && openMenu.panel === panel;
      closeMenu();
      if (wasOpen) return;
      panel.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      openMenu = { panel: panel, button: btn, wrap: wrap };
      var first = panel.querySelector('.menu-item:not([disabled])');
      if (first) first.focus();
    });
    return wrap;
  }

  function errorState(e, retry) {
    var offline = e && (e.kind === 'offline' || e.kind === 'timeout');
    return h('div', { class: 'state error', role: 'alert' },
      h('p', { class: 'state-title' }, offline ? '连不上审核服务' : '加载失败'),
      h('p', null, (e && e.message) || '未知错误', e && e.code ? h('span', { class: 'mono subtle' }, ' (' + e.code + ')') : null),
      offline ? h('p', { class: 'small subtle' }, source === 'api' ? '确认 Mac 上的审核服务正在运行，且本机可以访问。' : '合成离线场景，可在右上角菜单切回正常。') : null,
      h('button', { type: 'button', class: 'btn', onclick: retry }, '重试'));
  }

  function switchSource(to) {
    if (root.MBReview.hasDirty() && !window.confirm('切换数据源会丢失本页未提交的草稿，继续吗？')) return;
    var u = new URL(location.href);
    u.searchParams.set('source', to);
    allowUnload = true;
    location.href = u.toString();
  }

  function setScenario(s) {
    mock.setScenario(s);
    state.queue.items = null; state.queue.nextCursor = null;
    state.runs.loaded = false; state.runs.items = null;
    // 当前打开的题和草稿保持不动，只重载列表/指标，便于在编辑中途模拟断线
    onRoute();
    toast('合成场景：' + ({ normal: '正常', empty: '空数据', offline: '离线', error: '服务错误' })[s]);
  }

  // ---------- 视图 ----------

  function headerMenu() {
    var items = [{ heading: '数据源' },
      { label: '同源真实 API', checked: source === 'api', run: function () { if (source !== 'api') switchSource('api'); } },
      { label: '合成数据（mock）', checked: source === 'mock', run: function () { if (source !== 'mock') switchSource('mock'); } }];
    if (mock) {
      var sc = mock.getScenario();
      items.push({ heading: '合成场景' });
      [['normal', '正常'], ['empty', '空数据'], ['offline', '离线'], ['error', '服务错误']].forEach(function (p) {
        items.push({ label: p[1], checked: sc === p[0], run: function () { setScenario(p[0]); } });
      });
      items.push({
        label: mock.isConflictArmed() ? '下次提交将冲突（已开启）' : '下次提交模拟他人先改（409）',
        disabled: mock.isConflictArmed(),
        run: function () { mock.armConflict(); toast('已设置：下一次提交会先被“另一位审核者”抢先修改，返回 409。'); render(); }
      });
    }
    items.push({ heading: '列表' });
    items.push({ label: '刷新', run: function () { var r = route(); if (r.name === 'runs') loadRuns(); else { loadQueue(true); if (r.name === 'case') loadCase(r.id); } } });
    return menuButton('设置与数据源', items);
  }

  function topBar(r) {
    return h('header', { class: 'topbar' },
      h('div', { class: 'brand' },
        h('span', { class: 'brand-name' }, '记忆评测'),
        h('span', { class: 'source-badge source-' + source, title: source === 'mock' ? '浏览器内合成数据，不连任何服务' : '同源 /api/v1' },
          source === 'mock' ? '合成数据' : '本机服务')),
      h('nav', { class: 'tabs', 'aria-label': '主导航' }, navLinks(r)),
      headerMenu());
  }

  function navLinks(r) {
    var onRuns = r.name === 'runs';
    return [
      h('a', { href: '#/queue', class: 'tab' + (!onRuns ? ' active' : ''), 'aria-current': !onRuns ? 'page' : null }, '审核'),
      h('a', { href: '#/runs', class: 'tab' + (onRuns ? ' active' : ''), 'aria-current': onRuns ? 'page' : null }, '指标')
    ];
  }

  function banners() {
    var out = [];
    if (!state.online) out.push(h('div', { class: 'banner banner-warn', role: 'status' }, '设备离线：无法加载或提交。未提交的草稿只保留在本页内存中。'));
    if (mock && mock.getScenario() !== 'normal') {
      out.push(h('div', { class: 'banner banner-info', role: 'status' }, '正在模拟“' + ({ empty: '空数据', offline: '离线', error: '服务错误' })[mock.getScenario()] + '”，可在右上角菜单切回正常。'));
    }
    return out;
  }

  function queueView(r) {
    var q = state.queue;
    var sel = h('select', {
      id: 'filter', onchange: function (e) {
        q.filter = e.target.value; q.items = null; q.nextCursor = null; loadQueue(true);
      }
    }, FILTERS.map(function (f) { return h('option', { value: f.v }, f.label); }));
    sel.value = q.filter;

    var body;
    if (q.error) body = errorState(q.error, function () { loadQueue(true); });
    else if (q.items === null) body = h('p', { class: 'state', role: 'status' }, '正在加载…');
    else if (!q.items.length) {
      body = h('div', { class: 'state empty' },
        h('p', { class: 'state-title' }, ({ disagreement: '没有待处理的分歧题', pending: '没有待审题', reviewed: '还没有已审核的题', all: '没有题目' })[q.filter]),
        h('p', null, q.filter === 'disagreement' ? 'A/B 一致的题可在“全部待审”里抽查。' : '导入快照并跑完 A/B 后，题目会出现在这里。'));
    } else {
      body = h('ul', { class: 'queue-list' }, q.items.map(function (it) {
        var active = r.name === 'case' && r.id === it.id;
        return h('li', null, h('a', {
          class: 'queue-item' + (active ? ' active' : ''), href: '#/case/' + encodeURIComponent(it.id), 'aria-current': active ? 'true' : null
        },
          h('span', { class: 'qi-question' }, String(it.question || it.id)),
          h('span', { class: 'qi-meta' },
            h('span', { class: 'tag tag-' + (it.status === 'reviewed' ? 'ok' : 'muted') }, U.label(U.STATUS, it.status)),
            it.disagreement ? h('span', { class: 'tag tag-warn' }, '分歧') : null,
            root.MBReview.isDirty(it.id) ? h('span', { class: 'tag tag-draft' }, '草稿未提交') : null,
            h('span', { class: 'subtle small' }, 'asOf ' + U.fmtTime(it.asOf)))));
      }));
    }

    var foot = null;
    if (q.items && q.items.length) {
      if (q.moreError) foot = h('div', { class: 'list-foot' }, h('p', { class: 'st-bad small' }, '加载更多失败：' + q.moreError.message), h('button', { type: 'button', class: 'btn', onclick: function () { loadQueue(false); } }, '重试'));
      else if (q.nextCursor) foot = h('div', { class: 'list-foot' }, h('button', { type: 'button', class: 'btn', disabled: q.loading, onclick: function () { loadQueue(false); } }, q.loading ? '加载中…' : '加载更多'));
      else foot = h('p', { class: 'list-foot subtle small' }, '已到底 · ' + q.items.length + ' 题');
    }

    return h('section', { class: 'page queue', 'aria-labelledby': 'queue-title' },
      h('div', { class: 'queue-head' },
        h('h1', { id: 'queue-title', class: 'page-title' }, '审核队列'),
        h('label', { class: 'visually-hidden', for: 'filter' }, '筛选'),
        sel),
      body, foot);
  }

  function detailView(r) {
    var d = state.detail;
    if (r.name !== 'case') {
      return h('section', { class: 'page detail-empty' }, h('p', { class: 'state' }, '从左侧选择一道题开始审核。'));
    }
    if (d.error) {
      var e = d.error;
      return h('section', { class: 'page detail' },
        h('div', { class: 'detail-top' }, h('button', { type: 'button', class: 'btn btn-ghost back', onclick: function () { app.navigate('#/queue'); } }, '‹ 队列')),
        e.status === 404 ? h('div', { class: 'state empty' }, h('p', { class: 'state-title' }, '找不到这道题'), h('p', { class: 'mono subtle' }, r.id))
          : errorState(e, function () { loadCase(r.id); }));
    }
    if (!d.case || d.case.id !== r.id) return h('section', { class: 'page detail' }, h('p', { class: 'state', role: 'status' }, '正在加载题目…'));
    return root.MBReview.render(app, d.case);
  }

  var allowUnload = false;
  function render() {
    var r = route();
    var rootEl = document.getElementById('app');
    var keep = captureFocus();
    openMenu = null; // 旧菜单随整页重绘被移除
    var mainContent;
    if (r.name === 'runs') mainContent = root.MBRuns.render(app);
    else mainContent = h('div', { class: 'split split-' + r.name }, queueView(r), detailView(r));

    rootEl.replaceChildren(
      topBar(r),
      h('div', { class: 'banners' }, banners()),
      h('main', { id: 'main', class: 'main main-' + r.name }, mainContent),
      h('nav', { class: 'bottom-nav', 'aria-label': '主导航' }, navLinks(r)));
    restoreFocus(keep);
  }

  function captureFocus() {
    var a = document.activeElement;
    if (!a || !a.id) return null;
    return { id: a.id };
  }
  function restoreFocus(k) {
    if (!k) return;
    var el = document.getElementById(k.id);
    if (el && !el.disabled) el.focus({ preventScroll: true });
  }

  // ---------- 启动 ----------

  window.addEventListener('hashchange', onRoute);
  window.addEventListener('online', function () { state.online = true; render(); toast('已恢复网络。未提交的草稿仍需手动提交。'); });
  window.addEventListener('offline', function () { state.online = false; render(); });
  window.addEventListener('beforeunload', function (e) {
    if (!allowUnload && root.MBReview.hasDirty()) { e.preventDefault(); e.returnValue = ''; }
  });

  onRoute();
  root.MBApp = app; // 便于调试
})(window);
