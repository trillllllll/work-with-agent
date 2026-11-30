/*
 * 单题审核：A/B 判断、证据、前后文、人工审核表单、409 冲突对照。
 * 草稿只存在本模块的内存 Map 中，不写 localStorage/sessionStorage，刷新即丢失。
 */
(function (root) {
  'use strict';
  var U = root.MBUtil, h = U.h;

  /** id -> form */
  var drafts = new Map();

  function cloneGroups(g) { return (g || []).map(function (x) { return x.slice(); }); }

  function initForm(c) {
    var r = c.review;
    return {
      baseRevision: c.revision,
      decision: r ? r.decision : '',
      groups: r ? cloneGroups(r.goldEvidenceGroups) : [],
      note: r ? (r.note || '') : '',
      dirty: false,
      requestId: null,
      phase: 'idle', // idle | submitting | failed | conflict
      error: null,
      conflict: null,
      savedRevision: null
    };
  }

  function formFor(c) {
    var f = drafts.get(c.id);
    if (!f || (!f.dirty && f.phase !== 'conflict' && f.phase !== 'submitting' && f.baseRevision !== c.revision)) {
      var saved = f ? f.savedRevision : null;
      f = initForm(c);
      if (saved === c.revision) f.savedRevision = saved;
      drafts.set(c.id, f);
    }
    return f;
  }

  function touch(f) {
    f.dirty = true;
    f.requestId = null; // 内容变了，下一次提交是新请求
    f.savedRevision = null;
    if (f.phase === 'failed') { f.phase = 'idle'; f.error = null; }
    if (f.error && f.error.kind === 'validation') f.error = null;
  }

  function hasDirty() {
    var any = false;
    drafts.forEach(function (f) { if (f.dirty) any = true; });
    return any;
  }
  function isDirty(id) { var f = drafts.get(id); return !!(f && f.dirty); }

  function groupIndex(f, evId) {
    for (var i = 0; i < f.groups.length; i++) if (f.groups[i].indexOf(evId) >= 0) return i;
    return -1;
  }

  function assign(f, evId, target) {
    f.groups = f.groups.map(function (g) { return g.filter(function (x) { return x !== evId; }); });
    if (target === 'new') f.groups.push([evId]);
    else if (target !== 'none') {
      var i = parseInt(target, 10);
      if (f.groups[i]) f.groups[i].push(evId);
    }
    f.groups = f.groups.filter(function (g) { return g.length > 0; });
  }

  function evidenceMap(c) {
    var m = {};
    (c.evidence || []).forEach(function (e) { m[e.id] = e; });
    return m;
  }

  function badGoldIds(f, c) {
    var m = evidenceMap(c), bad = [];
    f.groups.forEach(function (g) {
      g.forEach(function (id) {
        var e = m[id];
        if (!e || !U.eligibility(e, c.asOf).ok) bad.push(id);
      });
    });
    return bad;
  }

  function validate(f, c) {
    if (!f.decision) return '请选择审核结论。';
    if (f.decision === 'answerable') {
      if (!f.groups.length) return '可回答时至少选择一组金证据。';
      var bad = badGoldIds(f, c);
      if (bad.length) return '金证据中有不可作答的证据：' + bad.join('、') + '，请移除。';
    }
    return null;
  }

  // ---------- 动作 ----------

  function submit(app, c) {
    var f = formFor(c);
    var msg = validate(f, c);
    if (msg) { f.error = { kind: 'validation', message: msg }; app.render(); return; }
    if (!f.requestId) f.requestId = U.uuid();
    f.phase = 'submitting';
    f.error = null;
    app.render();
    var id = c.id;
    var payload = {
      expectedRevision: f.baseRevision,
      requestId: f.requestId,
      decision: f.decision,
      goldEvidenceGroups: f.decision === 'answerable' ? cloneGroups(f.groups) : [],
      note: f.note
    };
    app.client.putReview(id, payload).then(function (saved) {
      var nf = initForm(saved);
      nf.savedRevision = saved.revision;
      drafts.set(id, nf);
      app.onCaseUpdated(saved);
      app.toast('已提交，当前版本 rev ' + saved.revision);
    }, function (e) {
      var cur = drafts.get(id);
      if (!cur) return;
      if (e.kind === 'conflict') {
        cur.phase = 'conflict';
        cur.conflict = e.current;
        cur.error = null;
        app.onCaseUpdated(e.current);
      } else {
        cur.phase = 'failed';
        cur.error = { kind: e.kind || 'unknown', message: e.message || String(e), code: e.code };
        app.render();
      }
    });
  }

  function keepDraftOnLatest(app, c) {
    var f = drafts.get(c.id);
    if (!f || !f.conflict) return;
    var latest = f.conflict;
    f.baseRevision = latest.revision;
    f.conflict = null;
    f.phase = 'idle';
    f.requestId = null;
    f.dirty = true;
    var before = f.groups.reduce(function (n, g) { return n + g.length; }, 0);
    var m = evidenceMap(latest);
    f.groups = f.groups.map(function (g) {
      return g.filter(function (id) { return m[id] && U.eligibility(m[id], latest.asOf).ok; });
    }).filter(function (g) { return g.length; });
    var after = f.groups.reduce(function (n, g) { return n + g.length; }, 0);
    app.render();
    app.toast(before !== after
      ? '已基于 rev ' + latest.revision + ' 继续编辑；移除了 ' + (before - after) + ' 条在最新版本中不可用的证据。确认后请手动提交。'
      : '已基于 rev ' + latest.revision + ' 继续编辑。确认后请手动提交。');
  }

  function takeLatest(app, c) {
    var f = drafts.get(c.id);
    var latest = (f && f.conflict) || c;
    drafts.set(c.id, initForm(latest));
    app.render();
    app.toast('已放弃本机草稿，显示 rev ' + latest.revision + '。');
  }

  function discard(app, c) {
    drafts.set(c.id, initForm(c));
    app.render();
    app.toast('草稿已放弃。');
  }

  function prefill(app, c, which) {
    var f = formFor(c);
    var lab = c.labels && c.labels[which];
    if (!lab) return;
    var m = evidenceMap(c), skipped = 0;
    var ids = (lab.evidenceIds || []).filter(function (id) {
      var ok = m[id] && U.eligibility(m[id], c.asOf).ok;
      if (!ok) skipped++;
      return ok;
    });
    touch(f);
    f.groups = ids.map(function (id) { return [id]; });
    if (ids.length) f.decision = 'answerable';
    app.render();
    var name = which === 'a' ? 'A' : 'B';
    app.toast(ids.length
      ? '已用 ' + name + ' 的 ' + ids.length + ' 条证据填入，每条单独成组，请按需合并。' + (skipped ? '跳过 ' + skipped + ' 条不可作答的证据。' : '')
      : name + ' 没有可作答的证据可填入。' + (skipped ? '（' + skipped + ' 条晚于 asOf 或不可用）' : ''));
  }

  // ---------- 渲染 ----------

  function verdictTag(v) {
    return h('span', { class: 'tag tag-verdict-' + (v || 'none') }, U.label(U.VERDICT, v));
  }

  function evChip(id, c) {
    var e = evidenceMap(c)[id];
    var ok = e && U.eligibility(e, c.asOf).ok;
    return h('span', { class: 'chip mono' + (ok ? '' : ' chip-bad'), title: e ? (ok ? '' : U.eligibility(e, c.asOf).reason) : '证据不在本题候选中' },
      id, ok ? null : (e ? ' · 晚于 asOf/不可用' : ' · 未知'));
  }

  function labelCard(c, which, other) {
    var lab = (c.labels && c.labels[which]) || { verdict: null, evidenceIds: [], reason: '' };
    var o = (c.labels && c.labels[other]) || {};
    var diffVerdict = o.verdict !== undefined && o.verdict !== lab.verdict;
    var diffEv = !U.sameSet(lab.evidenceIds, o.evidenceIds);
    return h('article', { class: 'card label-card' },
      h('div', { class: 'card-head' },
        h('h3', null, which === 'a' ? 'A · 只见问题和候选' : 'B · 另见前后文'),
        verdictTag(lab.verdict)),
      h('div', { class: 'kv' + (diffVerdict ? ' is-diff' : '') }, h('span', { class: 'k' }, '结论'), h('span', null, U.label(U.VERDICT, lab.verdict), diffVerdict ? h('span', { class: 'diff-mark' }, ' 不同') : null)),
      h('div', { class: 'kv' + (diffEv ? ' is-diff' : '') }, h('span', { class: 'k' }, '证据'),
        h('span', { class: 'chips' }, (lab.evidenceIds || []).length ? lab.evidenceIds.map(function (id) { return evChip(id, c); }) : '无',
          diffEv ? h('span', { class: 'diff-mark' }, ' 不同') : null)),
      h('p', { class: 'reason' }, lab.reason || '（无理由）'));
  }

  function evidenceItem(app, c, f, e, idx) {
    var el = U.eligibility(e, c.asOf);
    var gi = groupIndex(f, e.id);
    var cited = [];
    if (c.labels && c.labels.a && (c.labels.a.evidenceIds || []).indexOf(e.id) >= 0) cited.push('A');
    if (c.labels && c.labels.b && (c.labels.b.evidenceIds || []).indexOf(e.id) >= 0) cited.push('B');
    var answerable = f.decision === 'answerable';
    var locked = f.phase === 'submitting' || f.phase === 'conflict';

    var control;
    if (!el.ok) {
      control = h('p', { class: 'ev-blocked' }, '不能作为答案：' + el.reason);
    } else {
      var selId = 'ev-sel-' + idx;
      var sel = h('select', {
        id: selId,
        disabled: !answerable || locked,
        onchange: function (ev) { touch(f); assign(f, e.id, ev.target.value); app.render(); }
      });
      sel.appendChild(h('option', { value: 'none', selected: gi < 0 }, '不作为金证据'));
      f.groups.forEach(function (g, i) {
        sel.appendChild(h('option', { value: String(i), selected: gi === i }, '组 ' + (i + 1) + (gi === i ? '' : '（加入）')));
      });
      if (!(gi >= 0 && f.groups[gi].length === 1)) sel.appendChild(h('option', { value: 'new' }, '新建组 ' + (f.groups.length + 1)));
      sel.value = gi >= 0 ? String(gi) : 'none';
      control = h('div', { class: 'ev-control' },
        h('label', { for: selId }, '金证据'),
        sel,
        !answerable ? h('span', { class: 'subtle small' }, '选“可回答”后可选') : null);
    }

    return h('li', { class: 'ev' + (el.ok ? '' : ' ev-ineligible') + (gi >= 0 ? ' ev-gold' : '') },
      h('div', { class: 'ev-head' },
        h('span', { class: 'mono' }, e.id),
        h('span', { class: 'subtle small' }, U.fmtTime(e.occurredAt)),
        el.ok ? null : h('span', { class: 'tag tag-bad' }, '晚于 asOf'),
        gi >= 0 ? h('span', { class: 'tag tag-ok' }, '组 ' + (gi + 1)) : null,
        cited.length ? h('span', { class: 'tag tag-muted' }, cited.join('/') + ' 引用') : null),
      h('p', { class: 'ev-text' }, String(e.text == null ? '' : e.text)),
      control);
  }

  function reviewSummary(r) {
    if (!r) return h('p', { class: 'subtle' }, '尚无人工审核。');
    return h('div', { class: 'review-summary' },
      h('div', { class: 'kv' }, h('span', { class: 'k' }, '结论'), h('span', null, U.label(U.DECISION, r.decision))),
      h('div', { class: 'kv' }, h('span', { class: 'k' }, '金证据'),
        h('span', null, r.goldEvidenceGroups && r.goldEvidenceGroups.length
          ? r.goldEvidenceGroups.map(function (g, i) { return h('span', { class: 'group-line' }, '组 ' + (i + 1) + '：' + g.join(' / ')); })
          : '无')),
      h('div', { class: 'kv' }, h('span', { class: 'k' }, '备注'), h('span', { class: 'pre' }, r.note || '无')),
      r.reviewedAt ? h('div', { class: 'kv' }, h('span', { class: 'k' }, '时间'), h('span', null, U.fmtTime(r.reviewedAt))) : null);
  }

  function conflictPanel(app, c, f) {
    var latest = f.conflict;
    var mine = { decision: f.decision, goldEvidenceGroups: f.decision === 'answerable' ? f.groups : [], note: f.note };
    return h('section', { class: 'conflict', role: 'alert', 'aria-labelledby': 'conflict-title' },
      h('h3', { id: 'conflict-title' }, '版本冲突：别人已先提交'),
      h('p', { class: 'small' }, '你的草稿基于 rev ' + f.baseRevision + '，服务器已是 rev ' + latest.revision + '。草稿没有保存，也不会自动重发。'),
      h('div', { class: 'compare' },
        h('div', { class: 'card compare-col' }, h('h4', null, '服务器最新 · rev ' + latest.revision), reviewSummary(latest.review)),
        h('div', { class: 'card compare-col mine' }, h('h4', null, '本机草稿 · 未保存'), reviewSummary(mine))),
      h('div', { class: 'conflict-actions' },
        h('button', { type: 'button', class: 'btn btn-primary', onclick: function () { keepDraftOnLatest(app, c); } }, '保留草稿，基于最新版本修改'),
        h('button', { type: 'button', class: 'btn', onclick: function () { takeLatest(app, c); } }, '放弃草稿，用最新版本')));
  }

  function statusText(c, f) {
    if (f.phase === 'submitting') return { cls: 'muted', text: '提交中…' };
    if (f.phase === 'conflict') return { cls: 'warn', text: '版本冲突：先在上方选择处理方式。' };
    if (f.error) {
      var tail = f.error.kind === 'validation' ? '' : ' 草稿仍在本页内存中，未保存。';
      return { cls: 'bad', text: (f.error.kind === 'validation' ? '' : '未提交：') + f.error.message + tail };
    }
    if (f.dirty) return { cls: 'warn', text: '草稿未保存，只在本页内存中，刷新会丢失。' };
    if (f.savedRevision === c.revision) return { cls: 'ok', text: '已保存 · rev ' + c.revision };
    if (c.status === 'reviewed') return { cls: 'muted', text: '已审核 · rev ' + c.revision + '；修改后可再次提交。' };
    return { cls: 'muted', text: '尚未人工审核 · rev ' + c.revision };
  }

  function actionBar(app, c, f) {
    var st = statusText(c, f);
    var next = app.nextCaseId(c.id);
    var primary;
    if (f.phase === 'failed' && f.requestId) {
      primary = h('button', { type: 'button', class: 'btn btn-primary', onclick: function () { submit(app, c); } }, '重试提交');
    } else if (!f.dirty && f.savedRevision === c.revision && next) {
      primary = h('button', { type: 'button', class: 'btn btn-primary', onclick: function () { app.navigate('#/case/' + encodeURIComponent(next)); } }, '下一题');
    } else {
      primary = h('button', {
        type: 'button', class: 'btn btn-primary',
        disabled: f.phase === 'submitting' || f.phase === 'conflict' || (!f.dirty && c.status === 'reviewed'),
        onclick: function () { submit(app, c); }
      }, f.phase === 'submitting' ? '提交中…' : '提交审核');
    }
    var busy = f.phase === 'submitting' || f.phase === 'conflict';
    var more = app.menuButton('更多操作', [
      { label: '用 A 的证据填入', disabled: busy, run: function () { prefill(app, c, 'a'); } },
      { label: '用 B 的证据填入', disabled: busy, run: function () { prefill(app, c, 'b'); } },
      { label: '放弃草稿', disabled: !f.dirty || busy, danger: true, run: function () { discard(app, c); } },
      next ? { label: '跳到下一题', run: function () { app.navigate('#/case/' + encodeURIComponent(next)); } } : null
    ]);
    return h('div', { class: 'action-bar', id: 'review-actions' },
      h('p', { class: 'action-status st-' + st.cls, role: 'status', 'aria-live': 'polite' }, st.text),
      h('div', { class: 'action-buttons' }, more, primary));
  }

  function refreshActionBar(app, c, f) {
    var old = document.getElementById('review-actions');
    if (old) old.replaceWith(actionBar(app, c, f));
  }

  function form(app, c, f) {
    var locked = f.phase === 'submitting' || f.phase === 'conflict';
    var radios = h('div', { class: 'segmented', role: 'radiogroup', 'aria-labelledby': 'decision-label' });
    ['answerable', 'unanswerable', 'needs_clarification'].forEach(function (d) {
      var id = 'dec-' + d;
      radios.appendChild(h('label', { class: 'seg', for: id },
        h('input', {
          type: 'radio', name: 'decision', id: id, value: d, checked: f.decision === d, disabled: locked,
          onchange: function () { touch(f); f.decision = d; app.render(); }
        }),
        h('span', null, U.label(U.DECISION, d))));
    });

    var groupsInfo;
    if (f.decision !== 'answerable') {
      groupsInfo = h('p', { class: 'subtle small' }, f.groups.length
        ? '当前结论不提交金证据；已选的 ' + f.groups.length + ' 组会保留在草稿里，改回“可回答”即可恢复。'
        : '只有“可回答”需要金证据。');
    } else if (!f.groups.length) {
      groupsInfo = h('p', { class: 'subtle small' }, '在上方证据里选择“新建组”。同一组是同一必需事实的等价证据，任找到一个即可；不同组都必须找到。');
    } else {
      groupsInfo = h('ol', { class: 'groups' }, f.groups.map(function (g, i) {
        return h('li', null, h('span', { class: 'k' }, '组 ' + (i + 1)), h('span', { class: 'chips' }, g.map(function (id) { return evChip(id, c); })),
          g.length > 1 ? h('span', { class: 'subtle small' }, '（等价，任一即可）') : null);
      }));
    }

    var note = h('textarea', {
      id: 'review-note', rows: '3', maxlength: '2000', disabled: locked,
      placeholder: '可选：说明判断依据'
    });
    note.value = f.note;
    note.addEventListener('input', function () {
      var wasDirty = f.dirty, hadErr = !!f.error;
      f.note = note.value;
      touch(f);
      // 不整页重绘，避免打断输入法；只刷新底部状态条
      if (!wasDirty || hadErr) refreshActionBar(app, c, f);
    });

    return h('section', { class: 'review-form', 'aria-labelledby': 'form-title' },
      h('h2', { id: 'form-title', class: 'section-title' }, '人工审核'),
      f.phase === 'conflict' ? conflictPanel(app, c, f) : null,
      c.review && f.phase !== 'conflict' ? h('details', { class: 'card current-review' },
        h('summary', null, '当前已保存的审核 · rev ' + c.revision), reviewSummary(c.review)) : null,
      h('div', { class: 'field' }, h('span', { id: 'decision-label', class: 'field-label' }, '结论'), radios),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '金证据组'), groupsInfo),
      h('div', { class: 'field' }, h('label', { class: 'field-label', for: 'review-note' }, '备注'), note));
  }

  function render(app, c) {
    var f = formFor(c);
    var before = (c.context || []).filter(function (x) { return x.phase === 'before'; });
    var after = (c.context || []).filter(function (x) { return x.phase === 'after'; });
    var ev = c.evidence || [];
    var lateCount = ev.filter(function (e) { return !U.eligibility(e, c.asOf).ok; }).length;

    var page = h('section', { class: 'page detail', 'aria-labelledby': 'case-q' },
      h('div', { class: 'detail-top' },
        h('button', { type: 'button', class: 'btn btn-ghost back', onclick: function () { app.navigate('#/queue'); } }, '‹ 队列'),
        h('span', { class: 'mono subtle' }, c.id)),
      h('header', { class: 'case-head' },
        h('h1', { id: 'case-q', class: 'question' }, String(c.question || '')),
        h('div', { class: 'case-meta' },
          h('span', null, 'asOf ', h('strong', null, U.fmtTime(c.asOf))),
          h('span', null, String(c.scopeLabel || '')),
          h('span', { class: 'tag tag-' + (c.status === 'reviewed' ? 'ok' : 'muted') }, U.label(U.STATUS, c.status)),
          c.disagreement ? h('span', { class: 'tag tag-warn' }, 'A/B 分歧') : null,
          h('span', { class: 'subtle' }, 'rev ' + c.revision))),

      h('section', { 'aria-labelledby': 'ab-title' },
        h('h2', { id: 'ab-title', class: 'section-title' }, 'A / B 判断'),
        h('p', { class: 'subtle small' }, '模型判断仅供参考，不会覆盖人工审核。'),
        h('div', { class: 'ab-grid' }, labelCard(c, 'a', 'b'), labelCard(c, 'b', 'a'))),

      h('section', { 'aria-labelledby': 'ev-title' },
        h('h2', { id: 'ev-title', class: 'section-title' }, '候选证据（' + ev.length + '）'),
        lateCount ? h('p', { class: 'note-warn small' }, lateCount + ' 条晚于 asOf 或不可用：可用于理解意图，不能作为答案。') : null,
        ev.length ? h('ol', { class: 'ev-list' }, ev.map(function (e, i) { return evidenceItem(app, c, f, e, i); }))
          : h('p', { class: 'state' }, '这道题没有候选证据。若确实无法回答，可选“不可回答”。')),

      h('details', { class: 'card context', open: (before.length + after.length) <= 4 },
        h('summary', null, '前后文（前 ' + before.length + ' · 后 ' + after.length + '）'),
        before.length ? h('div', null, h('h3', { class: 'ctx-label' }, '提问前'), h('ul', { class: 'ctx-list' }, before.map(function (x) { return h('li', null, String(x.text || '')); }))) : null,
        after.length ? h('div', { class: 'ctx-after' }, h('h3', { class: 'ctx-label' }, '提问后 · 只用于理解意图，当时不可用'),
          h('ul', { class: 'ctx-list' }, after.map(function (x) { return h('li', null, String(x.text || '')); }))) : null,
        !before.length && !after.length ? h('p', { class: 'subtle' }, '无前后文。') : null),

      form(app, c, f),
      actionBar(app, c, f));
    return page;
  }

  root.MBReview = { render: render, hasDirty: hasDirty, isDirty: isDirty };
})(window);
