/* Notvorrat – Oberfläche und Speicher (IndexedDB). Fachlogik liegt in core.js. */
(function () {
  'use strict';
  var C = window.Core;
  var APP_VERSION = '0.1.0';
  function t(k, p) { return C.t(k, p); }

  /* ================= Speicher: IndexedDB ================= */
  var Store = {
    db: null,
    open: function (name) {
      var self = this;
      return new Promise(function (resolve, reject) {
        var req = indexedDB.open(name || 'notvorrat', 1);
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains('ops')) db.createObjectStore('ops', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        };
        req.onsuccess = function () { self.db = req.result; resolve(self); };
        req.onerror = function () { reject(req.error); };
        req.onblocked = function () { reject(new Error('blocked')); };
      });
    },
    // Führt fn(stores) in EINER Transaktion aus; Promise erfüllt sich erst bei "complete".
    tx: function (mode, fn) {
      var db = this.db;
      return new Promise(function (resolve, reject) {
        var tr = db.transaction(['ops', 'meta'], mode), out;
        tr.oncomplete = function () { resolve(out); };
        tr.onerror = function () { reject(tr.error); };
        tr.onabort = function () { reject(tr.error || new Error('abort')); };
        try { out = fn({ ops: tr.objectStore('ops'), meta: tr.objectStore('meta') }, tr); }
        catch (e) { try { tr.abort(); } catch (x) { /* schon beendet */ } reject(e); }
      });
    },
    allOps: function () {
      var res = [];
      return this.tx('readonly', function (s) { s.ops.getAll().onsuccess = function (e) { res.push.apply(res, e.target.result); }; }).then(function () { return res; });
    },
    getMeta: function () {
      var m = {};
      return this.tx('readonly', function (s) {
        var c = s.meta.openCursor();
        c.onsuccess = function () { var cur = c.result; if (cur) { m[cur.key] = cur.value; cur.continue(); } };
      }).then(function () { return m; });
    },
    setMeta: function (patch) {
      return this.tx('readwrite', function (s) { Object.keys(patch).forEach(function (k) { s.meta.put(patch[k], k); }); });
    },
    addOps: function (list, metaPatch) {
      return this.tx('readwrite', function (s) {
        list.forEach(function (op) { s.ops.put(op); });
        if (metaPatch) Object.keys(metaPatch).forEach(function (k) { s.meta.put(metaPatch[k], k); });
      });
    },
    replaceAll: function (list, metaPatch) {
      return this.tx('readwrite', function (s) {
        s.ops.clear();
        list.forEach(function (op) { s.ops.put(op); });
        if (metaPatch) Object.keys(metaPatch).forEach(function (k) { s.meta.put(metaPatch[k], k); });
      });
    },
    clearAll: function () {
      return this.tx('readwrite', function (s) { s.ops.clear(); s.meta.clear(); });
    }
  };
  window.NVStore = Store;

  var root = document.getElementById('app');
  if (!root) return; // z. B. in tests.html: nur Store bereitstellen

  /* ================= Zustand ================= */
  var ops = [], state = null, meta = {}, device = null;
  var ui = { search: '', loc: '' };

  function rand() {
    var a = new Uint8Array(6); crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function newDeviceId() { return 'G' + rand().slice(0, 8).toUpperCase(); }
  function maxTs() { return ops.reduce(function (m, o) { return Math.max(m, o.ts); }, 0); }
  function ctx(dev) {
    var last = maxTs();
    return { device: dev || device, rand: rand, now: function () { last = Math.max(Date.now(), last + 1); return last; } };
  }
  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function recompute() { state = C.computeState(ops); }
  function nid(p) { return p + rand(); }

  function commit(newOps, okMsg) {
    return Store.addOps(newOps).then(function () {
      ops = ops.concat(newOps); recompute(); render(); if (okMsg) toast(okMsg);
      return true;
    }).catch(function (e) { console.error(e); toast(t('ie_storage'), true); return false; });
  }
  function mk(type, data) { return C.makeOp(type, data, ctx()); }
  function mkMany(list) { var c = ctx(); return list.map(function (x) { return C.makeOp(x[0], x[1], c); }); }

  /* ================= Hilfen ================= */
  var nf = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 3 });
  var nf1 = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  function num(n) { return nf.format(n); }
  function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmtDate(iso) { if (!iso) return ''; var p = iso.split('-'); return p[2] + '.' + p[1] + '.' + p[0]; }
  function fmtDateTime(ts) { return new Date(ts).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }); }
  function F(e, k, d) { return C.field(e, k, d); }
  function daysText(d) { var v = C.floor1(d); return v === 1 ? t('day1') : t('days', { n: nf1.format(v) }); }
  function locName(lid) { var l = lid && state.locations[lid]; return l && !l.deleted ? F(l, 'name', '') : ''; }
  function activeSorted(map) { return C.active(map).sort(function (a, b) { return F(a, 'name', '').localeCompare(F(b, 'name', ''), 'de'); }); }

  function toast(msg, err) {
    var el = document.getElementById('toast');
    el.textContent = msg; el.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(function () { el.className = 'toast'; }, 3500);
  }

  /* ================= Dialoge ================= */
  var dlg, dlgResolve = null, dlgOpener = null;
  function field(o) {
    var id = 'f_' + o.name, hint = o.hint ? '<p class="hint" id="' + id + '_h">' + esc(o.hint) + '</p>' : '';
    var desc = 'aria-describedby="' + id + '_e' + (o.hint ? ' ' + id + '_h' : '') + '"';
    var input;
    if (o.type === 'select') {
      input = '<select id="' + id + '" name="' + o.name + '" ' + desc + '>' + o.options.map(function (op) {
        return '<option value="' + esc(op[0]) + '"' + (String(op[0]) === String(o.value === null || o.value === undefined ? '' : o.value) ? ' selected' : '') + '>' + esc(op[1]) + '</option>';
      }).join('') + '</select>';
    } else if (o.type === 'checkbox') {
      return '<div class="field check"><input type="checkbox" id="' + id + '" name="' + o.name + '"' + (o.value ? ' checked' : '') + '> <label for="' + id + '">' + esc(o.label) + '</label></div>';
    } else if (o.type === 'textarea') {
      input = '<textarea id="' + id + '" name="' + o.name + '" rows="2" ' + desc + '>' + esc(o.value) + '</textarea>';
    } else {
      var type = o.type || 'text';
      var attrs = type === 'num' ? 'type="text" inputmode="decimal" autocomplete="off"' : type === 'int' ? 'type="text" inputmode="numeric" autocomplete="off"' : 'type="' + type + '"';
      input = '<input ' + attrs + ' id="' + id + '" name="' + o.name + '" value="' + esc(o.value === null || o.value === undefined ? '' : o.value) + '"' +
        (o.required ? ' required aria-required="true"' : '') + (o.list ? ' list="' + o.list + '"' : '') + (o.autofocus ? ' autofocus' : '') + ' ' + desc + '>';
    }
    return '<div class="field"><label for="' + id + '">' + esc(o.label) + (o.required ? ' <span aria-hidden="true">*</span>' : '') + '</label>' + input + hint +
      '<p class="err" id="' + id + '_e" aria-live="polite"></p></div>';
  }
  function datalist(id, values) { return '<datalist id="' + id + '">' + values.map(function (v) { return '<option value="' + esc(v) + '">'; }).join('') + '</datalist>'; }

  /* openDialog: onSubmit(form) liefert {fehlerobjekt} oder Promise/true zum Schließen */
  function openDialog(o) {
    dlgOpener = document.activeElement;
    dlg.innerHTML = '<form method="dialog" novalidate><h2 id="dlg_t">' + esc(o.title) + '</h2><div class="dlg-body">' + o.body + '</div>' +
      '<div class="dlg-actions"><button type="button" class="btn" data-dlg="cancel">' + esc(o.cancelLabel || t('cancel')) + '</button>' +
      (o.submitLabel !== null ? '<button type="submit" class="btn ' + (o.danger ? 'danger' : 'primary') + '">' + esc(o.submitLabel || t('save')) + '</button>' : '') + '</div></form>';
    dlg.setAttribute('aria-labelledby', 'dlg_t');
    var form = dlg.querySelector('form');
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      form.querySelectorAll('.err').forEach(function (e) { e.textContent = ''; });
      form.querySelectorAll('[aria-invalid]').forEach(function (e) { e.removeAttribute('aria-invalid'); });
      var res = o.onSubmit ? o.onSubmit(form) : true;
      Promise.resolve(res).then(function (r) {
        if (r && typeof r === 'object') {
          var first = null;
          Object.keys(r).forEach(function (k) {
            var e = form.querySelector('#f_' + k + '_e'), inp = form.querySelector('#f_' + k);
            if (e) e.textContent = r[k];
            if (inp) { inp.setAttribute('aria-invalid', 'true'); if (!first) first = inp; }
          });
          if (first) first.focus();
          return;
        }
        if (r !== false) closeDialog(true);
      });
    });
    dlg.querySelector('[data-dlg=cancel]').addEventListener('click', function () { closeDialog(false); });
    if (o.onInit) o.onInit(form);
    dlg.showModal();
    var af = dlg.querySelector('[autofocus]') || dlg.querySelector('input,select,textarea,button[type=submit]');
    if (af) af.focus();
    return new Promise(function (res) { dlgResolve = res; });
  }
  function closeDialog(val) {
    if (dlg.open) dlg.close();
    var r = dlgResolve; dlgResolve = null;
    if (dlgOpener && document.contains(dlgOpener)) dlgOpener.focus();
    if (r) r(val);
  }
  function confirmDialog(text, label, danger) {
    return openDialog({ title: t('confirm'), body: '<p>' + esc(text) + '</p>', submitLabel: label || t('confirm'), danger: danger });
  }
  function val(form, name) { var e = form.elements[name]; return e ? (e.type === 'checkbox' ? e.checked : e.value.trim()) : null; }
  function optNum(form, name, errs, positive) {
    var n = C.parseNumber(val(form, name));
    if (n === null) return null;
    if (isNaN(n) || n < 0 || (positive && n === 0)) { errs[name] = positive ? t('err_positive') : t('err_number'); return undefined; }
    return n;
  }
  function optInt(form, name, errs, min, max) {
    var s = val(form, name);
    if (s === '') return null;
    var n = Number(s);
    if (!/^\d+$/.test(s) || n < min || n > max) { errs[name] = t('err_integer') + ' (' + min + '–' + max + ')'; return undefined; }
    return n;
  }
  function hasErr(e) { return Object.keys(e).length ? e : null; }

  /* ================= Routing / Rahmen ================= */
  var ROUTES = { overview: 'nav_overview', stock: 'nav_stock', shop: 'nav_shop', household: 'nav_household', more: 'nav_more' };
  function route() { var h = location.hash.replace(/^#\/?/, '').split('/'); return { name: h[0] || 'overview', arg: h[1] ? decodeURIComponent(h[1]) : null }; }

  function renderNav(active) {
    var nav = document.getElementById('nav');
    var icons = { overview: '◎', stock: '▤', shop: '☐', household: '☺', more: '⋯' };
    var navActive = { item: 'stock', locations: 'more', settings: 'more' }[active] || active;
    nav.innerHTML = Object.keys(ROUTES).map(function (r) {
      return '<a href="#/' + r + '"' + (r === navActive ? ' aria-current="page"' : '') + '><span class="ic" aria-hidden="true">' + icons[r] + '</span><span>' + esc(t(ROUTES[r])) + '</span></a>';
    }).join('');
  }

  var lastRoute = '';
  function render() {
    if (!state) return;
    var r = route(), view = document.getElementById('view'), html;
    switch (r.name) {
      case 'stock': html = vStock(); break;
      case 'item': html = vItem(r.arg); break;
      case 'shop': html = vShop(); break;
      case 'household': html = vHousehold(); break;
      case 'more': html = vMore(); break;
      case 'locations': html = vLocations(); break;
      case 'settings': html = vSettings(); break;
      default: html = vOverview();
    }
    var keepFocusId = document.activeElement && document.activeElement.id && view.contains(document.activeElement) ? document.activeElement.id : null;
    view.innerHTML = html;
    renderNav(r.name);
    var key = r.name + '/' + (r.arg || '');
    if (key !== lastRoute) { lastRoute = key; var h = view.querySelector('h1'); if (h) h.focus({ preventScroll: false }); window.scrollTo(0, 0); }
    else if (keepFocusId) { var el = document.getElementById(keepFocusId); if (el) el.focus(); }
    if (r.name === 'stock') bindStock();
  }

  /* ================= Ansichten ================= */
  function badge(cls, text) { return '<span class="badge ' + cls + '">' + esc(text) + '</span>'; }
  function statusBadges(it) {
    var s = C.itemStatus(it, state.settings, today()), b = [];
    if (s.conflict) b.push(badge('b-conflict', t('st_conflict')));
    if (s.expired) b.push(badge('b-bad', t('st_expired')));
    if (s.expiringSoon) b.push(badge('b-warn', t('st_expiring')));
    if (s.belowMin) b.push(badge('b-warn', t('st_belowMin')));
    if (s.empty && !s.conflict) b.push(badge('b-muted', t('st_empty')));
    return b.join(' ');
  }

  function reachCard(r) {
    var title = t(r.dim === 'kcal' ? 'reach_kcal' : 'reach_liter'), unit = r.dim === 'kcal' ? 'kcal' : 'l', main, sub = [], cls = '';
    if (r.status === 'not_ratable') {
      main = '<span class="big na">' + esc(t('not_ratable')) + '</span>';
      sub.push(esc(t('reason_' + r.reason, { names: r.missingPersons.join(', ') })));
      cls = 'na';
    } else {
      main = '<span class="big">' + (r.lowerBound ? '<small>' + esc(t('lower_bound')) + '</small> ' : '') + esc(daysText(r.days)) + '</span>' +
        (r.lowerBound ? ' ' + badge('b-warn', t('lower_bound_note')) : '');
      sub.push(esc(t('need_per_day', { need: num(r.need) + ' ' + unit })) + ' · ' + esc(t('supply_total', { supply: num(r.supply) + ' ' + unit })));
      if (r.target !== null) {
        var ts = r.meetsTarget === true ? 'target_met' : r.meetsTarget === false ? 'target_missed' : 'target_unknown';
        sub.push(esc(t('target', { n: r.target })) + ' – ' + esc(t(ts)));
        cls = r.meetsTarget === true ? 'good' : r.meetsTarget === false ? 'bad' : 'open';
      } else sub.push(esc(t('target_unset')));
    }
    if (r.unrated.length) sub.push(esc(t('unrated_items', { names: r.unrated.join(', ') })));
    if (r.conflicts.length) sub.push(esc(t('conflict_items', { names: r.conflicts.join(', ') })));
    if (r.excludedExpired.length) sub.push(esc(t('expired_excluded', { names: r.excludedExpired.join(', ') })));
    return '<section class="card reach ' + cls + '" aria-label="' + esc(t('reach_title') + ' ' + title) + '"><h2>' + esc(title) + '</h2><p>' + main + '</p><ul class="sub">' +
      sub.map(function (s) { return '<li>' + s + '</li>'; }).join('') + '</ul></section>';
  }

  function warningText(w) {
    if (w.kind === 'conflict') return t('w_conflict');
    if (w.kind === 'expired') return w.days === 0 ? t('w_expired0') : t('w_expired', { n: -w.days });
    if (w.kind === 'expiring') return w.days === 0 ? t('w_expiring0') : t('w_expiring', { n: w.days });
    return t('w_belowMin', { qty: num(w.qty), min: num(w.min) });
  }

  function backupBanner() {
    if (!ops.length) return '';
    var last = meta.lastExport, days = last ? Math.floor((Date.now() - last) / 86400000) : null;
    if (last && days < state.settings.backupReminderDays) return '';
    var msg = last ? t('backup_hint', { when: fmtDateTime(last) }) : t('backup_never');
    return '<div class="banner" role="status"><p>' + esc(msg) + '</p><button class="btn primary" data-act="export">' + esc(t('backup_now')) + '</button></div>';
  }

  function vOverview() {
    var r = C.reach(state, today()), w = C.warnings(state, today());
    return '<h1 tabindex="-1">' + esc(t('nav_overview')) + '</h1>' + backupBanner() +
      '<h2 class="sr-only">' + esc(t('reach_title')) + '</h2>' + reachCard(r.kcal) + reachCard(r.liter) +
      '<section class="card"><h2>' + esc(t('warnings_title')) + ' <span class="count">' + w.length + '</span></h2>' +
      (w.length ? '<ul class="list">' + w.map(function (x) {
        var cls = x.kind === 'conflict' ? 'b-conflict' : x.kind === 'expired' ? 'b-bad' : 'b-warn';
        return '<li><a class="row" href="#/item/' + encodeURIComponent(x.iid) + '"><span class="dot ' + cls + '" aria-hidden="true"></span><span class="grow"><strong>' + esc(x.name) + '</strong><br><span class="muted">' + esc(warningText(x)) + '</span></span><span aria-hidden="true">›</span></a></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('no_warnings')) + '</p>') + '</section>';
  }

  function vStock() {
    var locs = activeSorted(state.locations);
    return '<h1 tabindex="-1">' + esc(t('stock_title')) + '</h1>' +
      '<div class="toolbar"><label class="sr-only" for="q">' + esc(t('search')) + '</label><input id="q" type="search" placeholder="' + esc(t('search')) + '" value="' + esc(ui.search) + '">' +
      '<label class="sr-only" for="locf">' + esc(t('f_location')) + '</label><select id="locf"><option value="">' + esc(t('filter_all')) + '</option>' +
      locs.map(function (l) { return '<option value="' + esc(l.id) + '"' + (ui.loc === l.id ? ' selected' : '') + '>' + esc(F(l, 'name')) + '</option>'; }).join('') + '</select></div>' +
      '<button class="btn primary wide" data-act="item-new">+ ' + esc(t('add_item')) + '</button>' +
      '<div id="stocklist">' + stockList() + '</div>';
  }
  function stockList() {
    var q = ui.search.toLowerCase();
    var items = activeSorted(state.items).filter(function (it) {
      if (ui.loc && F(it, 'lid', null) !== ui.loc) return false;
      return !q || (F(it, 'name', '') + ' ' + F(it, 'category', '')).toLowerCase().indexOf(q) >= 0;
    });
    if (!items.length) return '<p class="muted">' + esc(t('no_items')) + '</p>';
    return '<ul class="list">' + items.map(function (it) {
      var mhd = F(it, 'mhd', null), meta = [F(it, 'category', ''), locName(F(it, 'lid', null)), mhd ? t('mhd_label') + ' ' + fmtDate(mhd) : ''].filter(Boolean).join(' · ');
      return '<li><a class="row" href="#/item/' + encodeURIComponent(it.id) + '"><span class="grow"><strong>' + esc(F(it, 'name')) + '</strong>' +
        (meta ? '<br><span class="muted">' + esc(meta) + '</span>' : '') + '<br>' + statusBadges(it) + '</span><span class="qty">' + esc(num(it.qty)) + ' ' + esc(F(it, 'unit', '')) + '</span></a></li>';
    }).join('') + '</ul>';
  }
  function bindStock() {
    var q = document.getElementById('q'), l = document.getElementById('locf');
    q.addEventListener('input', function () { ui.search = q.value; document.getElementById('stocklist').innerHTML = stockList(); });
    l.addEventListener('change', function () { ui.loc = l.value; document.getElementById('stocklist').innerHTML = stockList(); });
  }

  function vItem(iid) {
    var it = state.items[iid];
    if (!it || it.deleted) return '<h1 tabindex="-1">' + esc(t('nav_stock')) + '</h1><p class="muted">' + esc(t('no_items')) + '</p><a class="btn" href="#/stock">' + esc(t('back')) + '</a>';
    var unit = F(it, 'unit', ''), v = function (x) { return x === null || x === undefined ? '<span class="muted">' + esc(t('unknown')) + '</span>' : esc(num(x)); };
    var hist = it.history.slice().reverse();
    return '<p><a class="back" href="#/stock">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(F(it, 'name')) + '</h1><p>' + statusBadges(it) + '</p>' +
      (it.conflict ? '<div class="banner conflict" role="alert"><p>' + esc(t('conflict_explain', { raw: num(it.raw) + ' ' + unit })) + '</p></div>' : '') +
      '<section class="card"><dl class="facts">' +
      '<dt>' + esc(t('qty_label')) + '</dt><dd class="qty">' + esc(num(it.qty)) + ' ' + esc(unit) + '</dd>' +
      '<dt>' + esc(t('f_category')) + '</dt><dd>' + esc(F(it, 'category', '')) + '</dd>' +
      '<dt>' + esc(t('f_location')) + '</dt><dd>' + esc(locName(F(it, 'lid', null))) + '</dd>' +
      '<dt>' + esc(t('mhd_label')) + '</dt><dd>' + (F(it, 'mhd', null) ? esc(fmtDate(F(it, 'mhd'))) : '<span class="muted">' + esc(t('unknown')) + '</span>') + '</dd>' +
      '<dt>' + esc(t('kcal_label')) + '</dt><dd>' + v(F(it, 'kcal', null)) + '</dd>' +
      '<dt>' + esc(t('liter_label')) + '</dt><dd>' + v(F(it, 'liter', null)) + '</dd>' +
      '<dt>' + esc(t('min_label')) + '</dt><dd>' + v(F(it, 'minStock', null)) + '</dd></dl></section>' +
      '<div class="btnrow"><button class="btn primary" data-act="book" data-kind="in" data-iid="' + esc(iid) + '">+ ' + esc(t('b_in')) + '</button>' +
      '<button class="btn primary" data-act="book" data-kind="out" data-iid="' + esc(iid) + '">− ' + esc(t('b_out')) + '</button>' +
      '<button class="btn" data-act="book" data-kind="correct" data-iid="' + esc(iid) + '">= ' + esc(t('b_correct')) + '</button></div>' +
      '<div class="btnrow"><button class="btn" data-act="item-edit" data-iid="' + esc(iid) + '">' + esc(t('edit')) + '</button>' +
      '<button class="btn danger-outline" data-act="item-delete" data-iid="' + esc(iid) + '">' + esc(t('delete')) + '</button></div>' +
      '<section class="card"><h2>' + esc(t('history')) + '</h2>' + (hist.length ? '<ol class="list hist" reversed>' + hist.map(function (h) {
        var k = h.type.split('.')[1], txt = t('h_' + k, { q: num(h.data.qty) + ' ' + unit });
        var dev = h.device === device ? t('this_device') : t('h_device', { d: h.device });
        return '<li><strong>' + esc(txt) + '</strong>' + (h.data.note ? ' – ' + esc(h.data.note) : '') + '<br><span class="muted">' + esc(fmtDateTime(h.ts) + ' · ' + dev) + '</span></li>';
      }).join('') + '</ol>' : '<p class="muted">' + esc(t('no_history')) + '</p>') + '</section>';
  }

  function vShop() {
    var l = C.shoppingList(state);
    return '<h1 tabindex="-1">' + esc(t('shop_title')) + '</h1>' +
      '<section class="card"><h2>' + esc(t('shop_auto')) + '</h2>' + (l.auto.length ? '<ul class="list">' + l.auto.map(function (a) {
        return '<li class="row"><span class="grow"><strong>' + esc(a.name) + '</strong><br><span class="muted">' + esc(t('shop_need', { q: num(a.qty) + ' ' + a.unit })) + '</span></span>' +
          '<button class="btn small" data-act="book" data-kind="in" data-iid="' + esc(a.iid) + '" data-qty="' + a.qty + '" aria-label="' + esc(t('shop_book') + ': ' + a.name) + '">' + esc(t('shop_book')) + '</button></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('shop_empty')) + '</p>') + '</section>' +
      '<section class="card"><h2>' + esc(t('shop_manual')) + '</h2><button class="btn primary wide" data-act="shop-add">+ ' + esc(t('shop_add')) + '</button>' +
      (l.manual.length ? '<ul class="list">' + l.manual.map(function (m) {
        var id = 'sd_' + m.sid, detail = [m.qty !== null ? num(m.qty) + ' ' + m.unit : '', m.note].filter(Boolean).join(' · ');
        return '<li class="row' + (m.done ? ' done' : '') + '"><input type="checkbox" id="' + esc(id) + '" data-act="shop-done" data-sid="' + esc(m.sid) + '"' + (m.done ? ' checked' : '') + '>' +
          '<label class="grow" for="' + esc(id) + '"><strong>' + esc(m.name) + '</strong>' + (detail ? '<br><span class="muted">' + esc(detail) + '</span>' : '') + '</label>' +
          '<button class="btn small danger-outline" data-act="shop-delete" data-sid="' + esc(m.sid) + '" aria-label="' + esc(t('delete') + ': ' + m.name) + '">✕</button></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('shop_empty')) + '</p>') + '</section>';
  }

  function vHousehold() {
    var ps = activeSorted(state.persons), r = C.reach(state, today());
    var v = function (x, u) { return x === null || x === undefined ? t('unknown') : num(x) + ' ' + u; };
    return '<h1 tabindex="-1">' + esc(t('household_title')) + '</h1>' +
      '<section class="card"><form id="targetForm" novalidate>' + field({ name: 'targetDays', label: t('target_days'), type: 'int', value: state.settings.targetDays, hint: t('target_days_hint') }) +
      '<button class="btn primary" type="submit">' + esc(t('save')) + '</button></form></section>' +
      '<section class="card"><h2>' + esc(t('household_title')) + ' <span class="count">' + ps.length + '</span></h2>' +
      '<button class="btn primary wide" data-act="person-new">+ ' + esc(t('person_add')) + '</button>' +
      (ps.length ? '<ul class="list">' + ps.map(function (p) {
        return '<li class="row"><span class="grow"><strong>' + esc(F(p, 'name')) + '</strong><br><span class="muted">' + esc(v(F(p, 'kcal', null), 'kcal') + ' · ' + v(F(p, 'liter', null), 'l')) + '</span></span>' +
          '<button class="btn small" data-act="person-edit" data-pid="' + esc(p.id) + '" aria-label="' + esc(t('edit') + ': ' + F(p, 'name')) + '">' + esc(t('edit')) + '</button>' +
          '<button class="btn small danger-outline" data-act="person-delete" data-pid="' + esc(p.id) + '" aria-label="' + esc(t('delete') + ': ' + F(p, 'name')) + '">✕</button></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('no_persons')) + '</p>') +
      (r.kcal.need !== null || r.liter.need !== null ? '<p class="muted">' + esc(t('need_per_day', { need: (r.kcal.need !== null ? num(r.kcal.need) + ' kcal' : t('not_ratable')) + ' · ' + (r.liter.need !== null ? num(r.liter.need) + ' l' : t('not_ratable')) })) + '</p>' : '') +
      '</section>';
  }

  function vMore() {
    return '<h1 tabindex="-1">' + esc(t('more_title')) + '</h1><ul class="list card">' +
      '<li><a class="row" href="#/locations"><span class="grow">' + esc(t('locations_title')) + '</span><span aria-hidden="true">›</span></a></li>' +
      '<li><a class="row" href="#/settings"><span class="grow">' + esc(t('settings_title')) + '</span><span aria-hidden="true">›</span></a></li>' +
      '<li><a class="row" href="tests.html"><span class="grow">' + esc(t('tests_link')) + '</span><span aria-hidden="true">›</span></a></li></ul>' +
      '<section class="card"><h2>' + esc(t('info_title')) + '</h2><p class="muted">' + esc(t('info_device', { d: device })) + '<br>' + esc(t('info_ops', { n: ops.length })) + '<br>' +
      esc(t('info_version', { v: C.FORMAT_VERSION })) + '<br>App ' + esc(APP_VERSION) + '</p></section>';
  }

  function vLocations() {
    var ls = activeSorted(state.locations);
    return '<p><a class="back" href="#/more">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(t('locations_title')) + '</h1>' +
      '<button class="btn primary wide" data-act="loc-new">+ ' + esc(t('location_add')) + '</button>' +
      (ls.length ? '<ul class="list card">' + ls.map(function (l) {
        var n = C.active(state.items).filter(function (it) { return F(it, 'lid', null) === l.id; }).length;
        return '<li class="row"><span class="grow"><strong>' + esc(F(l, 'name')) + '</strong><br><span class="muted">' + n + ' ' + esc(t('imp_items')) + '</span></span>' +
          '<button class="btn small" data-act="loc-edit" data-lid="' + esc(l.id) + '" aria-label="' + esc(t('edit') + ': ' + F(l, 'name')) + '">' + esc(t('edit')) + '</button>' +
          '<button class="btn small danger-outline" data-act="loc-delete" data-lid="' + esc(l.id) + '" aria-label="' + esc(t('delete') + ': ' + F(l, 'name')) + '">✕</button></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('no_locations')) + '</p>');
  }

  function vSettings() {
    var s = state.settings, canShare = !!(navigator.canShare && window.File);
    return '<p><a class="back" href="#/more">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(t('settings_title')) + '</h1>' +
      '<section class="card"><form id="settingsForm" novalidate>' +
      field({ name: 'expiryWarnDays', label: t('s_expiry'), type: 'int', value: s.expiryWarnDays }) +
      field({ name: 'backupReminderDays', label: t('s_backupDays'), type: 'int', value: s.backupReminderDays }) +
      field({ name: 'countExpired', label: t('s_countExpired'), type: 'checkbox', value: s.countExpired }) +
      field({ name: 'theme', label: t('s_theme'), type: 'select', value: meta.theme || 'auto', options: [['auto', t('theme_auto')], ['light', t('theme_light')], ['dark', t('theme_dark')]] }) +
      '<button class="btn primary" type="submit">' + esc(t('save')) + '</button></form></section>' +
      '<section class="card"><h2>' + esc(t('export_title')) + '</h2>' + (meta.lastExport ? '<p class="muted">' + esc(t('backup_hint', { when: fmtDateTime(meta.lastExport) }).split('.')[0]) + '.</p>' : '<p class="muted">' + esc(t('backup_never')) + '</p>') +
      '<div class="btnrow"><button class="btn primary" data-act="export">' + esc(t('export_btn')) + '</button>' +
      (canShare ? '<button class="btn" data-act="export-share">' + esc(t('export_share')) + '</button>' : '') + '</div>' +
      '<div class="btnrow"><label class="btn" for="importFile">' + esc(t('import_btn')) + '</label><input type="file" id="importFile" class="visually-hidden-file" accept="application/json,.json"></div></section>' +
      '<section class="card"><h2>' + esc(t('test_title')) + '</h2><p class="muted">' + esc(t('sim_conflict_hint')) + '</p><button class="btn" data-act="sim-conflict">' + esc(t('sim_conflict')) + '</button></section>' +
      '<section class="card"><h2>' + esc(t('reset_title')) + '</h2><button class="btn danger" data-act="reset">' + esc(t('reset_btn')) + '</button></section>';
  }

  /* ================= Aktionen ================= */
  function categories() {
    var set = {}; C.active(state.items).forEach(function (it) { var c = F(it, 'category', ''); if (c) set[c] = 1; });
    return Object.keys(set).sort();
  }
  function itemForm(it) {
    var isNew = !it, locs = activeSorted(state.locations).map(function (l) { return [l.id, F(l, 'name')]; });
    var units = ['Stück', 'Packung', 'Dose', 'Glas', 'Flasche', 'kg', 'g', 'l', 'ml'];
    C.active(state.items).forEach(function (x) { var u = F(x, 'unit', ''); if (u && units.indexOf(u) < 0) units.push(u); });
    var body = field({ name: 'name', label: t('f_name'), required: true, value: F(it, 'name', ''), autofocus: true }) +
      field({ name: 'category', label: t('f_category'), value: F(it, 'category', ''), list: 'dl_cat' }) + datalist('dl_cat', categories()) +
      (isNew ? field({ name: 'qty', label: t('f_qty'), type: 'num', value: '' }) : '') +
      field({ name: 'unit', label: t('f_unit'), value: F(it, 'unit', ''), list: 'dl_unit' }) + datalist('dl_unit', units) +
      field({ name: 'lid', label: t('f_location'), type: 'select', value: F(it, 'lid', ''), options: [['', t('f_none')]].concat(locs) }) +
      field({ name: 'mhd', label: t('f_mhd'), type: 'date', value: F(it, 'mhd', '') }) +
      field({ name: 'kcal', label: t('f_kcal'), type: 'num', value: F(it, 'kcal', null) === null ? '' : String(F(it, 'kcal')).replace('.', ','), hint: t('hint_optional_value') }) +
      field({ name: 'liter', label: t('f_liter'), type: 'num', value: F(it, 'liter', null) === null ? '' : String(F(it, 'liter')).replace('.', ','), hint: t('hint_optional_value') }) +
      field({ name: 'minStock', label: t('f_minStock'), type: 'num', value: F(it, 'minStock', null) === null ? '' : String(F(it, 'minStock')).replace('.', ',') });
    return openDialog({
      title: t(isNew ? 'item_new' : 'item_edit'), body: body,
      onSubmit: function (f) {
        var e = {}, name = val(f, 'name');
        if (!name) e.name = t('err_required');
        var mhd = val(f, 'mhd') || null;
        if (mhd && !C.isDate(mhd)) e.mhd = t('err_date');
        var d = { iid: isNew ? nid('i') : it.id, name: name, category: val(f, 'category'), unit: val(f, 'unit'), lid: val(f, 'lid') || null, mhd: mhd,
          kcal: optNum(f, 'kcal', e), liter: optNum(f, 'liter', e), minStock: optNum(f, 'minStock', e) };
        var qty = isNew ? optNum(f, 'qty', e) : null;
        if (hasErr(e)) return e;
        var list = [['item.upsert', d]];
        if (qty) list.push(['stock.in', { iid: d.iid, qty: qty, note: t('initial_stock') }]);
        return commit(mkMany(list), t('saved_ok')).then(function (okd) { if (okd && isNew) location.hash = '#/item/' + encodeURIComponent(d.iid); return okd; });
      }
    });
  }

  function bookDialog(iid, kind, preset) {
    var it = state.items[iid]; if (!it || it.deleted) return;
    var unit = F(it, 'unit', '');
    var body = '<p class="muted">' + esc(F(it, 'name')) + ' – ' + esc(t('qty_label')) + ': ' + esc(num(it.qty) + ' ' + unit) + '</p>' +
      field({ name: 'qty', label: (kind === 'correct' ? t('f_counted') : t('f_amount')) + (unit ? ' (' + unit + ')' : ''), type: 'num', required: true, value: preset ? String(preset).replace('.', ',') : '', autofocus: true }) +
      field({ name: 'note', label: t('f_note'), value: '' });
    return openDialog({
      title: t('b_' + kind), body: body, submitLabel: t('b_' + kind),
      onSubmit: function (f) {
        var e = {}, q = C.parseNumber(val(f, 'qty'));
        if (q === null) e.qty = t('err_required');
        else if (isNaN(q) || q < 0 || (kind !== 'correct' && q === 0)) e.qty = kind === 'correct' ? t('err_number') : t('err_positive');
        else if (kind === 'out' && q > it.qty + 1e-9) e.qty = t('err_exceeds', { qty: num(it.qty) });
        if (hasErr(e)) return e;
        var d = { iid: iid, qty: q }, note = val(f, 'note');
        if (note) d.note = note;
        return commit([mk('stock.' + kind, d)], t('booked_ok'));
      }
    });
  }

  function personForm(p) {
    var isNew = !p, numv = function (k) { var x = F(p, k, null); return x === null ? '' : String(x).replace('.', ','); };
    return openDialog({
      title: t(isNew ? 'person_new' : 'person_edit'),
      body: '<p class="hint">' + esc(t('p_hint')) + '</p>' + field({ name: 'name', label: t('f_name'), required: true, value: F(p, 'name', ''), autofocus: true }) +
        field({ name: 'kcal', label: t('p_kcal'), type: 'num', value: numv('kcal') }) + field({ name: 'liter', label: t('p_liter'), type: 'num', value: numv('liter') }),
      onSubmit: function (f) {
        var e = {}, name = val(f, 'name');
        if (!name) e.name = t('err_required');
        var d = { pid: isNew ? nid('p') : p.id, name: name, kcal: optNum(f, 'kcal', e), liter: optNum(f, 'liter', e) };
        if (hasErr(e)) return e;
        return commit([mk('person.upsert', d)], t('saved_ok'));
      }
    });
  }

  function locationForm(l) {
    var isNew = !l;
    return openDialog({
      title: t(isNew ? 'location_new' : 'edit'), body: field({ name: 'name', label: t('f_name'), required: true, value: F(l, 'name', ''), autofocus: true }),
      onSubmit: function (f) {
        var name = val(f, 'name');
        if (!name) return { name: t('err_required') };
        return commit([mk('location.upsert', { lid: isNew ? nid('l') : l.id, name: name })], t('saved_ok'));
      }
    });
  }

  function shopForm() {
    return openDialog({
      title: t('shop_add'),
      body: field({ name: 'name', label: t('f_name'), required: true, autofocus: true }) + field({ name: 'qty', label: t('f_amount') + ' (optional)', type: 'num' }) +
        field({ name: 'unit', label: t('f_unit') }) + field({ name: 'note', label: t('f_note') }),
      onSubmit: function (f) {
        var e = {}, name = val(f, 'name');
        if (!name) e.name = t('err_required');
        var qty = optNum(f, 'qty', e, true);
        if (hasErr(e)) return e;
        var d = { sid: nid('s'), name: name, qty: qty };
        if (val(f, 'unit')) d.unit = val(f, 'unit');
        if (val(f, 'note')) d.note = val(f, 'note');
        return commit([mk('shop.add', d)], t('saved_ok'));
      }
    });
  }

  /* ---------- Export / Import ---------- */
  function exportData(share) {
    var now = Date.now(), b = C.buildBackup(ops, { exportedAt: new Date(now).toISOString(), deviceId: device, appVersion: APP_VERSION });
    var name = 'notvorrat-backup-' + today() + '.json', text = JSON.stringify(b, null, 1);
    var blob = new Blob([text], { type: 'application/json' });
    var done = function () { meta.lastExport = now; return Store.setMeta({ lastExport: now }).then(function () { render(); toast(t('export_ok', { file: name })); }); };
    if (share) {
      var file = new File([blob], name, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        return navigator.share({ files: [file], title: name }).then(done).catch(function () { /* abgebrochen */ });
      }
    }
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    return done();
  }

  function importText(text) {
    var p = C.parseBackup(text);
    if (!p.ok) {
      return openDialog({ title: t('import_preview'), body: '<p role="alert" class="errbox">' + esc(t('ie_' + p.code, { d: p.detail, max: C.FORMAT_VERSION })) + '</p>', submitLabel: null, cancelLabel: t('close') });
    }
    var opts = { mode: 'merge', keepLocalDeletions: true }, plan;
    function previewHtml() {
      plan = C.planImport(ops, p.backup, opts);
      if (!plan.ok) return '<p role="alert" class="errbox">' + esc(t('ie_' + plan.code)) + '</p>';
      var s = plan.summary, out = '<p>' + esc(t('imp_backup', { when: p.backup.exportedAt ? fmtDateTime(Date.parse(p.backup.exportedAt)) : '?', n: s.backupOps })) + '</p>' +
        '<p>' + esc(t('imp_added_ops', { n: s.addedOps })) + (s.removedOps ? '<br><strong>' + esc(t('imp_removed_ops', { n: s.removedOps })) + '</strong>' : '') + '</p>';
      var any = false;
      ['items', 'persons', 'locations'].forEach(function (c) {
        var g = s[c];
        [['added', ''], ['changed', ''], ['deletedByImport', 'warn'], ['keptDeleted', 'info'], ['restored', 'warn'], ['lost', 'warn']].forEach(function (k) {
          if (!g[k[0]].length) return; any = true;
          out += '<div class="imp ' + k[1] + '"><strong>' + esc(t('imp_' + c)) + ' – ' + esc(t('imp_' + k[0])) + ' (' + g[k[0]].length + ')</strong><br>' + esc(g[k[0]].join(', ')) + '</div>';
        });
      });
      if (s.newConflicts.length) { any = true; out += '<div class="imp warn"><strong>' + esc(t('imp_newConflicts')) + '</strong><br>' + esc(s.newConflicts.join(', ')) + '</div>'; }
      if (!any && !s.addedOps && !s.removedOps) out += '<p class="muted">' + esc(t('imp_nothing')) + '</p>';
      return out;
    }
    var body = '<fieldset><legend>' + esc(t('import_mode')) + '</legend>' +
      '<div class="field check"><input type="radio" name="mode" id="m_merge" value="merge" checked> <label for="m_merge">' + esc(t('mode_merge')) + '</label></div>' +
      '<div class="field check"><input type="radio" name="mode" id="m_replace" value="replace"> <label for="m_replace">' + esc(t('mode_replace')) + '</label></div>' +
      '<div class="field check" id="keepWrap" hidden><input type="checkbox" name="keep" id="m_keep" checked> <label for="m_keep">' + esc(t('keep_deletions')) + '</label></div></fieldset>' +
      '<div id="impPreview" aria-live="polite">' + previewHtml() + '</div>';
    var applied = false;
    return openDialog({
      title: t('import_preview'), body: body, submitLabel: t('import_apply'),
      onInit: function (f) {
        f.addEventListener('change', function () {
          opts.mode = f.querySelector('input[name=mode]:checked').value;
          opts.keepLocalDeletions = f.querySelector('#m_keep').checked;
          f.querySelector('#keepWrap').hidden = opts.mode !== 'replace';
          f.querySelector('#impPreview').innerHTML = previewHtml();
        });
      },
      onSubmit: function () {
        if (!plan.ok) return false;
        var pr;
        if (plan.summary.mode === 'replace') {
          var nd = newDeviceId();
          pr = Store.replaceAll(plan.journal, { deviceId: nd }).then(function () { device = nd; });
        } else {
          var have = {}; ops.forEach(function (o) { have[o.id] = 1; });
          pr = Store.addOps(plan.journal.filter(function (o) { return !have[o.id]; }));
        }
        return pr.then(function () { applied = true; return reload(); }).then(function () { toast(t('import_ok')); return true; })
          .catch(function (e) { console.error(e); toast(t('ie_storage'), true); return true; });
      }
    }).then(function (r) { if (!r && !applied) toast(t('import_cancelled')); });
  }

  function simulateConflict() {
    var base = maxTs() + 1, iid = nid('i'), list = [];
    var c0 = { device: device, rand: rand, now: function () { return base++; } };
    list.push(C.makeOp('item.upsert', { iid: iid, name: 'Testartikel Konflikt', category: 'Test', unit: 'Stück', lid: null, mhd: null, kcal: null, liter: null, minStock: null }, c0));
    list.push(C.makeOp('stock.in', { iid: iid, qty: 10, note: 'Simulation' }, c0));
    for (var n = 0; n < 8; n++) {
      ['SIM-A', 'SIM-B'].forEach(function (dv) {
        list.push(C.makeOp('stock.out', { iid: iid, qty: 1, note: 'Simulation ' + dv }, { device: dv, rand: rand, now: function () { return base++; } }));
      });
    }
    return commit(list, t('sim_ok')).then(function () { location.hash = '#/item/' + encodeURIComponent(iid); });
  }

  function resetAll() {
    return openDialog({
      title: t('reset_title'), danger: true, submitLabel: t('reset_btn'),
      body: '<p>' + esc(t('reset_confirm')) + '</p>' + field({ name: 'word', label: t('reset_word'), autofocus: true }),
      onSubmit: function (f) {
        if (val(f, 'word') !== t('reset_word')) return { word: t('reset_wrong') };
        return Store.clearAll().then(function () { return Store.setMeta({ deviceId: newDeviceId() }); }).then(reload)
          .then(function () { location.hash = '#/overview'; toast(t('reset_ok')); return true; });
      }
    });
  }

  /* ---------- Ereignisse ---------- */
  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-act]');
    if (!el || el.tagName === 'INPUT') return;
    var a = el.dataset.act, d = el.dataset;
    switch (a) {
      case 'item-new': itemForm(null); break;
      case 'item-edit': itemForm(state.items[d.iid]); break;
      case 'item-delete': confirmDialog(t('confirm_delete_item', { name: F(state.items[d.iid], 'name') }), t('delete'), true).then(function (y) {
        if (y) commit([mk('item.delete', { iid: d.iid })], t('deleted_ok')).then(function () { location.hash = '#/stock'; });
      }); break;
      case 'book': bookDialog(d.iid, d.kind, d.qty ? Number(d.qty) : null); break;
      case 'person-new': personForm(null); break;
      case 'person-edit': personForm(state.persons[d.pid]); break;
      case 'person-delete': confirmDialog(t('confirm_delete_person', { name: F(state.persons[d.pid], 'name') }), t('delete'), true).then(function (y) {
        if (y) commit([mk('person.delete', { pid: d.pid })], t('deleted_ok'));
      }); break;
      case 'loc-new': locationForm(null); break;
      case 'loc-edit': locationForm(state.locations[d.lid]); break;
      case 'loc-delete':
        var n = C.active(state.items).filter(function (it) { return F(it, 'lid', null) === d.lid; }).length;
        if (n) { openDialog({ title: t('locations_title'), body: '<p role="alert">' + esc(t('location_in_use', { n: n })) + '</p>', submitLabel: null, cancelLabel: t('close') }); break; }
        confirmDialog(t('confirm_delete_location', { name: F(state.locations[d.lid], 'name') }), t('delete'), true).then(function (y) {
          if (y) commit([mk('location.delete', { lid: d.lid })], t('deleted_ok'));
        }); break;
      case 'shop-add': shopForm(); break;
      case 'shop-delete': commit([mk('shop.delete', { sid: d.sid })], t('deleted_ok')); break;
      case 'export': exportData(false); break;
      case 'export-share': exportData(true); break;
      case 'sim-conflict': simulateConflict(); break;
      case 'reset': resetAll(); break;
    }
  });
  document.addEventListener('change', function (ev) {
    var el = ev.target;
    if (el.dataset && el.dataset.act === 'shop-done') commit([mk('shop.done', { sid: el.dataset.sid, done: el.checked })]);
    if (el.id === 'importFile' && el.files && el.files[0]) {
      var file = el.files[0]; el.value = '';
      file.text().then(importText).catch(function () { toast(t('ie_read'), true); });
    }
  });
  document.addEventListener('submit', function (ev) {
    var f = ev.target;
    if (f.id === 'targetForm') {
      ev.preventDefault();
      var e = {}, v = optInt(f, 'targetDays', e, 1, 3650);
      showInlineErrors(f, e);
      if (hasErr(e)) return;
      if (v !== state.settings.targetDays) commit([mk('settings.set', { key: 'targetDays', value: v })], t('saved_ok')); else toast(t('saved_ok'));
    }
    if (f.id === 'settingsForm') {
      ev.preventDefault();
      var er = {}, x = optInt(f, 'expiryWarnDays', er, 0, 3650), y = optInt(f, 'backupReminderDays', er, 1, 365);
      if (x === null) er.expiryWarnDays = t('err_required');
      if (y === null) er.backupReminderDays = t('err_required');
      showInlineErrors(f, er);
      if (hasErr(er)) return;
      var list = [], s = state.settings, ce = val(f, 'countExpired');
      if (x !== s.expiryWarnDays) list.push(['settings.set', { key: 'expiryWarnDays', value: x }]);
      if (y !== s.backupReminderDays) list.push(['settings.set', { key: 'backupReminderDays', value: y }]);
      if (ce !== s.countExpired) list.push(['settings.set', { key: 'countExpired', value: ce }]);
      var theme = val(f, 'theme');
      var p = theme !== (meta.theme || 'auto') ? Store.setMeta({ theme: theme }).then(function () { meta.theme = theme; applyTheme(); }) : Promise.resolve();
      p.then(function () { if (list.length) commit(mkMany(list), t('saved_ok')); else { render(); toast(t('saved_ok')); } });
    }
  });
  function showInlineErrors(f, e) {
    f.querySelectorAll('.err').forEach(function (x) { x.textContent = ''; });
    f.querySelectorAll('[aria-invalid]').forEach(function (x) { x.removeAttribute('aria-invalid'); });
    var first = null;
    Object.keys(e).forEach(function (k) {
      var m = f.querySelector('#f_' + k + '_e'), inp = f.querySelector('#f_' + k);
      if (m) m.textContent = e[k]; if (inp) { inp.setAttribute('aria-invalid', 'true'); if (!first) first = inp; }
    });
    if (first) first.focus();
  }
  function applyTheme() { document.documentElement.setAttribute('data-theme', meta.theme || 'auto'); }

  /* ---------- Start ---------- */
  function reload() {
    return Promise.all([Store.allOps(), Store.getMeta()]).then(function (r) {
      ops = r[0]; meta = r[1];
      if (!meta.deviceId) { meta.deviceId = newDeviceId(); return Store.setMeta({ deviceId: meta.deviceId }).then(function () { return r; }); }
      return r;
    }).then(function () { device = meta.deviceId; applyTheme(); recompute(); render(); });
  }

  dlg = document.getElementById('dlg');
  dlg.addEventListener('cancel', function (ev) { ev.preventDefault(); closeDialog(false); });
  window.addEventListener('hashchange', render);
  document.title = t('appName');

  Store.open().then(reload).then(function () {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    document.documentElement.setAttribute('data-ready', '1');
  }).catch(function (e) {
    console.error(e);
    document.getElementById('view').innerHTML = '<p role="alert" class="errbox">' + esc(t('storage_error')) + '</p>';
  });

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function (e) { console.warn('SW', e); }); });
  }
})();
