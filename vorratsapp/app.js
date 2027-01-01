/* Vorratsfuchs – Oberfläche und Speicher (IndexedDB). Fachlogik liegt in core.js. */
(function () {
  'use strict';
  var C = window.Core;
  var APP_VERSION = '0.17.2';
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
  function lastUse(keyOf) { var m = {}; ops.forEach(function (o) { var k = keyOf(o); if (k && !(m[k] >= o.ts)) m[k] = o.ts; }); return m; }
  function byRecent(list, keyOf, ts) {
    return list.map(function (x, i) { return [x, i]; }).sort(function (a, b) {
      var ta = ts[keyOf(a[0])], tb = ts[keyOf(b[0])];
      return (tb === undefined ? -1 : tb) - (ta === undefined ? -1 : ta) || a[1] - b[1];
    }).map(function (x) { return x[0]; });
  }
  function locByUse() { // Lagerorte: häufigste oben (Wunsch Nutzer), bei Gleichstand zuletzt genutzte, dann Name
    var cnt = {}; C.active(state.items).forEach(function (x) { C.itemLids(x).forEach(function (l) { cnt[l] = (cnt[l] || 0) + 1; }); });
    var ts = lastUse(function (o) { return o.type === 'item.upsert' && o.data && o.data.lid; });
    return byRecent(activeSorted(state.locations), function (l) { return l.id; }, ts).map(function (l, i) { return [l, i]; })
      .sort(function (a, b) { return (cnt[b[0].id] || 0) - (cnt[a[0].id] || 0) || a[1] - b[1]; }).map(function (x) { return x[0]; });
  }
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
    if (o.type === 'date') {
      var v = C.isDate(o.value) ? o.value : '', yv = v ? Number(v.slice(0, 4)) : null, y0 = new Date().getFullYear();
      function sel(suf, lbl, opts, cur) { return '<select id="' + id + '_' + suf + '" aria-label="' + esc(o.label + ': ' + t({ d: 'day', m: 'month', y: 'year' }[suf])) + '">' + '<option value="">' + esc(lbl) + '</option>' +
        opts.map(function (op) { return '<option value="' + op[0] + '"' + (op[0] === cur ? ' selected' : '') + '>' + esc(op[1]) + '</option>'; }).join('') + '</select>'; }
      var days = [], mons = [], yrs = [];
      for (var di = 1; di <= 31; di++) days.push([String(di), String(di)]);
      t('months_short').split(' ').forEach(function (mn, mi) { mons.push([String(mi + 1), mn]); });
      for (var yi = Math.min(y0 - 5, yv || y0); yi <= Math.max(y0 + 15, yv || y0); yi++) yrs.push([String(yi), String(yi)]);
      input = '<div class="wheels" aria-hidden="true"></div><div class="datesel sr-only">' + sel('d', t('day_ph'), days, v ? String(Number(v.slice(8))) : '') + sel('m', t('month_ph'), mons, v ? String(Number(v.slice(5, 7))) : '') +
        sel('y', t('year_ph'), yrs, v ? String(yv) : '') + '</div><input type="hidden" id="' + id + '" name="' + o.name + '" value="' + esc(v) + '">';
      return '<div class="field"><label for="' + id + '_d">' + esc(o.label) + (o.required ? ' <span aria-hidden="true">*</span>' : '') + '</label>' + input + hint +
        '<p class="err" id="' + id + '_e" aria-live="polite"></p></div>';
    } else if (o.type === 'num' && o.wheel) {
      var cur = o.value === null || o.value === undefined ? '' : String(o.value).replace(',', '.'), vals = [];
      if (o.wheelVals) vals = o.wheelVals.slice();
      else {
        if (o.wheelZero) vals.push(0);
        for (var q = 1; q <= 100; q++) vals.push(q);
        for (q = 110; q <= 500; q += 10) vals.push(q);
      }
      if (cur !== '' && isFinite(Number(cur)) && vals.indexOf(Number(cur)) < 0) { vals.push(Number(cur)); vals.sort(function (x, y) { return x - y; }); }
      input = '<div class="wheels one" aria-hidden="true"></div><select class="numsel sr-only" id="' + id + '_w" data-num="' + id + '" tabindex="-1" aria-hidden="true">' +
        (o.noEmpty ? '' : '<option value="">–</option>') + vals.map(function (n) { var sv = String(n); return '<option value="' + sv + '"' + (cur !== '' && Number(cur) === n ? ' selected' : '') + '>' + esc(sv.replace('.', ',')) + '</option>'; }).join('') +
        '</select><input class="sr-only" id="' + id + '" name="' + o.name + '" inputmode="decimal" autocomplete="off" ' + desc + (o.required ? ' required' : '') + ' value="' + esc(o.value === null || o.value === undefined ? '' : String(o.value)) + '">';
    } else if (o.type === 'select') {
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
  // Datumsauswahl zusammensetzen; fehlende Teile mit heute füllen, Tag auf Monatslänge begrenzen
  function dateFromParts(box, changed) {
    var sels = box.querySelectorAll('select'), hid = box.parentNode.querySelector('input[type=hidden]');
    if (changed && !changed.value) { sels.forEach(function (x) { x.value = ''; }); }
    else {
      var now = today().split('-');
      if (!sels[2].value) sels[2].value = String(Number(now[0]));
      if (!sels[1].value) sels[1].value = String(Number(now[1]));
      if (!sels[0].value) sels[0].value = String(Number(now[2]));
      var dim = new Date(Number(sels[2].value), Number(sels[1].value), 0).getDate();
      if (Number(sels[0].value) > dim) sels[0].value = String(dim);
    }
    var iso = sels[0].value ? sels[2].value + '-' + ('0' + sels[1].value).slice(-2) + '-' + ('0' + sels[0].value).slice(-2) : '';
    hid.value = iso; hid.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function dateToParts(hid) { // nach programmatischem Setzen (z. B. Foto) die Auswahl nachziehen
    var box = hid.parentNode.querySelector('.datesel'); if (!box) return;
    var v = C.isDate(hid.value) ? hid.value : '', sels = box.querySelectorAll('select');
    if (v && !sels[2].querySelector('option[value="' + Number(v.slice(0, 4)) + '"]')) sels[2].insertAdjacentHTML('beforeend', '<option value="' + Number(v.slice(0, 4)) + '">' + Number(v.slice(0, 4)) + '</option>');
    sels[0].value = v ? String(Number(v.slice(8))) : ''; sels[1].value = v ? String(Number(v.slice(5, 7))) : ''; sels[2].value = v ? String(Number(v.slice(0, 4))) : '';
    syncWheels(hid.parentNode);
  }
  document.addEventListener('change', function (ev) {
    if (ev.target.classList && ev.target.classList.contains('numsel')) { var inp = document.getElementById(ev.target.dataset.num); if (inp) { inp.value = ev.target.value.replace('.', ','); inp.dispatchEvent(new Event('input', { bubbles: true })); } }
  });
  document.addEventListener('change', function (ev) { var b = ev.target.closest && ev.target.closest('.datesel'); if (b) { dateFromParts(b, ev.target); syncWheels(b.parentNode); } });
  /* Drehräder für Tag/Monat/Jahr: direkt wischen, nichts öffnet sich. Die (unsichtbaren) Auswahllisten bleiben die Quelle der Werte. */
  var WH = 44; // Zeilenhöhe in px
  /* Eigene Wisch-Physik statt nativem Scrollen: schneller Wisch läuft weit (ganzer Monat mit einem Wisch), langsames Ziehen bleibt genau. */
  function wheelIndex(w, sl) { return Math.max(0, Math.min(sl.options.length - 1, Math.round(w.scrollTop / WH))); }
  function wheelCommit(w, sl) {
    var i = wheelIndex(w, sl); w.scrollTop = i * WH;
    if (sl.value !== sl.options[i].value) { sl.value = sl.options[i].value; sl.dispatchEvent(new Event('change', { bubbles: true })); }
    markWheel(w, sl);
  }
  function wheelAnim(w, sl, target) {
    cancelAnimationFrame(w._raf);
    var max = (sl.options.length - 1) * WH, from = w.scrollTop;
    target = Math.max(0, Math.min(max, Math.round(target / WH) * WH));
    var dist = target - from, dur = Math.min(900, 220 + Math.abs(dist) / 3), t0 = performance.now();
    if (!dist) { wheelCommit(w, sl); return; }
    (function step(now) {
      var k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      w.scrollTop = from + dist * e;
      if (k < 1) w._raf = requestAnimationFrame(step); else { w._raf = 0; wheelCommit(w, sl); }
    })(t0);
  }
  function initWheels(root) {
    (root || document).querySelectorAll('.wheels').forEach(function (box) {
      var field = box.parentNode, sels = field.querySelectorAll('.datesel select, select.numsel');
      if (!box.children.length) {
        box.innerHTML = Array.prototype.map.call(sels, function (sl) { return '<div class="wheel" data-for="' + sl.id + '"></div>'; }).join('');
        box.querySelectorAll('.wheel').forEach(function (w) {
          var sl = document.getElementById(w.dataset.for), drag = null, wt = null;
          w.addEventListener('pointerdown', function (ev) {
            cancelAnimationFrame(w._raf); w._raf = 0;
            drag = { y0: ev.clientY, s0: w.scrollTop, moved: 0, pts: [{ t: ev.timeStamp, y: ev.clientY }] };
            try { w.setPointerCapture(ev.pointerId); } catch (e) { }
            w._busy = true; ev.preventDefault();
          });
          w.addEventListener('pointermove', function (ev) {
            if (!drag) return;
            var dy = ev.clientY - drag.y0; drag.moved = Math.max(drag.moved, Math.abs(dy));
            w.scrollTop = drag.s0 - dy;
            drag.pts.push({ t: ev.timeStamp, y: ev.clientY });
            while (drag.pts.length > 2 && ev.timeStamp - drag.pts[0].t > 100) drag.pts.shift();
            ev.preventDefault();
          });
          function end(ev) {
            if (!drag) return;
            var d = drag; drag = null; w._busy = false;
            if (d.moved < 6) { // Tippen: zur angetippten Zeile
              var r = w.getBoundingClientRect(), idx = Math.floor((ev.clientY - r.top + w.scrollTop) / WH) - 1;
              wheelAnim(w, sl, Math.max(0, idx) * WH); return;
            }
            var p0 = d.pts[0], p1 = d.pts[d.pts.length - 1], dt = Math.max(1, p1.t - p0.t);
            var v = (ev.timeStamp - p1.t > 80) ? 0 : (p1.y - p0.y) / dt; // px/ms, >0 = Finger nach unten
            if (Math.abs(v) < 0.3) v = 0; // langsames Ziehen: genau dort stehen bleiben
            wheelAnim(w, sl, w.scrollTop - v * 300 * (1 + Math.abs(v)));
          }
          w.addEventListener('pointerup', end);
          w.addEventListener('pointercancel', function () { if (drag) { drag = null; w._busy = false; wheelAnim(w, sl, w.scrollTop); } });
          w.addEventListener('wheel', function (ev) { // Maus/Trackpad
            ev.preventDefault(); cancelAnimationFrame(w._raf);
            w.scrollTop = Math.max(0, Math.min((sl.options.length - 1) * WH, w.scrollTop + ev.deltaY));
            clearTimeout(wt); wt = setTimeout(function () { wheelAnim(w, sl, w.scrollTop); }, 120);
          }, { passive: false });
        });
      }
      syncWheels(field);
    });
  }
  function markWheel(w, sl) { w.querySelectorAll('.witem').forEach(function (x) { x.classList.toggle('sel', Number(x.dataset.i) === sl.selectedIndex); }); }
  function syncWheels(field) { // Räder an die Auswahllisten angleichen (nach Eingabe, Foto-Übernahme, Auffüllen mit heute)
    if (!field) return;
    field.querySelectorAll('.wheel').forEach(function (w) {
      var sl = document.getElementById(w.dataset.for); if (!sl) return;
      if (w.childElementCount - 2 !== sl.options.length || w._sig !== sl.options.length + '|' + sl.options[sl.options.length - 1].value) {
        w._sig = sl.options.length + '|' + sl.options[sl.options.length - 1].value;
        w.innerHTML = '<div class="wpad"></div>' + Array.prototype.map.call(sl.options, function (o, i) { return '<div class="witem" data-i="' + i + '">' + esc(o.value === '' ? '–' : o.textContent) + '</div>'; }).join('') + '<div class="wpad"></div>';
      }
      if (w._busy || w._raf) return;
      w.scrollTop = Math.max(0, sl.selectedIndex) * WH;
      markWheel(w, sl);
    });
  }
  function datalist(id, values) { return '<datalist id="' + id + '">' + values.map(function (v) { return '<option value="' + esc(v) + '">'; }).join('') + '</datalist>'; }

  /* openDialog: onSubmit(form) liefert {fehlerobjekt} oder Promise/true zum Schließen */
  function openDialog(o) {
    dlgOpener = document.activeElement;
    dlg.innerHTML = '<form method="dialog" novalidate><h2 id="dlg_t">' + esc(o.title) + '</h2><div class="dlg-body">' + o.body + '</div>' +
      '<div class="dlg-actions"><button type="button" class="btn" data-dlg="cancel">' + esc(o.cancelLabel || t('cancel')) + '</button>' +
      (o.extraLabel ? '<button type="button" class="btn" data-dlg="extra">' + esc(o.extraLabel) + '</button>' : '') +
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
          if (o.onError) o.onError(r);
          var first = null;
          Object.keys(r).forEach(function (k) {
            var e = form.querySelector('#f_' + k + '_e'), inp = form.querySelector('#f_' + k + '_d') || form.querySelector('#f_' + k);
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
    if (o.extraLabel) dlg.querySelector('[data-dlg=extra]').addEventListener('click', function () { if (o.onExtra) o.onExtra(); form.querySelector('button[type=submit]').click(); });
    if (o.onInit) o.onInit(form);
    dlg.showModal();
    initWheels(dlg);
    var af = dlg.querySelector('[autofocus]') || dlg.querySelector('input:not(.sr-only):not([type=hidden]),select:not(.sr-only),textarea,button[type=submit]');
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
    var navActive = { item: 'stock', receipt: 'stock', locations: 'more', location: 'more', settings: 'more', usage: 'more', minplan: 'shop', mindays: 'more' }[active] || active;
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
      case 'usage': html = vUsage(); break;
      case 'minplan': html = vMinPlan(); break;
      case 'mindays': html = vMinDays(); break;
      case 'locations': html = vLocations(); break;
      case 'location': html = vLocation(r.arg); break;
      case 'settings': html = vSettings(); break;
      case 'receipt': html = vReceipt(); break;
      default: html = vOverview();
    }
    var keepFocusId = document.activeElement && document.activeElement.id && view.contains(document.activeElement) ? document.activeElement.id : null;
    view.innerHTML = html; initWheels(view);
    renderNav(r.name);
    view.querySelectorAll('[data-w]').forEach(function (el) { el.style.width = el.getAttribute('data-w') + '%'; }); // CSP-konform (kein Inline-Style)
    var key = r.name + '/' + (r.arg || '');
    if (key !== lastRoute) { lastRoute = key; var h = view.querySelector('h1'); if (h) h.focus({ preventScroll: false }); window.scrollTo(0, 0); }
    else if (keepFocusId) { var el = document.getElementById(keepFocusId); if (el) el.focus(); }
    if (r.name === 'stock') bindStock();
    if (r.name === 'settings' && window.AppUpdate) AppUpdate.renderSettings(document.getElementById('updSettings'));
    if (r.name === 'shop') { var sf = document.getElementById('shopf'); if (sf) sf.addEventListener('change', function () { ui.shop = sf.value; meta.shopFilter = sf.value; Store.setMeta({ shopFilter: sf.value }); render(); }); }
  }

  /* ================= Ansichten ================= */
  function badge(cls, text) { return '<span class="badge ' + cls + '">' + esc(text) + '</span>'; }
  function statusBadges(it) {
    var s = C.itemStatus(it, state.settings, today()), b = [];
    if (s.conflict) b.push(badge('b-conflict', t('st_conflict')));
    if (s.expired) b.push(badge('b-bad', t('st_expired')));
    if (s.expiringSoon) b.push(badge('b-warn', t('st_expiring')));
    if (s.belowMin) b.push(badge('b-warn', t('st_belowMin')));
    if (C.careStatus(it, state.settings, today()).some(function (c) { return c.state === 'overdue' || c.state === 'soon'; })) b.push(badge('b-warn', t('st_careDue')));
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
      sub.push(esc(t('need_per_day', { need: num(r.need) + ' ' + unit })) + ' · ' + esc(t('supply_total', { supply: num(r.dim === 'kcal' ? Math.round(r.supply) : Math.round(r.supply * 10) / 10) + ' ' + unit }) + massText(r)));
      if (r.target !== null) {
        var ts = r.meetsTarget === true ? 'target_met' : r.meetsTarget === false ? 'target_missed' : 'target_unknown';
        sub.push(esc(t('target', { n: r.target })) + ' – ' + esc(t(ts)));
        cls = r.meetsTarget === true ? 'good' : r.meetsTarget === false ? 'bad' : 'open';
      } else sub.push(esc(t('target_unset')));
    }
    if (r.unrated.length) sub.push(esc(t('unrated_items', { names: r.unrated.join(', ') })));
    if (r.conflicts.length) sub.push(esc(t('conflict_items', { names: r.conflicts.join(', ') })));
    if (r.excludedExpired.length) sub.push(esc(t('expired_excluded', { names: r.excludedExpired.join(', ') })));
    if (r.season) sub.push(esc(t('season_note', { d: daysText(r.plainDays) })));
    if (r.dim === 'kcal') { var ku = C.kcalUsage(state, today()); if (ku.longPerDay !== null) sub.push(esc(t('kcal_used', { k: num(Math.round(ku.longPerDay)) }))); }
    // Übersicht: nur das Wichtigste (Bedarf/Vorrat, Ziel bzw. Grund); alles Weitere aufklappbar unter „Mehr“
    var keep = r.status === 'not_ratable' ? 1 : 2, extra = sub.slice(keep), calc = r.dim === 'kcal' ? calcDetails() : '';
    return '<section class="card reach ' + cls + '" aria-label="' + esc(t('reach_title') + ' ' + title) + '"><h2>' + esc(title) + '</h2><p>' + main + '</p><ul class="sub">' +
      sub.slice(0, keep).map(function (s) { return '<li>' + s + '</li>'; }).join('') + '</ul>' +
      (extra.length || calc ? '<details class="more"><summary>' + esc(t('more_details')) + (extra.length ? ' <span class="count">' + extra.length + '</span>' : '') + '</summary>' +
        (extra.length ? '<ul class="sub">' + extra.map(function (s) { return '<li>' + s + '</li>'; }).join('') + '</ul>' : '') + calc + '</details>' : '') + '</section>';
  }

  function massText(r) { // Gewicht/Volumen der eingerechneten Lebensmittel, z. B. „ (120 kg · 15 l)“
    if (r.dim !== 'kcal' || (!r.massG && !r.volMl)) return '';
    var parts = [], f = function (v) { return num(v >= 100 ? Math.round(v) : Math.round(v * 10) / 10); };
    if (r.massG) parts.push(f(r.massG / 1000) + ' kg'); if (r.volMl) parts.push(f(r.volMl / 1000) + ' l');
    return ' (' + (r.massMissing ? t('supply_min') : '') + parts.join(' · ') + ')';
  }
  function warningText(w, short) {
    if (w.kind === 'conflict') return t('w_conflict');
    var qp = w.qty ? num(w.qty) + ' ' + (w.unit || '') + ' ' : '';
    if (w.kind === 'expired') return qp + (w.days === 0 ? t('w_expired0') : t('w_expired', { n: -w.days }));
    if (w.kind === 'expiring') return qp + (w.days === 0 ? t('w_expiring0') : t('w_expiring', { n: w.days }));
    if (w.kind === 'belowMin') return t('w_belowMin', { qty: num(w.qty), min: num(w.min) });
    if (w.kind === 'eatOver' || w.kind === 'eatSoon') {
      var u = w.unit ? ' ' + w.unit : '';
      return t('w_' + w.kind + (short ? '_s' : ''), { q: num(round2(w.cum)) + u, d: fmtDate(w.mhd), r: rateText(w.perMonth, w.unit), s: num(Math.ceil(w.surplus)) + u,
        n: w.needPerMonth === null ? '–' : rateText(w.needPerMonth, w.unit), w: daysText(Math.max(0, Math.floor(w.slack))) });
    }
    if (w.kind.indexOf('task') === 0) return t('w_' + w.kind, { n: w.days === null ? '' : Math.abs(w.days) });
    return t('w_' + w.kind + '_' + w.care, { n: w.days === null ? '' : Math.abs(w.days) });
  }

  function rateText(perMonth, unit) { // ab 1 pro Woche in Wochen, sonst pro Monat
    var wk = perMonth / (365.25 / 12) * 7, u = unit ? ' ' + unit : '';
    return wk >= 0.95 ? t('per_week', { v: num(Math.round(wk * 10) / 10) + u }) : t('per_month', { v: num(Math.round(perMonth * 10) / 10) + u });
  }
  function balanceCard() {
    var b = C.balance(state, today());
    if (b.factor === null) return C.active(state.items).length ? '<section class="card"><h2>' + esc(t('bal_title')) + '</h2><p class="muted">' + esc(t('bal_noneed')) + '</p></section>' : '';
    var kg = function (g) { return num(g >= 10000 ? Math.round(g / 1000) : Math.round(g / 100) / 10); };
    var low = b.groups.filter(function (g) { return g.pct < 80; }).sort(function (a, c) { return a.pct - c.pct; });
    var head = low.length ? t('bal_low', { l: low.slice(0, 3).map(function (g) { return t('fg_' + g.key).split(',')[0] + ' ' + g.pct + ' %'; }).join(' · ') + (low.length > 3 ? ' …' : '') }) : t('bal_ok');
    var miss = [].concat.apply([], b.groups.map(function (g) { return g.missing; }));
    var rows = '<ul class="bars">' + b.groups.map(function (g) {
      return '<li><span class="bl">' + esc(t('fg_' + g.key).split(',')[0]) + '</span><span class="bt"><span class="bf' + (g.pct < 80 ? ' low' : '') + '" data-w="' + Math.min(100, g.pct) + '"></span></span><span class="bv">' + esc(g.pct + ' %') + '</span></li>'; }).join('') + '</ul>';
    return '<section class="card reach ' + (low.length ? 'warn' : 'ok') + '"><h2>' + esc(t('bal_title')) + '</h2><p>' + esc(head) + '</p>' +
      '<details class="more"><summary>' + esc(t('more_details')) + '</summary>' + rows +
      '<ul class="sub">' + b.groups.map(function (g) { return '<li>' + esc(t('fg_' + g.key) + ': ' + t('bal_line', { h: kg(g.have), t: kg(g.target), p: g.pct })) +
        (g.items.length ? '<br><span class="muted small">' + esc(g.items.join(', ')) + '</span>' : '') + '</li>'; }).join('') + '</ul>' +
      (b.other.length ? '<p class="muted small">' + esc(t('bal_other', { n: b.other.join(', ') })) + '</p>' : '') +
      (miss.length ? '<p class="muted small">' + esc(t('bal_missing', { n: miss.join(', ') })) + '</p>' : '') +
      '<p class="muted small">' + esc(t('bal_basis', { d: b.days, f: nf1.format(Math.round(b.factor * 10) / 10), s: b.src })) + '</p></details></section>';
  }
  function backupBanner() {
    if (!ops.length) return '';
    var last = meta.lastExport, days = last ? Math.floor((Date.now() - last) / 86400000) : null;
    if (last && days < state.settings.backupReminderDays) return '';
    var msg = last ? t('backup_hint', { when: fmtDateTime(last) }) : t('backup_never');
    return '<div class="banner" role="status"><p>' + esc(msg) + '</p><button class="btn primary" data-act="export">' + esc(t('backup_now')) + '</button></div>';
  }

  function calcDetails() {
    var td = today(), total = 0, rows = activeSorted(state.items).filter(function (it) {
      return it.qty > 0 && C.kcalRelevant(F(it, 'category', '')) && (state.settings.countExpired || !C.itemStatus(it, state.settings, td).expired);
    }).map(function (it) {
      var k = C.kcalPerUnit(it), unit = F(it, 'unit', '');
      if (k === null) return '<li><a href="#/item/' + encodeURIComponent(it.id) + '">' + esc(F(it, 'name')) + '</a>: ' + esc(calcText(it)) + '</li>';
      total += it.qty * k;
      return '<li><a href="#/item/' + encodeURIComponent(it.id) + '">' + esc(F(it, 'name')) + '</a>: ' + esc(t('calc_line', { n: '', q: num(it.qty) + ' ' + unit, k: num(Math.round(k)), t: num(Math.round(it.qty * k)) }).replace(/^: /, '')) +
        (C.kcalSuspect(it) ? ' ' + badge('b-warn', t('suspect_short')) : '') + '</li>';
    });
    if (!rows.length) return '';
    return '<details class="calc-details"><summary>' + esc(t('calc_title')) + '</summary><ul class="sub">' + rows.join('') + '</ul><p class="small"><strong>' + esc(t('calc_sum', { t: num(Math.round(total)) })) + '</strong></p></details>';
  }
  function adviceCard() {
    var a = C.advice(state, today());
    if (!a.length) return '';
    return '<section class="card advice" aria-label="' + esc(t('advice_title')) + '"><h2>' + esc(t('advice_title')) + ' <span class="count">' + a.length + '</span></h2><ul class="list">' + a.map(function (x, i) {
      var u = x.unit ? ' ' + x.unit : '', txt, b1, b2;
      if (x.type === 'useNew') { txt = t('adv_useNew', { name: x.name, v: num(round2(x.value)) + u, since: fmtDateTs(x.since), n: x.n }); b1 = t('adv_take'); b2 = t('adv_later'); }
      else if (x.type === 'useDiff') { txt = t('adv_useDiff', { name: x.name, set: num(x.set) + u, v: num(round2(x.value)) + u, since: fmtDateTs(x.since), n: x.n }); b1 = t('adv_take'); b2 = t('adv_keep'); }
      else if (x.type === 'useShift') { txt = t('adv_useShift', { name: x.name, w: x.windowDays, v: num(round2(x.value)) + u, long: num(round2(x.long)) + u }) + (x.expected !== null ? t('adv_expected', { e: num(round2(x.expected)) + u + '/Monat' }) : ''); b1 = t('adv_changed'); b2 = t('adv_average'); }
      else { txt = t('adv_kcalShift', { w: x.windowDays, v: num(Math.round(x.value)), long: num(Math.round(x.long)) }) + (x.expected !== null ? t('adv_expected', { e: num(Math.round(x.expected)) + ' kcal/Tag' }) : ''); b1 = t('adv_kcal_changed'); b2 = t('adv_average'); }
      return '<li class="careline"><p>' + esc(txt) + '</p><div class="btnrow"><button class="btn small primary" data-act="adv-yes" data-i="' + i + '">' + esc(b1) + '</button>' +
        '<button class="btn small" data-act="adv-no" data-i="' + i + '">' + esc(b2) + '</button></div></li>';
    }).join('') + '</ul></section>';
  }
  function adviceAct(i, yes) {
    var x = C.advice(state, today())[i]; if (!x) return;
    var list = [['advice.ack', { key: x.key, value: Math.round(x.value * 1e6) / 1e6 }]];
    if (yes) {
      var setUse = function (v) { return x.gid ? ['group.upsert', { gid: x.gid, usePerMonth: v }] : ['item.upsert', { iid: x.iid, usePerMonth: v }]; };
      if (x.type === 'useNew' || x.type === 'useDiff') list.unshift(setUse(round2(x.value)));
      if (x.type === 'useShift') {
        var from = new Date(Date.now() - x.windowDays * 86400000), iso = from.getFullYear() + '-' + ('0' + (from.getMonth() + 1)).slice(-2) + '-' + ('0' + from.getDate()).slice(-2);
        list.unshift(setUse(round2(x.value)), ['rate.reset', { key: x.gid || x.iid, date: iso }]);
      }
      if (x.type === 'kcalShift') list.unshift(['rate.reset', { key: 'kcal', date: (function () { var f = new Date(Date.now() - x.windowDays * 86400000); return f.getFullYear() + '-' + ('0' + (f.getMonth() + 1)).slice(-2) + '-' + ('0' + f.getDate()).slice(-2); })() }]);
    }
    commit(mkMany(list), t('saved_ok')).then(function () { if (yes && x.type === 'kcalShift') location.hash = '#/household'; });
  }
  function round2(x) { return Math.round(x * 100) / 100; }
  function fmtDateTs(ts) { return ts ? new Date(ts).toLocaleDateString('de-DE') : ''; }
  function suppliesCard() {
    var sp = C.supplies(state);
    if (!sp.length) return '';
    var tg = state.settings.targetMonthsUse, below = sp.filter(function (x) { return x.meetsTarget === false; }).length;
    return '<section class="card reach ' + (tg === null ? '' : below ? 'bad' : 'good') + '"><h2>' + esc(t('supplies_title')) + '</h2>' +
      '<p class="muted">' + esc(tg === null ? t('supplies_target_unset') : below ? t('supplies_below', { n: below, m: tg }) : t('supplies_ok', { m: tg })) + '</p><ul class="list">' +
      sp.slice(0, 5).map(function (x) {
        return '<li><a class="row" href="#/item/' + encodeURIComponent(x.iid) + '"><span class="grow">' + esc(x.name) + '<br><span class="muted small">' + esc(t('supplies_line2', { q: num(x.qty) + ' ' + x.unit, u: rateText(x.perMonth, x.unit) })) + '</span></span>' +
          '<span class="qty">' + esc(t('months', { n: nf1.format(C.floor1(x.months)) })) + '</span></a></li>';
      }).join('') + '</ul>' + (sp.length > 5 ? '<p><a href="#/usage">' + esc(t('usage_all')) + '</a></p>' : '') + '</section>';
  }

  function vOverview() {
    var r = C.reach(state, today()), w = C.warnings(state, today());
    var warnCard = '<section class="card"><h2>' + esc(t('warnings_title')) + ' <span class="count">' + w.length + '</span></h2>' +
      (w.length ? (function () {
        var row = function (x) {
          var cls = x.kind === 'conflict' ? 'b-conflict' : (x.kind === 'expired' || x.kind === 'careOverdue' || x.kind === 'taskOverdue' || x.kind === 'eatOver') ? 'b-bad' : 'b-warn';
          var href = x.lid ? '#/location/' + encodeURIComponent(x.lid) : '#/item/' + encodeURIComponent(x.iid);
          return '<li><a class="row" href="' + href + '"><span class="dot ' + cls + '" aria-hidden="true"></span><span class="grow"><strong>' + esc(x.name) + '</strong><br><span class="muted">' + esc(warningText(x, true)) + '</span></span><span aria-hidden="true">›</span></a></li>';
        };
        var N = 5; // die dringendsten zuerst, Rest aufklappbar
        return '<ul class="list">' + w.slice(0, N).map(row).join('') + '</ul>' +
          (w.length > N ? '<details class="more"><summary>' + esc(t('show_all_n', { n: w.length - N })) + '</summary><ul class="list">' + w.slice(N).map(row).join('') + '</ul></details>' : '');
      })() : '<p class="muted">' + esc(t('no_warnings')) + '</p>') + '</section>';
    // Reihenfolge: was zu tun ist zuerst (Warnungen), dann Reichweiten; ohne Warnungen erst die Reichweiten
    // Buchen zuerst: wer die App öffnet, will meist ein- oder ausbuchen
    var quick = '<section class="card quick" aria-label="' + esc(t('quick_title')) + '"><div class="quickgrid">' +
      '<button class="btn primary" data-act="scan-in">' + esc(t('q_in')) + '</button>' +
      '<button class="btn primary" data-act="scan-out">' + esc(t('q_out')) + '</button>' +
      '<label class="btn" for="receiptFileQ">' + esc(t('receipt_btn')) + '</label><input type="file" id="receiptFileQ" class="visually-hidden-file" accept="image/*" capture="environment">' +
      '<button class="btn" data-act="item-new">' + esc(t('q_new')) + '</button></div>' +
      '<a class="quicklink" href="#/stock">' + esc(t('q_nobarcode')) + ' ›</a></section>';
    return '<p class="brand">' + esc(t('appName')) + '</p><h1 tabindex="-1" class="sr-only">' + esc(t('nav_overview')) + '</h1>' + quick + backupBanner() +
      adviceCard() + minCard() + (w.length ? warnCard : '') + '<h2 class="sr-only">' + esc(t('reach_title')) + '</h2>' + reachCard(r.kcal) + reachCard(r.liter) + balanceCard() + suppliesCard() + (w.length ? '' : warnCard);
  }

  function vStock() {
    var locs = locByUse();
    return '<h1 tabindex="-1">' + esc(t('stock_title')) + '</h1>' +
      '<div class="toolbar"><label class="sr-only" for="q">' + esc(t('search')) + '</label><input id="q" type="search" placeholder="' + esc(t('search')) + '" value="' + esc(ui.search) + '">' +
      '<button class="btn" data-act="scan-find" aria-label="' + esc(t('scan_find')) + '">' + esc(t('scan_find_short')) + '</button>' +
      '<label class="sr-only" for="locf">' + esc(t('f_location')) + '</label><select id="locf"><option value="">' + esc(t('filter_all')) + '</option>' +
      locs.map(function (l) { return '<option value="' + esc(l.id) + '"' + (ui.loc === l.id ? ' selected' : '') + '>' + esc(F(l, 'name')) + '</option>'; }).join('') + '</select></div>' +
      '<div class="toolbar sortbar"><label for="sortf">' + esc(t('sort_label')) + '</label><select id="sortf">' +
      [['mhd', t('sort_mhd')], ['name', t('sort_name')], ['category', t('sort_category')], ['location', t('sort_location')]].map(function (o) {
        return '<option value="' + o[0] + '"' + (stockSort() === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select></div>' +
      '<div class="btnrow"><button class="btn primary" data-act="scan-in">' + esc(t('scan_in')) + '</button>' +
      '<label class="btn primary" for="receiptFile">' + esc(t('receipt_btn')) + '</label><input type="file" id="receiptFile" class="visually-hidden-file" accept="image/*" capture="environment"></div>' +
      '<button class="btn primary wide" data-act="scan-out">' + esc(t('scan_out')) + '</button>' +
      '<button class="btn wide" data-act="item-new">+ ' + esc(t('add_item')) + '</button>' +
      '<div id="stocklist">' + stockList() + '</div>';
  }
  function stockSort() { return meta.stockSort || 'mhd'; } // Wahl wird je Gerät gemerkt
  function nextMhd(it) { var b = (it.batches || []).filter(function (x) { return x.effMhd && x.qty > 0; }).sort(function (a, c) { return (a.useBy || a.effMhd) < (c.useBy || c.effMhd) ? -1 : 1; })[0]; return b ? (b.useBy || b.effMhd) : null; }
  function byMhd(a, b) { // Bestand zuerst, dann nächstes MHD (ohne MHD danach), dann Name
    var qa = a.qty > 0 ? 0 : 1, qb = b.qty > 0 ? 0 : 1; if (qa !== qb) return qa - qb;
    var ma = nextMhd(a) || '9999', mb = nextMhd(b) || '9999'; if (ma !== mb) return ma < mb ? -1 : 1;
    return F(a, 'name', '').localeCompare(F(b, 'name', ''), 'de');
  }
  function stockRow(it, lidOnly) {
    var bts = (it.batches || []).filter(function (b) { return !lidOnly || b.at === lidOnly; });
    var first = bts.filter(function (b) { return b.effMhd; })[0], nb = bts.length, mode = stockSort();
    var qty = lidOnly && (it.batches || []).length ? bts.reduce(function (a, b) { return a + b.qty; }, 0) : it.qty;
    var grp = C.groupOfItem(state, it);
    var meta = [grp ? '⟲ ' + F(grp, 'name') : '', mode === 'category' ? '' : F(it, 'category', ''), mode === 'location' ? '' : C.itemLids(it).map(locName).join(', '),
      first ? t('mhd_label') + ' ' + fmtDate(first.effMhd) : '', nb > 1 ? t('batches_n', { n: nb }) : ''].filter(Boolean).join(' · ');
    return '<li><a class="row" href="#/item/' + encodeURIComponent(it.id) + '"><span class="grow"><strong>' + esc(F(it, 'name')) + '</strong>' +
      (meta ? '<br><span class="muted">' + esc(meta) + '</span>' : '') + '<br>' + statusBadges(it) + '</span><span class="qty">' + esc(num(Math.round(qty * 1000) / 1000)) + ' ' + esc(F(it, 'unit', '')) + '</span></a></li>';
  }
  function stockList() {
    var q = ui.search.toLowerCase(), mode = stockSort();
    var items = activeSorted(state.items).filter(function (it) {
      if (ui.loc && C.itemLids(it).indexOf(ui.loc) < 0) return false;
      return !q || (F(it, 'name', '') + ' ' + F(it, 'category', '')).toLowerCase().indexOf(q) >= 0;
    });
    if (!items.length) return '<p class="muted">' + esc(t('no_items')) + '</p>';
    if (mode === 'name') return '<ul class="list">' + items.map(function (it) { return stockRow(it); }).join('') + '</ul>';
    items.sort(byMhd);
    if (mode === 'mhd') return '<ul class="list">' + items.map(function (it) { return stockRow(it); }).join('') + '</ul>';
    // Gruppen: Kategorie (Reihenfolge wie in der Auswahl) bzw. Lagerort (häufigste zuerst); Artikel in mehreren Lagerorten erscheinen bei jedem
    var groups = [], idx = {};
    function add(key, label, it, lid) { if (!(key in idx)) { idx[key] = groups.length; groups.push({ label: label, rows: [] }); } groups[idx[key]].rows.push(stockRow(it, lid)); }
    if (mode === 'category') {
      var order = categories(); items.sort(function (a, b) { var ia = order.indexOf(F(a, 'category', '')), ib = order.indexOf(F(b, 'category', '')); return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || byMhd(a, b); });
      items.forEach(function (it) { var c = F(it, 'category', ''); add('c:' + c, c || t('no_category'), it); });
    } else {
      var lorder = locByUse().map(function (l) { return l.id; });
      lorder.concat(['']).forEach(function (lid) {
        if (ui.loc && lid !== ui.loc) return;
        items.forEach(function (it) {
          var ls = C.itemLids(it); if (lid ? ls.indexOf(lid) < 0 : ls.length) return;
          var split = (it.batches || []).some(function (b) { return b.at !== (F(it, 'lid', null)); }) ? (lid || null) : undefined;
          add('l:' + lid, lid ? locName(lid) : t('no_location'), it, split);
        });
      });
    }
    return groups.map(function (g) { return '<h2 class="grouphead">' + esc(g.label) + ' <span class="muted">(' + g.rows.length + ')</span></h2><ul class="list">' + g.rows.join('') + '</ul>'; }).join('');
  }
  function bindStock() {
    var q = document.getElementById('q'), l = document.getElementById('locf');
    q.addEventListener('input', function () { ui.search = q.value; document.getElementById('stocklist').innerHTML = stockList(); });
    l.addEventListener('change', function () { ui.loc = l.value; document.getElementById('stocklist').innerHTML = stockList(); });
    var so = document.getElementById('sortf');
    so.addEventListener('change', function () { meta.stockSort = so.value; Store.setMeta({ stockSort: so.value }); document.getElementById('stocklist').innerHTML = stockList(); });
  }

  function vItem(iid) {
    var it = state.items[iid];
    if (!it || it.deleted) return '<h1 tabindex="-1">' + esc(t('nav_stock')) + '</h1><p class="muted">' + esc(t('no_items')) + '</p><a class="btn" href="#/stock">' + esc(t('back')) + '</a>';
    var unit = F(it, 'unit', ''), v = function (x) { return x === null || x === undefined ? '<span class="muted">' + esc(t('unknown')) + '</span>' : esc(num(x)); };
    var hist = it.history.slice().reverse();
    return '<p><a class="back" href="#/stock">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(F(it, 'name')) + '</h1><p>' + statusBadges(it) + '</p>' +
      suspectBanner(it) + eatBanner(it) + (it.conflict ? '<div class="banner conflict" role="alert"><p>' + esc(t('conflict_explain', { raw: num(it.raw) + ' ' + unit })) + '</p></div>' : '') +
      '<section class="card"><dl class="facts">' +
      '<dt>' + esc(t('qty_label')) + '</dt><dd class="qty">' + esc(num(it.qty)) + ' ' + esc(unit) + '</dd>' +
      '<dt>' + esc(t('f_category')) + '</dt><dd>' + esc(F(it, 'category', '')) + '</dd>' +
      '<dt>' + esc(t('f_location')) + '</dt><dd>' + esc(C.itemLids(it).map(locName).join(', ') || locName(null)) + '</dd>' +
      '<dt>' + esc(t('batches_label')) + '</dt><dd>' + batchList(it) + '</dd>' +
      '<dt>' + esc(t('f_content')) + '</dt><dd>' + (F(it, 'content', null) !== null ? esc(num(F(it, 'content')) + ' ' + (F(it, 'contentUnit', '') === 'stk' ? 'Stück' : F(it, 'contentUnit', ''))) : '<span class="muted">' + esc(t('unknown')) + '</span>') + '</dd>' +
      '<dt>' + esc(t('kcal100_label', { b: F(it, 'kcalBasis', null) || (F(it, 'contentUnit', null) === 'ml' ? 'ml' : 'g') })) + '</dt><dd>' + v(F(it, 'kcal100', null)) + (F(it, 'kcalSrc', null) ? '<br><span class="muted small">' + esc(t('source', { s: F(it, 'kcalSrc') })) + '</span>' : '') + '</dd>' +
      '<dt>' + esc(t('kcal_label')) + '</dt><dd>' + v(C.kcalPerUnit(it) === null ? null : Math.round(C.kcalPerUnit(it))) + '<br><span class="muted small">' + esc(t('calc_title') + ': ' + calcText(it)) + '</span></dd>' +
      '<dt>' + esc(t('f_barcode')) + '</dt><dd>' + (F(it, 'barcode', null) ? esc(F(it, 'barcode')) : '<span class="muted">–</span>') + '</dd>' +
      '<dt>' + esc(t('liter_label')) + '</dt><dd>' + v(C.literPerUnit(it)) + (F(it, 'liter', null) === null && C.literPerUnit(it) !== null ? ' <span class="muted small">(' + esc(t('liter_derived')) + ')</span>' : '') + '</dd>' +
      '<dt>' + esc(t('f_foodGroup').split(' (')[0]) + '</dt><dd>' + esc(t('fg_' + C.foodGroupOf(it).group)) + (C.foodGroupOf(it).auto ? ' <span class="muted small">(' + esc(t('auto_short')) + ')</span>' : '') + '</dd>' +
      (F(it, 'graceMonths', null) ? '<dt>' + esc(t('grace_label')) + '</dt><dd>' + esc(t('grace_val', { m: F(it, 'graceMonths') })) + '</dd>' : '') +
      ((F(it, 'shops', null) || []).length ? '<dt>' + esc(t('shops_label')) + '</dt><dd>' + esc(F(it, 'shops').join(', ')) + '</dd>' : '') +
      groupFacts(it) + '<dt>' + esc(t('min_label')) + '</dt><dd>' + v(C.groupOfItem(state, it) ? F(C.groupOfItem(state, it), 'minStock', null) : F(it, 'minStock', null)) + '</dd>' + usageFacts(it) + '</dl></section>' +
      '<div class="btnrow"><button class="btn primary" data-act="book" data-kind="in" data-iid="' + esc(iid) + '">+ ' + esc(t('b_in')) + '</button>' +
      '<button class="btn primary" data-act="book" data-kind="out" data-iid="' + esc(iid) + '">− ' + esc(t('b_out')) + '</button>' +
      '<button class="btn" data-act="book" data-kind="correct" data-iid="' + esc(iid) + '">= ' + esc(t('b_correct')) + '</button>' +
      (it.qty > 0 ? '<button class="btn" data-act="freeze" data-iid="' + esc(iid) + '">❄ ' + esc(t('freeze')) + '</button>' : '') + '</div>' +
      '<div class="btnrow"><button class="btn" data-act="item-edit" data-iid="' + esc(iid) + '">' + esc(t('edit')) + '</button>' +
      '<button class="btn danger-outline" data-act="item-delete" data-iid="' + esc(iid) + '">' + esc(t('delete')) + '</button></div>' +
      careSection(it) +
      '<section class="card"><h2>' + esc(t('history')) + '</h2>' + (hist.length ? '<ol class="list hist" reversed>' + hist.map(function (h) {
        var k = h.type.split('.')[1], txt = t('h_' + k, { q: num(h.data.qty) + ' ' + unit });
        var dev = h.device === device ? t('this_device') : t('h_device', { d: h.device });
        return '<li class="histrow"><span class="grow"><strong>' + esc(txt) + '</strong>' + (h.data.note ? ' – ' + esc(h.data.note) : '') + '<br><span class="muted">' + esc(fmtDateTime(h.ts) + ' · ' + dev) + '</span></span>' +
          '<button class="btn small" data-act="op-void" data-ref="' + esc(h.id) + '" data-iid="' + esc(iid) + '" aria-label="' + esc(t('void_btn') + ': ' + txt + ', ' + fmtDateTime(h.ts)) + '">' + esc(t('void_btn')) + '</button></li>';
      }).join('') + '</ol>' : '<p class="muted">' + esc(t('no_history')) + '</p>') + '</section>';
  }

  function batchList(it) {
    var bts = it.batches || [], unit = F(it, 'unit', ''), td = today();
    if (!bts.length) return '<span class="muted">–</span>';
    return '<ul class="batches">' + bts.map(function (bt) {
      var ub = bt.useBy || bt.effMhd, dl = ub ? C.daysBetween(td, ub) : null;
      var b = dl === null ? '' : dl < 0 ? ' ' + badge('b-bad', t('st_expired')) : dl <= state.settings.expiryWarnDays ? ' ' + badge('b-warn', t('st_expiring')) : '';
      return '<li>' + esc(batchLabel(bt, unit)) + b + '</li>';
    }).join('') + '</ul>';
  }
  function calcText(it) {
    var x = C.kcalExplain(it), r = function (n) { return num(Math.round(n * 10) / 10); };
    if (x.method === 'direct') return t('calc_direct', { v: r(x.value) });
    if (x.method === 'zero') return t('calc_zero');
    if (x.method === 'calc' || x.method === 'unit') return t('calc_' + x.method, { k: r(x.k100), u: x.unit, c: r(x.content), v: r(x.value) });
    return t('calc_' + x.reason, { k: x.k100 === undefined ? '' : r(x.k100), u: x.unit || '', b: x.basis || '' });
  }
  function suspectBanner(it) {
    var sp = C.kcalSuspect(it);
    if (!sp) return '';
    return '<div class="banner" role="status"><p>' + esc(t('suspect', { v: num(sp.value), c: num(sp.content), u: sp.unit, p: num(Math.round(sp.per100 * 10) / 10) })) + '</p>' +
      '<button class="btn primary" data-act="suspect-fix" data-iid="' + esc(it.id) + '">' + esc(t('suspect_fix', { v: num(sp.value), u: sp.unit })) + '</button></div>';
  }
  function eatBanner(it) {
    var e = C.eatPlan(state, today()).filter(function (x) { return x.iid === it.id; })[0];
    if (e) return '<div class="banner' + (e.surplus > 0 ? ' bad' : '') + '" role="status"><p>' + esc(warningText(Object.assign({ kind: e.surplus > 0 ? 'eatOver' : 'eatSoon' }, e))) + '</p></div>';
    return '';
  }
  function groupUnit(it) { var gr = C.groupOfItem(state, it); return gr ? C.units(state).filter(function (u) { return u.group && u.gid === gr.id; })[0] : null; }
  function groupFacts(it) {
    var un = groupUnit(it); if (!un) return '';
    return '<dt>' + esc(t('f_group').split(' (')[0]) + '</dt><dd>' + esc(t('group_info', { g: un.name, n: un.members.length, q: num(un.qty) + ' ' + un.unit })) +
      '<br><span class="muted small">' + un.members.map(function (m) { return m.id === it.id ? esc(F(m, 'name')) : '<a href="#/item/' + encodeURIComponent(m.id) + '">' + esc(F(m, 'name')) + '</a>'; }).join(' · ') + '</span>' +
      (un.mixedUnits ? '<br><span class="muted small">' + esc(t('group_mixed')) + '</span>' : '') + '</dd>';
  }
  function usageFacts(it) {
    var un = groupUnit(it), u = C.usageStats(state, it.id, today()), set = un ? un.usePerMonth : F(it, 'usePerMonth', null), unit = F(it, 'unit', '');
    it = un ? { qty: un.qty, batches: un.batches } : it;
    var learned = usageText(u, unit);
    return '<dt>' + esc(t('usage_label')) + '</dt><dd>' + (set !== null ? esc(t('usage_set2', { v: rateText(set, unit) })) + ' · ' + esc(t('months', { n: nf1.format(C.floor1(it.qty / set)) })) + '<br>' : '') +
      '<span class="muted small">' + esc(learned) + '</span>' +
      (set === null && u.longPerMonth === null && it.qty > 0 && (it.batches || []).some(function (b) { return b.effMhd; }) ? '<br><span class="muted small">' + esc(t('eat_norate')) + '</span>' : '') + '</dd>';
  }
  function careSection(it) {
    var cs = C.careStatus(it, state.settings, today());
    if (!cs.length && !it.careHistory.length) return '';
    var rows = cs.map(function (c) {
      var cls = c.state === 'overdue' ? 'b-bad' : c.state === 'ok' ? 'b-good' : 'b-warn';
      var stateTxt = c.state === 'unknown' ? t('care_missing') : c.state === 'overdue' ? t('w_careOverdue_' + c.kind, { n: -c.days }) : c.state === 'soon' ? t('w_careSoon_' + c.kind, { n: c.days }) : t('care_ok');
      return '<li class="careline"><p><strong>' + esc(t('care_' + c.kind)) + '</strong> <span class="muted">(' + esc(t('care_every', { n: c.months })) + ')</span><br>' +
        esc(c.last ? t('care_last', { d: fmtDate(c.last) }) : t('care_never')) + (c.due ? ' · ' + esc(t('care_next', { d: fmtDate(c.due) })) : '') + '<br>' + badge(cls, stateTxt) + '</p>' +
        '<button class="btn small" data-act="care" data-kind="' + c.kind + '" data-iid="' + esc(it.id) + '">' + esc(t('care_done_' + c.kind)) + '</button></li>';
    }).join('');
    var hist = it.careHistory.slice().sort(function (a, b) { return a.data.date < b.data.date ? 1 : -1; }).map(function (h) {
      return '<li>' + esc(t('care_history', { k: t('care_' + h.data.kind), d: fmtDate(h.data.date) })) + (h.data.note ? ' – ' + esc(h.data.note) : '') + '</li>';
    }).join('');
    return '<section class="card"><h2>' + esc(t('care_title')) + '</h2><ul class="list">' + rows + '</ul>' + (hist ? '<ul class="sub">' + hist + '</ul>' : '') + '</section>';
  }
  function careDialog(iid, kind) {
    var it = state.items[iid]; if (!it || it.deleted) return;
    return openDialog({
      title: t('care_done_' + kind), submitLabel: t('save'),
      body: '<p class="muted">' + esc(F(it, 'name')) + '</p>' + field({ name: 'date', label: t('care_date'), type: 'date', value: today(), required: true }) + field({ name: 'note', label: t('f_note') }),
      onSubmit: function (f) {
        var dt = val(f, 'date');
        if (!C.isDate(dt)) return { date: t('err_date') };
        if (dt > today()) return { date: t('err_future') };
        var d = { iid: iid, kind: kind, date: dt }; if (val(f, 'note')) d.note = val(f, 'note');
        return commit([mk('care.done', d)], t('saved_ok'));
      }
    });
  }

  function vShop() {
    var l = C.shoppingList(state, today()), sel = ui.shop === undefined ? (meta.shopFilter || '') : ui.shop; ui.shop = sel;
    var shops = shopsByUse(), has = function (x) { return sel === '' ? true : sel === '-' ? !x.shops.length : x.shops.some(function (n) { return n.toLowerCase() === sel.toLowerCase(); }); };
    var cnt = function (pred) { return l.auto.filter(pred).length + l.manual.filter(function (m) { return !m.done && pred(m); }).length; };
    if (sel && sel !== '-' && !shops.some(function (n) { return n.toLowerCase() === sel.toLowerCase(); })) { sel = ''; ui.shop = ''; }
    var tag = function (x) { return sel === '' && x.shops.length ? ' · ' + x.shops.join(', ') : ''; };
    var full = l; l = { auto: l.auto.filter(has), manual: l.manual.filter(has) };
    return '<h1 tabindex="-1">' + esc(t('shop_title')) + '</h1>' +
      (shops.length ? '<div class="toolbar sortbar"><label for="shopf">' + esc(t('shop_filter')) + '</label><select id="shopf">' +
        [['', t('shop_all')]].concat(shops.map(function (n) { return [n, n]; }), [['-', t('shop_none')]]).map(function (o) {
          var c = o[0] === '' ? cnt(function () { return true; }) : o[0] === '-' ? cnt(function (x) { return !x.shops.length; }) : cnt(function (x) { return x.shops.some(function (n) { return n.toLowerCase() === o[0].toLowerCase(); }); });
          return '<option value="' + esc(o[0]) + '"' + (o[0].toLowerCase() === sel.toLowerCase() ? ' selected' : '') + '>' + esc(t('shop_count', { n: o[1], c: c })) + '</option>';
        }).join('') + '</select></div>' : '') +
      '<section class="card"><h2>' + esc(t('shop_auto')) + '</h2>' + (l.auto.length ? '<ul class="list">' + l.auto.map(function (a) {
        return '<li class="row"><span class="grow"><strong>' + esc(a.name) + '</strong><br><span class="muted">' + esc(t(a.reason === 'target' ? 'shop_need_target' : 'shop_need', { q: num(a.qty) + ' ' + a.unit, m: state.settings.targetMonthsUse }) + (a.members ? '' : tag(a))) + '</span>' +
          (a.mhd ? '<br><span class="small">' + esc(t('shop_mhd', { a: fmtDate(a.mhd.min), b: fmtDate(a.mhd.ideal) })) + '</span>' : '') +
          (a.members ? '<br><span class="muted small">' + esc(a.members.filter(has).map(function (m) { return m.name + (sel === '' && m.shops.length ? ' (' + m.shops.join(', ') + ')' : ''); }).join(' · ')) + '</span>' : '') + '</span>' +
          '<button class="btn small" data-act="' + (a.gid ? 'group-in' : 'book') + '" data-kind="in" data-iid="' + esc(a.iid) + '" data-gid="' + esc(a.gid || '') + '" data-qty="' + a.qty + '" aria-label="' + esc(t('shop_book') + ': ' + a.name) + '">' + esc(t('shop_book')) + '</button></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('shop_empty')) + '</p>') + '</section>' +
      '<p><a class="btn wide" href="#/minplan">' + esc(t('mp_check')) + '</a></p>' +
      '<section class="card"><h2>' + esc(t('shop_manual')) + '</h2><button class="btn primary wide" data-act="shop-add">+ ' + esc(t('shop_add')) + '</button>' +
      (l.manual.length ? '<ul class="list">' + l.manual.map(function (m) {
        var id = 'sd_' + m.sid, detail = [m.qty !== null ? num(m.qty) + ' ' + m.unit : '', m.note, sel === '' ? m.shops.join(', ') : ''].filter(Boolean).join(' · ');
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
      field({ name: 'targetDaysWater', label: t('target_days_water'), type: 'int', value: state.settings.targetDaysWater, hint: t('target_days_water_hint') }) +
      field({ name: 'targetMonthsUse', label: t('target_months_use'), type: 'int', value: state.settings.targetMonthsUse, hint: t('target_months_use_hint') }) +
      '<button class="btn primary" type="submit">' + esc(t('save')) + '</button></form></section>' +
      '<section class="card"><h2>' + esc(t('household_title')) + ' <span class="count">' + ps.length + '</span></h2>' +
      '<button class="btn primary wide" data-act="person-new">+ ' + esc(t('person_add')) + '</button>' +
      (ps.length ? '<ul class="list">' + ps.map(function (p) {
        var pk = C.personKcal(p, today()), kt = pk.kcal === null ? t('unknown') + ' kcal' : pk.source === 'own' ? t('p_kcal_own', { k: num(pk.kcal) }) : t('p_kcal_dge', { k: num(pk.kcal), a: pk.age });
        return '<li class="row"><span class="grow"><strong>' + esc(F(p, 'name')) + '</strong><br><span class="muted">' + esc(kt + ' · ' + v(F(p, 'liter', null), 'l')) + '</span></span>' +
          '<button class="btn small" data-act="person-edit" data-pid="' + esc(p.id) + '" aria-label="' + esc(t('edit') + ': ' + F(p, 'name')) + '">' + esc(t('edit')) + '</button>' +
          '<button class="btn small danger-outline" data-act="person-delete" data-pid="' + esc(p.id) + '" aria-label="' + esc(t('delete') + ': ' + F(p, 'name')) + '">✕</button></li>';
      }).join('') + '</ul><p class="hint">' + esc(t('p_src', { s: C.DGE_SRC })) + '</p>' : '<p class="muted">' + esc(t('no_persons')) + '</p>') +
      (r.kcal.need !== null || r.liter.need !== null ? '<p class="muted">' + esc(t('need_per_day', { need: (r.kcal.need !== null ? num(r.kcal.need) + ' kcal' : t('not_ratable')) + ' · ' + (r.liter.need !== null ? num(r.liter.need) + ' l' : t('not_ratable')) })) + '</p>' : '') +
      '</section>';
  }

  function vMore() {
    return '<h1 tabindex="-1">' + esc(t('more_title')) + '</h1><ul class="list card">' +
      '<li><a class="row" href="#/locations"><span class="grow">' + esc(t('locations_title')) + '</span><span aria-hidden="true">›</span></a></li>' +
      '<li><a class="row" href="#/usage"><span class="grow">' + esc(t('usage_title')) + '</span><span aria-hidden="true">›</span></a></li>' +
      '<li><a class="row" href="#/minplan"><span class="grow">' + esc(t('mp_check')) + '</span><span aria-hidden="true">›</span></a></li>' +
      '<li><a class="row" href="#/mindays"><span class="grow">' + esc(t('md_title')) + '</span><span aria-hidden="true">›</span></a></li>' +
      '<li><a class="row" href="#/settings"><span class="grow">' + esc(t('settings_title')) + '</span><span aria-hidden="true">›</span></a></li>' +
      '<li><a class="row" href="tests.html"><span class="grow">' + esc(t('tests_link')) + '</span><span aria-hidden="true">›</span></a></li></ul>' +
      '<section class="card"><h2>' + esc(t('info_title')) + '</h2><p class="muted">' + esc(t('info_device', { d: device })) + '<br>' + esc(t('info_ops', { n: ops.length })) + '<br>' +
      esc(t('info_version', { v: C.FORMAT_VERSION })) + '<br>App ' + esc(APP_VERSION) + '</p><p class="muted small">' + esc(t('bls_source', { s: window.BLS ? BLS.source : '' })) + '</p></section>';
  }

  /* ---------- Mindestbestand: Vorschläge und Tage je Kategorie ---------- */
  function minCard() {
    var n = C.minSuggestions(state, today()).filter(function (x) { return x.extreme && !x.dismissed; }).length;
    if (!n) return '';
    return '<section class="card advice"><p>' + esc(t('mp_card', { n: n })) + '</p><a class="btn small primary" href="#/minplan">' + esc(t('mp_card_btn')) + '</a></section>';
  }
  function mpBasis(x) {
    var r = num(round2(x.perMonth)) + (x.unit ? ' ' + x.unit : ''), s = t(x.src === 'set' ? 'mp_src_set' : 'mp_src_learned');
    return x.mode === 'mhd' ? t('mp_basis_mhd', { r: r, s: s, h: x.shelf, n: x.nShelf, e: x.nShelf === 1 ? 'Einlagerung' : 'Einlagerungen', l: x.lead }) : t('mp_basis_days', { r: r, s: s, d: x.days, c: x.category || '–' });
  }
  function vMinPlan() {
    var sg = C.minSuggestions(state, today());
    return '<p><a class="back" href="#/shop">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(t('mp_title')) + '</h1>' +
      '<p class="muted">' + esc(t('mp_intro')) + '</p><p><a href="#/mindays">' + esc(t('mp_days_link')) + ' ›</a></p>' +
      (sg.length ? '<form id="minPlanForm" class="card" novalidate><div class="field check"><input type="checkbox" id="mpAll"> <label for="mpAll"><strong>' + esc(t('mp_all')) + '</strong></label></div><ul class="list">' +
        sg.map(function (x, i) {
          return '<li><div class="row mprow"><input type="checkbox" name="mp" value="' + i + '" id="mp' + i + '"><label class="grow" for="mp' + i + '"><strong>' + esc(x.name) + '</strong>' +
            (x.extreme ? ' ' + badge('b-warn', t('mp_extreme')) : '') + '<br>' + esc(t('mp_row', { a: x.cur === null ? t('none_short') : num(x.cur), b: num(x.sugg), u: x.unit })) +
            '<br><span class="muted small">' + esc(mpBasis(x)) + '</span></label></div></li>';
        }).join('') + '</ul><div class="btnrow"><button class="btn primary" type="submit" id="mpApply" disabled>' + esc(t('mp_apply', { n: 0 })) + '</button>' +
        '<button class="btn" type="button" data-act="mp-dismiss">' + esc(t('mp_dismiss')) + '</button></div></form>'
        : '<p class="muted card">' + esc(t('mp_none', { d: state.settings.adviceMinDays })) + '</p>');
  }
  var MD_VALS = (function () { var v = [], i; for (i = 1; i <= 90; i++) v.push(i); for (i = 95; i <= 365; i += 5) v.push(i); for (i = 370; i <= 990; i += 10) v.push(i); v.push(999); return v; })();
  function mdCats() { return C.CATEGORIES.concat(categories().filter(function (c) { return C.CATEGORIES.indexOf(c) < 0; })); }
  function vMinDays() {
    return '<p><a class="back" href="#/more">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(t('md_title')) + '</h1>' +
      '<p class="muted">' + esc(t('md_intro', { d: C.MIN_DAYS_DEFAULT })) + '</p><form id="minDaysForm" class="card mdlist" novalidate>' +
      mdCats().map(function (c, i) { return field({ name: 'md' + i, label: c, type: 'num', wheel: true, noEmpty: true, wheelVals: MD_VALS, value: C.minDaysFor(state, c) }); }).join('') +
      '<div class="btnrow mdsave"><button class="btn primary wide" type="submit">' + esc(t('md_save')) + '</button></div></form>';
  }
  function mpSelected(f) { return Array.prototype.filter.call(f.querySelectorAll('input[name=mp]'), function (c) { return c.checked; }).map(function (c) { return Number(c.value); }); }
  document.addEventListener('change', function (ev) {
    var f = ev.target.form; if (!f || f.id !== 'minPlanForm') return;
    if (ev.target.id === 'mpAll') f.querySelectorAll('input[name=mp]').forEach(function (c) { c.checked = ev.target.checked; });
    else { var all = f.querySelectorAll('input[name=mp]'); f.querySelector('#mpAll').checked = Array.prototype.every.call(all, function (c) { return c.checked; }); }
    var n = mpSelected(f).length, b = f.querySelector('#mpApply'); b.disabled = !n; b.textContent = t('mp_apply', { n: n });
  });
  function mpCommit(sel) { // markierte übernehmen, übrige als gesehen merken (keine automatische Meldung mehr, bis sich der Vorschlag ändert)
    var sg = C.minSuggestions(state, today()), list = [];
    sg.forEach(function (x, i) {
      if (sel.indexOf(i) >= 0) list.push(x.gid ? ['group.upsert', { gid: x.gid, minStock: x.sugg }] : ['item.upsert', { iid: x.iid, minStock: x.sugg }]);
      else if (!x.dismissed) list.push(['advice.ack', { key: x.key, value: x.sugg }]);
    });
    if (list.length) commit(mkMany(list), sel.length ? t('mp_applied', { n: sel.length }) : t('saved_ok'));
  }
  function vLocations() {
    var ls = activeSorted(state.locations);
    return '<p><a class="back" href="#/more">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(t('locations_title')) + '</h1>' +
      '<button class="btn primary wide" data-act="loc-new">+ ' + esc(t('location_add')) + '</button>' +
      (ls.length ? '<ul class="list card">' + ls.map(function (l) {
        var n = C.active(state.items).filter(function (it) { return C.itemLids(it).indexOf(l.id) >= 0; }).length;
        var tks = C.taskList(state, today(), l.id), due = tks.filter(function (x) { return x.state !== 'ok'; }).length;
        return '<li><a class="row" href="#/location/' + encodeURIComponent(l.id) + '"><span class="grow"><strong>' + esc(F(l, 'name')) + '</strong><br><span class="muted">' + n + ' ' + esc(t('imp_items')) +
          (tks.length ? ' · ' + tks.length + ' ' + esc(t('tasks_title')) : '') + '</span>' + (due ? '<br>' + badge('b-warn', t('tasks_due', { n: due })) : '') + '</span><span aria-hidden="true">›</span></a></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('no_locations')) + '</p>');
  }

  var MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
  function bars(rows, unit) {
    var max = rows.reduce(function (m, r) { return Math.max(m, r.value); }, 0) || 1;
    return '<ul class="bars">' + rows.map(function (r) {
      var p = r.ym.split('-');
      return '<li><span class="bl">' + MONTHS[Number(p[1]) - 1] + ' ' + p[0].slice(2) + '</span><span class="bt"><span class="bf" data-w="' + Math.round(r.value / max * 100) + '"></span></span><span class="bv">' + esc(num(Math.round(r.value)) + (unit ? ' ' + unit : '')) + '</span></li>';
    }).join('') + '</ul>';
  }
  function vUsage() {
    var td = today(), ku = C.kcalUsage(state, td), sf = C.seasonFactors(state, td), sp = C.supplies(state);
    var items = activeSorted(state.items).map(function (it) { return { it: it, u: C.usageStats(state, it.id, td) }; }).filter(function (x) { return x.u.n > 0; });
    return '<p><a class="back" href="#/more">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(t('usage_title')) + '</h1>' +
      '<section class="card"><h2>' + esc(t('usage_kcal_month')) + '</h2>' +
      (ku.longPerDay !== null ? '<p>' + esc(t('kcal_used', { k: num(Math.round(ku.longPerDay)) })) + (ku.recentPerDay !== null ? '<br><span class="muted">' + esc(t('usage_recent_kcal', { w: ku.windowDays, k: num(Math.round(ku.recentPerDay)) })) + '</span>' : '') + '</p>' : '<p class="muted">' + esc(t('usage_kcal_few', { d: state.settings.adviceMinDays })) + '</p>') +
      bars(C.monthly(state, 'kcal', td, 12), 'kcal') + '<p class="hint">' + esc(t('usage_kcal_hint')) + '</p></section>' +
      '<section class="card"><h2>' + esc(t('season_title')) + '</h2>' + (sf ? '<p>' + sf.map(function (f, i) { return MONTHS[i] + ' ' + (f >= 1 ? '+' : '−') + Math.abs(Math.round((f - 1) * 100)) + ' %'; }).join(' · ') + '</p><p class="hint">' + esc(t('season_active')) + '</p>' : '<p class="muted">' + esc(t('season_inactive')) + '</p>') + '</section>' +
      '<section class="card"><h2>' + esc(t('usage_items')) + '</h2>' + (items.length ? '<ul class="list">' + items.map(function (x) {
        var unit = F(x.it, 'unit', ''), set = F(x.it, 'usePerMonth', null);
        return '<li><a class="row" href="#/item/' + encodeURIComponent(x.it.id) + '"><span class="grow"><strong>' + esc(F(x.it, 'name')) + '</strong><br><span class="muted small">' +
          esc(usageText(x.u, unit) +
          (set !== null ? ' · ' + t('usage_set2', { v: rateText(set, unit) }) : '')) + '</span></span><span aria-hidden="true">›</span></a></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('usage_none')) + '</p>') + '</section>' +
      (sp.length ? '<section class="card"><h2>' + esc(t('supplies_title')) + '</h2><ul class="list">' + sp.map(function (x) {
        return '<li class="row"><span class="grow">' + esc(x.name) + '</span><span class="qty">' + esc(t('months', { n: nf1.format(C.floor1(x.months)) })) + '</span></li>'; }).join('') + '</ul></section>' : '');
  }
  function vLocation(lid) {
    var l = state.locations[lid];
    if (!l || l.deleted) return '<p><a class="back" href="#/locations">‹ ' + esc(t('back')) + '</a></p><p class="muted">' + esc(t('no_locations')) + '</p>';
    var tks = C.taskList(state, today(), lid), n = C.active(state.items).filter(function (it) { return C.itemLids(it).indexOf(lid) >= 0; });
    return '<p><a class="back" href="#/locations">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(F(l, 'name')) + '</h1>' +
      '<section class="card"><h2>' + esc(t('tasks_title')) + '</h2><p class="hint">' + esc(t('tasks_hint')) + '</p>' +
      (tks.length ? '<ul class="list">' + tks.map(function (c) {
        var cls = c.state === 'overdue' ? 'b-bad' : c.state === 'ok' ? 'b-good' : 'b-warn';
        var st = c.state === 'unknown' ? t('care_missing') : c.state === 'overdue' ? t('w_taskOverdue', { n: -c.days }) : c.state === 'soon' ? t('w_taskSoon', { n: c.days }) : t('care_ok');
        var hist = c.history.slice().sort(function (a, b) { return a.data.date < b.data.date ? 1 : -1; }).slice(0, 5).map(function (h) {
          return '<li>' + esc(t('task_hist', { d: fmtDate(h.data.date) })) + (h.data.note ? ' – ' + esc(h.data.note) : '') + '</li>'; }).join('');
        return '<li class="careline"><p><strong>' + esc(c.name) + '</strong> <span class="muted">(' + esc(t('care_every', { n: c.months })) + ')</span><br>' +
          esc(c.last ? t('care_last', { d: fmtDate(c.last) }) : t('care_never')) + (c.due ? ' · ' + esc(t('care_next', { d: fmtDate(c.due) })) : '') + '<br>' + badge(cls, st) + '</p>' +
          '<div class="btnrow"><button class="btn small primary" data-act="task-done" data-tid="' + esc(c.tid) + '">' + esc(t('task_done')) + '</button>' +
          '<button class="btn small" data-act="task-edit" data-tid="' + esc(c.tid) + '" aria-label="' + esc(t('edit') + ': ' + c.name) + '">' + esc(t('edit')) + '</button>' +
          '<button class="btn small danger-outline" data-act="task-delete" data-tid="' + esc(c.tid) + '" aria-label="' + esc(t('delete') + ': ' + c.name) + '">✕</button></div>' +
          (hist ? '<ul class="sub">' + hist + '</ul>' : '') + '</li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('no_tasks')) + '</p>') +
      '<button class="btn primary wide" data-act="task-new" data-lid="' + esc(lid) + '">+ ' + esc(t('task_add')) + '</button></section>' +
      '<section class="card"><h2>' + esc(t('imp_items')) + ' <span class="count">' + n.length + '</span></h2>' + (n.length ? '<ul class="list">' + n.map(function (it) {
        return '<li><a class="row" href="#/item/' + encodeURIComponent(it.id) + '"><span class="grow">' + esc(F(it, 'name')) + '</span><span class="qty">' + esc(num(it.qty) + ' ' + F(it, 'unit', '')) + '</span></a></li>'; }).join('') + '</ul>' : '') + '</section>' +
      '<div class="btnrow"><button class="btn" data-act="loc-edit" data-lid="' + esc(lid) + '">' + esc(t('edit')) + '</button>' +
      '<button class="btn danger-outline" data-act="loc-delete" data-lid="' + esc(lid) + '">' + esc(t('delete')) + '</button></div>';
  }
  function taskForm(lid, tk) {
    var isNew = !tk;
    return openDialog({
      title: t(isNew ? 'task_new' : 'task_edit'),
      body: field({ name: 'tname', label: t('task_name'), required: true, value: F(tk, 'name', ''), list: 'dl_task', autofocus: true }) +
        datalist('dl_task', [t('task_s_clean'), t('task_s_water'), t('task_s_defrost'), t('task_s_check')]) +
        field({ name: 'months', label: t('task_months'), type: 'int', required: true, value: F(tk, 'months', '') }) +
        (isNew ? field({ name: 'last', label: t('task_last'), type: 'date' }) : ''),
      onSubmit: function (f) {
        var e = {}, name = val(f, 'tname'), m = optInt(f, 'months', e, 1, 240), last = isNew ? val(f, 'last') : '';
        if (!name) e.tname = t('err_required');
        if (m === null) e.months = t('err_required');
        if (last && !C.isDate(last)) e.last = t('err_date'); else if (last && last > today()) e.last = t('err_future');
        if (hasErr(e)) return e;
        var tid = isNew ? nid('t') : tk.id, list = [['task.upsert', { tid: tid, lid: lid, name: name, months: m }]];
        if (last) list.push(['task.done', { tid: tid, date: last }]);
        return commit(mkMany(list), t('saved_ok'));
      }
    });
  }
  function taskDoneDialog(tid) {
    var tk = state.tasks[tid]; if (!tk || tk.deleted) return;
    return openDialog({
      title: t('task_done_title', { n: F(tk, 'name') }), submitLabel: t('save'),
      body: field({ name: 'date', label: t('care_date'), type: 'date', value: today(), required: true }) + field({ name: 'note', label: t('f_note') }),
      onSubmit: function (f) {
        var dt = val(f, 'date');
        if (!C.isDate(dt)) return { date: t('err_date') };
        if (dt > today()) return { date: t('err_future') };
        var d = { tid: tid, date: dt }; if (val(f, 'note')) d.note = val(f, 'note');
        return commit([mk('task.done', d)], t('saved_ok'));
      }
    });
  }

  function vSettings() {
    var s = state.settings, canShare = !!(navigator.canShare && window.File);
    return '<p><a class="back" href="#/more">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(t('settings_title')) + '</h1>' +
      '<section class="card"><h2>Updates</h2><div id="updSettings"></div></section>' + '<section class="card"><form id="settingsForm" novalidate>' +
      field({ name: 'expiryWarnDays', label: t('s_expiry'), type: 'int', value: s.expiryWarnDays }) +
      field({ name: 'backupReminderDays', label: t('s_backupDays'), type: 'int', value: s.backupReminderDays }) +
      field({ name: 'adviceDeviation', label: t('s_adviceDev'), type: 'int', value: s.adviceDeviation }) +
      field({ name: 'adviceMinDays', label: t('s_adviceDays'), type: 'int', value: s.adviceMinDays }) +
      field({ name: 'countExpired', label: t('s_countExpired'), type: 'checkbox', value: s.countExpired }) +
      field({ name: 'theme', label: t('s_theme'), type: 'select', value: meta.theme || 'auto', options: [['auto', t('theme_auto')], ['light', t('theme_light')], ['dark', t('theme_dark')]] }) +
      '<button class="btn primary" type="submit">' + esc(t('save')) + '</button></form></section>' +
      '<section class="card"><h2>' + esc(t('export_title')) + '</h2>' + (meta.lastExport ? '<p class="muted">' + esc(t('backup_hint', { when: fmtDateTime(meta.lastExport) }).split('.')[0]) + '.</p>' : '<p class="muted">' + esc(t('backup_never')) + '</p>') +
      '<div class="btnrow"><button class="btn primary" data-act="export">' + esc(t('export_btn')) + '</button>' +
      (canShare ? '<button class="btn" data-act="export-share">' + esc(t('export_share')) + '</button>' : '') + '</div>' +
      '<div class="btnrow"><label class="btn" for="importFile">' + esc(t('import_btn')) + '</label><input type="file" id="importFile" class="visually-hidden-file" accept="application/json,.json"></div></section>' +
      '<section class="card"><h2>' + esc(t('recog_title')) + '</h2><p class="muted">' + esc(t('off_privacy')) + '</p><p class="muted">' + esc(t('ocr_info')) + '</p>' +
      '<button class="btn" data-act="ocr-preload">' + esc(t('ocr_preload')) + '</button><p class="muted small">' + esc(t('bls_source', { s: window.BLS ? BLS.source : '' })) + '</p></section>' +
      '<section class="card"><h2>' + esc(t('test_title')) + '</h2><p class="muted">' + esc(t('sim_conflict_hint')) + '</p><button class="btn" data-act="sim-conflict">' + esc(t('sim_conflict')) + '</button></section>' +
      '<section class="card"><h2>' + esc(t('reset_title')) + '</h2><button class="btn danger" data-act="reset">' + esc(t('reset_btn')) + '</button></section>';
  }

  /* ================= Aktionen ================= */
  function categories() { // eigene (angelegte) Kategorien und solche, die an Artikeln hängen
    var set = {}; C.active(state.items).forEach(function (it) { var c = F(it, 'category', ''); if (c) set[c] = 1; });
    C.active(state.categories).forEach(function (c) { set[F(c, 'name', '')] = 1; });
    return Object.keys(set).filter(Boolean).sort(function (a, b) { return a.localeCompare(b, 'de'); });
  }
  function itemForm(it, pre) {
    pre = pre || {};
    var isNew = !it, created = null, next = false, frzGet = null, camPre = null;
    function g(k, d) { return pre[k] !== undefined ? pre[k] : F(it, k, d); }
    function nv(x) { return x === null || x === undefined ? '' : String(x).replace('.', ','); }
    // Lagerorte: am häufigsten genutzte oben; bei neuem Artikel ist der zuletzt verwendete vorausgewählt
    var locs = locByUse().map(function (l) { return [l.id, F(l, 'name')]; });
    var lastLid = '';
    if (isNew && pre.lid === undefined) {
      var lastTs = -1;
      ops.forEach(function (o) { if (o.type === 'item.upsert' && o.data && o.data.lid && o.ts >= lastTs && state.locations[o.data.lid] && !state.locations[o.data.lid].deleted) { lastTs = o.ts; lastLid = o.data.lid; } });
    }
    var units = ['Packung', 'Glas', 'Dose', 'Tetrapack', 'Flasche', 'Stück', 'Beutel', 'Tube', 'Kanister', 'kg', 'g', 'l', 'ml'];
    C.active(state.items).forEach(function (x) { var u = F(x, 'unit', ''); if (u && units.indexOf(u) < 0) units.push(u); });
    var cats = C.CATEGORIES.concat(categories().filter(function (c) { return C.CATEGORIES.indexOf(c) < 0; }));
    var cur = g('category', '');
    if (cur && cats.indexOf(cur) < 0) cats.push(cur);
    // Zuletzt genutzte Kategorien oben, absteigend nach letzter Nutzung; ungenutzte danach in Standardreihenfolge
    cats = byRecent(cats, String, lastUse(function (o) { return o.type === 'item.upsert' && o.data && o.data.category; }));
    var curUnit = isNew ? (g('unit', '') || 'Packung') : g('unit', '');
    var curG = it ? C.groupOfItem(state, it) : null;
    if (curUnit && units.indexOf(curUnit) < 0) units.push(curUnit);
    units = byRecent(units, String, lastUse(function (o) { return o.type === 'item.upsert' && o.data && o.data.unit; }));
    var src = g('kcalSrc', null), literAuto = false;
    var body = (pre.notice ? '<p class="note" role="status">' + esc(pre.notice) + '</p>' : '') +
      // Fotos auslesen nur, wenn der Strichcode in keiner Datenbank gefunden wurde
      (pre.showPhotos ? '<fieldset class="photos"><legend>' + esc(t('photo_read')) + '</legend><p class="hint">' + esc(t('photo_hint')) + '</p>' +
      '<div class="btnrow"><label class="btn" for="photoFront">' + esc(t('photo_front')) + '</label><input type="file" id="photoFront" class="visually-hidden-file" accept="image/*" capture="environment">' +
      '<label class="btn" for="photoBack">' + esc(t('photo_back')) + '</label><input type="file" id="photoBack" class="visually-hidden-file" accept="image/*" capture="environment"></div>' +
      '<p class="hint" id="photoStatus" role="status" aria-live="polite"></p></fieldset>' : '') +
      field({ name: 'name', label: t('f_name'), required: true, value: g('name', ''), autofocus: !pre.focusQty, hint: t('hint_bls') }) +
      '<div id="blsBox" class="suggest"></div>' +
      (isNew ? '<div class="pair qtydate">' + field({ name: 'qty', label: t('f_qty_short'), type: 'num', wheel: true, value: nv(pre.qty) }) +
        field({ name: 'mhd', label: t('mhd_label'), type: 'date', value: pre.mhd || '' }) + '</div>'
        : (F(it, 'mhd', null) ? field({ name: 'mhd', label: t('f_mhd_legacy'), type: 'date', value: F(it, 'mhd', '') }) : '')) +
      field({ name: 'lid', label: t('f_location'), type: 'select', value: lastLid || g('lid', ''), options: [['', t('f_none')]].concat(locs) }) +
      (isNew ? freezeIntakeHtml() : '') +
      field({ name: 'category', label: t('f_category'), type: 'select', value: cur, options: [['', t('f_none')]].concat(cats.map(function (c) { return [c, c]; }), [['__newcat', t('cat_new')]]) }) +
      '<div id="newCatBox" hidden>' + field({ name: 'newcat', label: t('cat_new_label') }) + '</div>' +
      field({ name: 'foodGroup', label: t('f_foodGroup'), type: 'select', value: g('foodGroup', null) || '', hint: t('hint_foodGroup'),
        options: [['', t('fg_auto', { g: t('fg_' + C.foodGroupOf(it || { fields: { name: pre.name || '', category: pre.category || '', kcalSrc: pre.kcalSrc || null } }).group) })]].concat(C.FG_KEYS.map(function (k) { return [k, t('fg_' + k)]; })) }) +
      '<div class="grid2"><div>' + field({ name: 'unit', label: t('f_unit'), type: 'select', value: curUnit, options: (curUnit ? [] : [['', t('f_none')]]).concat(units.map(function (u) { return [u, u]; }), [['__newunit', t('unit_new')]]) }) +
      '<div id="newUnitBox" hidden>' + field({ name: 'newunit', label: t('unit_new_label'), hint: t('hint_unit_new') }) + '</div></div>' +
      '<div class="pair">' + field({ name: 'content', label: t('f_content'), type: 'num', value: nv(g('content', null)) }) +
      field({ name: 'contentUnit', label: t('f_contentUnit'), type: 'select', value: g('contentUnit', 'g') || 'g', options: [['g', 'g'], ['kg', 'kg'], ['ml', 'ml'], ['l', 'l'], ['stk', 'Stück']] }) + '</div></div>' +
      '<fieldset id="kcalBox"><legend>' + esc(t('energy')) + '</legend><div class="pair">' +
      field({ name: 'kcal100', label: t('f_kcal100'), type: 'num', value: nv(g('kcal100', null)) }) +
      field({ name: 'kcalBasis', label: t('f_basis'), type: 'select', value: g('kcalBasis', null) || ({ kg: 'g', l: 'ml' }[g('contentUnit', 'g')] || g('contentUnit', 'g')) || 'g', options: [['g', t('per100g')], ['ml', t('per100ml')]] }) + '</div>' +
      '<p class="hint" id="srcLine"></p>' +
      '<div class="btnrow"><label class="btn" for="labelPhoto">' + esc(t('label_photo')) + '</label><input type="file" id="labelPhoto" class="visually-hidden-file" accept="image/*" capture="environment"></div>' +
      '<p class="hint" id="ocrStatus" role="status" aria-live="polite"></p>' +
      '<p class="calc" id="kcalPreview" aria-live="polite"></p>' +
      field({ name: 'kcal', label: t('f_kcal_override'), type: 'num', value: nv(g('kcal', null)), hint: t('hint_kcal_override') }) + '</fieldset>' +
      '<div id="literBox">' + field({ name: 'liter', label: t('f_liter'), type: 'num', value: nv(g('liter', null)), hint: t('hint_optional_value') }) + '</div>' +
      '<div class="pair">' + field({ name: 'barcode', label: t('f_barcode'), type: 'int', value: g('barcode', '') || '' }) +
      '<div class="field"><span class="lbl-spacer" aria-hidden="true">&nbsp;</span><button type="button" class="btn" id="scanInForm">' + esc(t('scan_btn')) + '</button></div></div>' +
      field({ name: 'gid', label: t('f_group'), type: 'select', value: curG ? curG.id : '', hint: t('hint_group'),
        options: [['', t('group_none')]].concat(groupsByUse().map(function (gr) { return [gr.id, F(gr, 'name')]; }), [['__newgroup', t('group_new')]]) }) +
      '<div id="newGroupBox" hidden>' + field({ name: 'newgroup', label: t('group_new_label') }) + '</div>' +
      field({ name: 'minStock', label: curG ? t('f_minStock_group', { g: F(curG, 'name') }) : t('f_minStock'), type: 'num', value: nv(curG ? F(curG, 'minStock', null) : g('minStock', null)) }) +
      '<div class="grid2">' + field({ name: 'usePerMonth', label: curG ? t('f_use_group', { g: F(curG, 'name') }) : t('f_usePerMonth'), type: 'num', value: nv(curG ? F(curG, 'usePerMonth', null) : g('usePerMonth', null)) }) +
        field({ name: 'useBasis', label: t('f_useBasis'), type: 'select', value: 'm', options: [['m', t('basis_month')], ['w', t('basis_week')]] }) + '</div>' +
        '<p class="hint">' + esc(t('hint_usePerMonth')) + '</p>' +
        field({ name: 'graceMonths', label: t('f_grace'), type: 'int', value: g('graceMonths', null) === null ? '' : String(g('graceMonths')), hint: t('hint_grace') }) + shopsField(g('shops', null)) +
      // Austausch/Reinigung je Artikel (v0.4.0) nur noch anzeigen, wenn schon Werte gesetzt sind – neu über Lagerort-Aufgaben
      (g('exchangeMonths', null) !== null || g('cleanMonths', null) !== null ? '<fieldset><legend>' + esc(t('care_title')) + '</legend><p class="hint">' + esc(t('hint_care_legacy')) + '</p>' +
      field({ name: 'exchangeMonths', label: t('f_exchangeMonths'), type: 'int', value: g('exchangeMonths', null) }) +
      field({ name: 'cleanMonths', label: t('f_cleanMonths'), type: 'int', value: g('cleanMonths', null) }) + '</fieldset>' : '');
    return openDialog({
      title: t(isNew ? 'item_new' : 'item_edit'), body: body,
      extraLabel: isNew && pre.next ? t('save_next') : null, onExtra: function () {
        next = true;
        if (pre.next === 'scan' && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) { camPre = camRequest(); camPre.catch(function () {}); }
      },
      onInit: function (f) {
        var box = f.querySelector('#blsBox'), timer = null, el = function (n) { return f.elements[n]; };
        // Gruppe wählen: Mindestbestand/Verbrauch zeigen dann die Werte der Gruppe
        var own = { minStock: el('minStock').value, usePerMonth: el('usePerMonth').value };
        el('gid').addEventListener('change', function () {
          var v = el('gid').value, gr = v && v !== '__newgroup' ? state.groups[v] : null, nb = f.querySelector('#newGroupBox');
          nb.hidden = v !== '__newgroup'; if (!nb.hidden) el('newgroup').focus();
          var lm = f.querySelector('label[for=f_minStock]'), lu = f.querySelector('label[for=f_usePerMonth]'), gn = gr ? F(gr, 'name') : (v === '__newgroup' ? (el('newgroup').value || '…') : null);
          lm.textContent = gn ? t('f_minStock_group', { g: gn }) : t('f_minStock'); lu.textContent = gn ? t('f_use_group', { g: gn }) : t('f_usePerMonth');
          if (gr) { el('minStock').value = nv(F(gr, 'minStock', null)); el('usePerMonth').value = nv(F(gr, 'usePerMonth', null)); }
          else if (!v) { el('minStock').value = own.minStock; el('usePerMonth').value = own.usePerMonth; }
        });
        function fgAuto() {
          var o = el('foodGroup').querySelector('option[value=""]'); if (!o) return;
          o.textContent = t('fg_auto', { g: t('fg_' + C.foodGroupOf({ fields: { name: el('name').value, category: el('category').value, kcalSrc: f.dataset.blsSrc || null } }).group) });
        }
        el('name').addEventListener('input', fgAuto); el('category').addEventListener('change', fgAuto);
        el('newgroup').addEventListener('input', function () { var gn = el('newgroup').value.trim() || '…'; f.querySelector('label[for=f_minStock]').textContent = t('f_minStock_group', { g: gn }); f.querySelector('label[for=f_usePerMonth]').textContent = t('f_use_group', { g: gn }); });
        if (isNew) frzGet = wireFreezeIntake(f, function () { return el('name').value; }, function () { return el('category').value; });
        var catAuto = !el('category').value; // Kategorie automatisch vorbelegen, solange nicht von Hand gewählt
        function autoCat() {
          if (!catAuto || !window.BLS) return;
          if (el('name').value.trim().length < 3) return;
          var gc = C.guessCategory('', el('name').value, BLS.items);
          if (gc !== el('category').value) { el('category').value = gc; el('category').classList.add('autofill'); relevance(); preview(); }
        }
        function preview() {
          var srcLine = f.querySelector('#srcLine');
          srcLine.textContent = src ? t('source', { s: src }) : (C.parseNumber(el('kcal100').value) !== null ? t('source', { s: t('src_manual') }) : '');
          var fake = { fields: { kcal: C.parseNumber(el('kcal').value), kcal100: C.parseNumber(el('kcal100').value), content: C.parseNumber(el('content').value),
            contentUnit: el('content').value.trim() ? el('contentUnit').value : null, kcalBasis: el('kcalBasis').value, unit: unitVal(f) } };
          Object.keys(fake.fields).forEach(function (k) { if (typeof fake.fields[k] === 'number' && isNaN(fake.fields[k])) fake.fields[k] = null; });
          var k = C.kcalPerUnit(fake), p = f.querySelector('#kcalPreview'), unit = unitVal(f) || t('per_unit');
          if (k !== null) p.textContent = t('kcal_calc', { k: num(Math.round(k)), u: unit });
          else if (fake.fields.contentUnit === 'stk' && fake.fields.kcal100 !== null) p.textContent = t('kcal_stk_hint');
          else if (fake.fields.kcal100 !== null && fake.fields.kcal100 > 0 && fake.fields.content !== null && ({ kg: 'g', l: 'ml' }[fake.fields.contentUnit] || fake.fields.contentUnit) !== fake.fields.kcalBasis) p.textContent = t('kcal_basis_mismatch');
          else if (fake.fields.kcal100 !== null && fake.fields.content === null) p.textContent = t('kcal_need_content');
          else p.textContent = t('kcal_unknown');
          // Trinkwasser: Liter je Einheit aus dem Inhalt in ml
          var c = C.parseNumber(el('content').value);
          if (el('category').value === 'Trinkwasser' && (el('contentUnit').value === 'ml' || el('contentUnit').value === 'l') && c > 0 && (literAuto || !el('liter').value)) {
            el('liter').value = String(Math.round(c) / 1000).replace('.', ','); literAuto = true;
          }
        }
        function showBls(q) {
          if (!window.BLS || q.trim().length < 2) { box.innerHTML = ''; return; }
          var res = C.searchBls(BLS.items, q, 6);
          box.innerHTML = res.length ? '<p class="hint">' + esc(t('bls_pick')) + '</p><ul class="list">' + res.map(function (r) {
            return '<li><button type="button" class="sugg" data-bls="' + esc(r.code) + '">' + esc(r.name) + ' <span class="muted">· ' + esc(num(r.kcal100)) + ' kcal/100 g</span></button></li>';
          }).join('') + '</ul>' : '';
        }
        el('name').addEventListener('input', function () { clearTimeout(timer); var v = el('name').value; timer = setTimeout(function () { showBls(v); autoCat(); }, 180); });
        box.addEventListener('click', function (ev) {
          var b = ev.target.closest('[data-bls]'); if (!b) return;
          var r = BLS.items.filter(function (x) { return x[0] === b.dataset.bls; })[0]; if (!r) return;
          el('kcal100').value = String(r[2]).replace('.', ','); el('kcalBasis').value = 'g';
          src = 'BLS 4.0: ' + r[1] + ' (' + r[0] + ')'; f.dataset.blsSrc = src; fgAuto();
          // Eingetipptes Suchwort durch die BLS-Bezeichnung ersetzen, wenn es nur deren Anfang ist (z. B. „Trin“ -> „Trinkwasser“)
          var typed = C.fold(el('name').value), short = C.blsShortName(r[1]);
          if (!typed || C.fold(short).indexOf(typed) === 0 || C.fold(r[1]).indexOf(typed) === 0) el('name').value = short;
          if (!el('category').value || catAuto) { el('category').value = C.blsCategory(r[0], r[1]) || el('category').value; relevance(); }
          if ((el('contentUnit').value === 'ml' || el('contentUnit').value === 'l') && r[2] > 0) toast(t('bls_ml_hint'));
          box.innerHTML = ''; preview(); el('content').focus();
        });
        el('kcal100').addEventListener('input', function () { src = null; preview(); });
        el('liter').addEventListener('input', function () { literAuto = false; });
        ['kcal', 'content', 'newunit'].forEach(function (n) { el(n).addEventListener('input', preview); });
        el('unit').addEventListener('change', function () {
          var nb = f.querySelector('#newUnitBox'); nb.hidden = el('unit').value !== '__newunit';
          if (!nb.hidden) el('newunit').focus(); preview();
        });
        // kcal-Bezug folgt der Einheit: ml/l -> je 100 ml, g/kg -> je 100 g (beide Richtungen; von Hand weiter änderbar)
        function basisFor(u) { u = String(u || '').trim().toLowerCase(); return /^(ml|l|liter|milliliter)$/.test(u) ? 'ml' : /^(g|kg|gramm|kilogramm|kilo)$/.test(u) ? 'g' : null; }
        var lastU = { c: el('contentUnit').value, u: unitVal(f) };
        function followBasis(k, u) { if (lastU[k] === u) return; lastU[k] = u; var b = basisFor(u); if (b && el('kcalBasis').value !== b) { el('kcalBasis').value = b; preview(); } }
        el('contentUnit').addEventListener('change', function () { followBasis('c', el('contentUnit').value); });
        el('unit').addEventListener('change', function () { followBasis('u', unitVal(f)); });
        if (el('newunit')) el('newunit').addEventListener('change', function () { followBasis('u', unitVal(f)); });
        ['contentUnit', 'kcalBasis', 'category'].forEach(function (n) { el(n).addEventListener('change', preview); });
        function relevance() { // kcal nur bei Lebensmitteln/Getränken, Liter nur bei Trinkwasser/Getränken
          var c = el('category').value;
          f.querySelector('#kcalBox').hidden = !C.kcalRelevant(c);
          f.querySelector('#literBox').hidden = !C.literRelevant(c);
        }
        el('category').addEventListener('change', relevance); relevance();
        el('category').addEventListener('change', function (ev) { // Kategorie direkt anlegen
          catAuto = false;
          var nb = f.querySelector('#newCatBox'); nb.hidden = el('category').value !== '__newcat';
          if (!nb.hidden) el('newcat').focus();
        });
        // Produktfotos auslesen: nur leere Felder füllen, gefüllte markieren
        function photo(kind, ev) {
          var file = ev.target.files && ev.target.files[0]; ev.target.value = '';
          if (!file) return;
          var st = f.querySelector('#photoStatus'), filled = [];
          function put(name, value, label) { if (value === null || value === undefined || value === '') return; el(name).value = value; if (name === 'mhd') dateToParts(el(name)); el(name).classList.add('autofill'); if (filled.indexOf(label) < 0) filled.push(label); }
          st.textContent = t('ocr_running', { p: 0 });
          var needFn = kind === 'front' ? function (d) { return d.score < 40 || !C.guessCategory(d.text, el('name').value); }
            : function (d) { var b = C.parseProductBack(d.text, today()); return d.score < 40 || (!b.mhd && !el('mhd').value); };
          ocrFileData(file, 'label', function (p) { st.textContent = t('ocr_running', { p: Math.round(p * 100) }); }, needFn).then(function (d) {
            if (kind === 'front') {
              // nur sicher erkannte Zeilen (bunte Packungen liefern viel Rauschen); Name erst ab 5 Buchstaben
              var sure = d.lines.filter(function (l) { return l.conf >= 70 && (String(l.text).match(/[A-Za-zÄÖÜäöüß0-9]/g) || []).length >= 3; });
              var fr = C.parseProductFront(sure, sure.map(function (l) { return l.text; }).join('\n'));
              if (fr.name && (fr.name.match(/[A-Za-zÄÖÜäöüß]/g) || []).length < 5) fr.name = null;
              if (!el('name').value.trim()) put('name', fr.name, t('fld_name'));
              if (!el('content').value && fr.content) { put('content', String(fr.content).replace('.', ','), t('fld_content')); el('contentUnit').value = fr.contentUnit; }
            } else {
              var bk = C.parseProductBack(d.text, today());
              if (!el('content').value && bk.quantity) { put('content', String(bk.quantity.content).replace('.', ','), t('fld_content')); el('contentUnit').value = bk.quantity.unit; }
              if (bk.mhd && !el('mhd').value) put('mhd', bk.mhd, t('fld_mhd'));
              if (bk.kcal && !el('kcal100').value) { el('kcal100').value = String(bk.kcal.kcal100).replace('.', ','); el('kcal100').classList.add('autofill'); if (bk.kcal.basis) el('kcalBasis').value = bk.kcal.basis; src = t('src_label'); filled.push(t('fld_kcal')); }
            }
            if (!el('category').value || catAuto) put('category', C.guessCategory(d.text, el('name').value, window.BLS ? BLS.items : null), t('fld_category'));
            relevance(); preview();
            st.textContent = filled.length ? t('photo_filled', { f: filled.join(', ') }) : d.text.replace(/\s/g, '').length > 20 ? t('photo_nomore') : t('photo_nothing');
          }).catch(function (e) { console.error(e); st.textContent = t('ocr_failed'); });
        }
        if (f.querySelector('#photoFront')) {
          f.querySelector('#photoFront').addEventListener('change', function (ev) { photo('front', ev); });
          f.querySelector('#photoBack').addEventListener('change', function (ev) { photo('back', ev); });
        }
        f.addEventListener('input', function (ev) { if (ev.target.classList) ev.target.classList.remove('autofill'); });
        f.querySelector('#scanInForm').addEventListener('click', function () {
          scanBarcode().then(function (code) { if (code) el('barcode').value = code; });
        });
        f.querySelector('#labelPhoto').addEventListener('change', function (ev) {
          var file = ev.target.files && ev.target.files[0]; ev.target.value = '';
          if (!file) return;
          var st = f.querySelector('#ocrStatus');
          st.textContent = t('ocr_running', { p: 0 });
          ocrFile(file, 'label', function (p) { st.textContent = t('ocr_running', { p: Math.round(p * 100) }); }).then(function (text) {
            var r = C.parseNutritionKcal(text);
            if (!r) { st.textContent = t('label_none'); return; }
            el('kcal100').value = String(r.kcal100).replace('.', ',');
            if (r.basis) el('kcalBasis').value = r.basis;
            src = t('src_label') + (r.method === 'kJ' ? ' ' + t('src_from_kj') : '');
            st.textContent = t('label_found', { k: num(r.kcal100), b: r.basis === 'ml' ? '100 ml' : r.basis === 'g' ? '100 g' : t('basis_unknown') });
            preview(); el('kcal100').focus();
          }).catch(function (e) { console.error(e); st.textContent = t('ocr_failed'); });
        });
        preview(); autoCat();
      },
      onSubmit: function (f) {
        var e = {}, name = val(f, 'name');
        if (!name) e.name = t('err_required');
        var mhd = f.elements.mhd ? (val(f, 'mhd') || null) : null, frz = frzGet ? frzGet(e) : null;
        if (mhd && !frz && !C.isDate(mhd)) e.mhd = t('err_date');
        var bc = val(f, 'barcode') || null;
        if (bc && !Barcode.checkDigitOk(bc)) e.barcode = t('err_barcode');
        var iid = isNew ? nid('i') : it.id;
        if (bc && C.active(state.items).some(function (x) { return x.id !== iid && F(x, 'barcode', null) === bc; })) e.barcode = t('err_barcode_dup');
        var cat = val(f, 'category'), newCatOp = null;
        if (cat === '__newcat') {
          var nc = val(f, 'newcat').replace(/\s+/g, ' ');
          if (!nc) e.newcat = t('err_required');
          else {
            var existing = cats.concat(categories()).filter(function (c) { return c.toLowerCase() === nc.toLowerCase(); })[0];
            if (existing) cat = existing; else { cat = nc; newCatOp = ['category.upsert', { cid: nid('c'), name: nc }]; }
          }
        }
        if (val(f, 'unit') === '__newunit' && !unitVal(f)) e.newunit = t('err_required');
        var kcalOn = C.kcalRelevant(cat), literOn = C.literRelevant(cat);
        var content = optNum(f, 'content', e, true), k100 = kcalOn ? optNum(f, 'kcal100', e) : null;
        var d = { iid: iid, name: name, category: cat === '__newcat' ? '' : cat, unit: unitVal(f), lid: val(f, 'lid') || null, mhd: isNew ? null : (f.elements.mhd ? mhd : F(it, 'mhd', null)),
          kcal: kcalOn ? optNum(f, 'kcal', e) : null, liter: literOn ? optNum(f, 'liter', e) : null, minStock: optNum(f, 'minStock', e), shops: readShops(f), graceMonths: (function () { var v = optInt(f, 'graceMonths', e, 0, 240); return v === undefined ? null : v; })(), foodGroup: val(f, 'foodGroup') || null, usePerMonth: (function (v) { return v !== null && v !== undefined && val(f, 'useBasis') === 'w' ? Math.round(v * 365.25 / 12 / 7 * 1000) / 1000 : v; })(optNum(f, 'usePerMonth', e, true)),
          exchangeMonths: f.elements.exchangeMonths ? optInt(f, 'exchangeMonths', e, 1, 240) : g('exchangeMonths', null),
          cleanMonths: f.elements.cleanMonths ? optInt(f, 'cleanMonths', e, 1, 240) : g('cleanMonths', null),
          content: content, contentUnit: content === null ? null : val(f, 'contentUnit'), kcal100: k100,
          kcalBasis: k100 === null ? null : val(f, 'kcalBasis'), kcalSrc: k100 === null ? null : (src || t('src_manual')), barcode: bc };
        var qty = isNew ? optNum(f, 'qty', e) : null;
        if (hasErr(e)) { next = false; stopCam(camPre); camPre = null; return e; }
        var gsel = val(f, 'gid'), groupOp = null;
        if (gsel === '__newgroup') {
          var gname = (val(f, 'newgroup') || '').trim().replace(/\s+/g, ' ');
          if (!gname) e.newgroup = t('err_required');
          var gex = C.active(state.groups).filter(function (gr) { return F(gr, 'name', '').toLowerCase() === gname.toLowerCase(); })[0];
          gsel = gex ? gex.id : nid('g'); if (!gex) groupOp = ['group.upsert', { gid: gsel, name: gname }];
        }
        if (hasErr(e)) { next = false; return e; }
        if (gsel) { // Werte gehören der Gruppe, nicht dem einzelnen Produkt
          groupOp = groupOp || ['group.upsert', { gid: gsel }];
          groupOp[1].minStock = d.minStock; groupOp[1].usePerMonth = d.usePerMonth; d.minStock = null; d.usePerMonth = null;
        }
        d.gid = gsel || null;
        var list = (newCatOp ? [newCatOp] : []).concat(groupOp ? [groupOp] : [], [['item.upsert', d]]);
        if (qty) { var si = { iid: d.iid, qty: qty, note: pre.note || t('initial_stock') }; if (isNew && frz) { si.mhd = frz.mhd; si.frozen = frz.frozen; if (frz.origMhd) si.origMhd = frz.origMhd; } else if (isNew && mhd) si.mhd = mhd; list.push(['stock.in', si]); }
        return commit(mkMany(list), t('saved_ok')).then(function (okd) {
          if (okd) created = d.iid;
          if (okd && isNew && !pre.stay && !next) location.hash = '#/item/' + encodeURIComponent(d.iid);
          return okd;
        });
      }
    }).then(function () {
      if (created && isNew && (pre.stay || next) && /^#\/stock/.test(location.hash)) window.scrollTo(0, 0); // zurück nach oben zu „Scannen“
      if (!(created && next)) { stopCam(camPre); camPre = null; }
      if (created && next) setTimeout(function () { if (pre.next === 'scan') scanAndStore(camPre); else itemForm(null, { next: 'form' }); }, 0);
      return created;
    });
  }

  function unitVal(f) { var u = f.elements.unit.value; return u === '__newunit' ? (f.elements.newunit.value || '').trim().replace(/\s+/g, ' ') : u; }
  function batchLabel(bt, unit) { return num(bt.qty) + ' ' + unit + ' · ' + (bt.effMhd ? t('mhd_label') + ' ' + fmtDate(bt.effMhd) + (bt.useBy && bt.useBy !== bt.effMhd ? ' (' + t('use_by', { d: fmtDate(bt.useBy) }) + ')' : '') : t('no_mhd')) + (bt.showAt ? ' · ' + locName(bt.at) : '') + (bt.frozenOn ? ' · ❄ ' + t('frozen_on', { d: fmtDate(bt.frozenOn) }) : '') + (bt.origMhd ? ' (' + t('orig_mhd', { d: fmtDate(bt.origMhd) }) + ')' : ''); }
  function isFreezer(lid) { var l = lid && state.locations[lid]; return !!(l && !l.deleted && F(l, 'freezer', false)); }
  // Einlagern in einen Gefrierort: MHD-Feld ausblenden, Lagerdauer zeigen; liefert beim Speichern {mhd, frozen}
  function freezeIntakeHtml() {
    return '<div id="frzBox" hidden><p class="hint">❄ ' + esc(t('freeze_in')) + '</p>' + field({ name: 'frzMonths', label: t('freeze_months'), type: 'int' }) +
      '<p class="hint" id="frzSrc"></p><p class="calc" id="frzNew" aria-live="polite"></p>' + field({ name: 'origMhd', label: t('f_origMhd'), type: 'date' }) + '</div>';
  }
  function wireFreezeIntake(f, nameFn, catFn) {
    var box = f.querySelector('#frzBox'), mhdField = f.elements.mhd ? f.querySelector('#f_mhd').closest('.field') : null, manual = false;
    function upd() {
      var on = isFreezer(f.elements.lid.value); box.hidden = !on; if (mhdField) mhdField.hidden = on;
      if (!on) return;
      var sug = C.freezeSuggest(nameFn(), catFn());
      if (!manual) f.elements.frzMonths.value = sug ? sug.months : '';
      f.querySelector('#frzSrc').textContent = sug ? t('freeze_hint_src', { m: sug.months, s: sug.src }) : t('freeze_hint_none');
      var m = parseInt(f.elements.frzMonths.value, 10);
      f.querySelector('#frzNew').textContent = m > 0 ? t('freeze_new', { d: fmtDate(C.addMonths(today(), m)) }) : '';
    }
    f.elements.frzMonths.addEventListener('input', function () { manual = true; upd(); });
    f.addEventListener('change', upd); f.addEventListener('input', function (ev) { if (ev.target.name !== 'frzMonths') upd(); });
    upd();
    return function (e) { // beim Speichern
      if (!isFreezer(f.elements.lid.value)) return null;
      var m = optInt(f, 'frzMonths', e, 1, 120); if (m === null) e.frzMonths = t('err_required');
      var om = val(f, 'origMhd'); if (om && !C.isDate(om)) e.origMhd = t('err_date');
      return m ? { mhd: C.addMonths(today(), m), frozen: today(), origMhd: C.isDate(om) ? om : null } : null;
    };
  }
  function freezeDialog(iid) {
    var it = state.items[iid]; if (!it || it.deleted || !(it.qty > 0)) return;
    var unit = F(it, 'unit', ''), bts = it.batches || [], sug = C.freezeSuggest(F(it, 'name', ''), F(it, 'category', ''));
    var freezers = activeSorted(state.locations).filter(function (l) { return F(l, 'freezer', false); });
    var curLid = F(it, 'lid', null), inFreezer = freezers.some(function (l) { return l.id === curLid; });
    var body = '<p class="muted">' + esc(F(it, 'name')) + '</p>' +
      (bts.length > 1 ? field({ name: 'batch', label: t('f_freeze_batch'), type: 'select', value: '0', options: bts.map(function (bt, i) { return [String(i), batchLabel(bt, unit)]; }) }) : '') +
      field({ name: 'qty', label: t('f_amount') + (unit ? ' (' + unit + ')' : ''), type: 'num', wheel: true, required: true, value: String(bts.length ? bts[0].qty : it.qty).replace('.', ',') }) +
      field({ name: 'date', label: t('f_freeze_date'), type: 'date', value: today(), required: true }) +
      field({ name: 'months', label: t('freeze_months'), type: 'int', required: true, value: sug ? sug.months : '', hint: sug ? t('freeze_hint_src', { m: sug.months, s: sug.src }) : t('freeze_hint_none') }) +
      '<p class="calc" id="freezeNew" aria-live="polite"></p>' +
      (freezers.length ? field({ name: 'toLid', label: t('freeze_to'), type: 'select', value: inFreezer ? '' : freezers[0].id, options: [['', t('loc_keep')]].concat(freezers.map(function (l) { return [l.id, F(l, 'name')]; })) }) : '');
    return openDialog({
      title: t('freeze_title'), body: body, submitLabel: t('freeze'),
      onInit: function (f) {
        function upd() {
          var m = parseInt(val(f, 'months'), 10), dt = val(f, 'date'), out = f.querySelector('#freezeNew');
          out.textContent = C.isDate(dt) && m > 0 ? t('freeze_new', { d: fmtDate(C.addMonths(dt, m)) }) : '';
        }
        f.addEventListener('input', upd); f.addEventListener('change', upd);
        if (f.elements.batch) f.elements.batch.addEventListener('change', function () { f.elements.qty.value = String(bts[Number(val(f, 'batch'))].qty).replace('.', ','); });
        upd();
      },
      onSubmit: function (f) {
        var e = {}, bt = f.elements.batch ? bts[Number(val(f, 'batch'))] : (bts.length === 1 ? bts[0] : null);
        var q = C.parseNumber(val(f, 'qty')), max = bt ? bt.qty : it.qty, dt = val(f, 'date'), m = optInt(f, 'months', e, 1, 120);
        if (q === null || isNaN(q) || q <= 0) e.qty = t('err_positive'); else if (q > max + 1e-9) e.qty = t('err_exceeds', { qty: num(max) });
        if (!C.isDate(dt)) e.date = t('err_date'); else if (dt > today()) e.date = t('err_future');
        if (!m && !e.months) e.months = t('err_required');
        if (hasErr(e)) return e;
        var d = { iid: iid, qty: q, newMhd: C.addMonths(dt, m), date: dt };
        if (bt) { d.mhd = bt.mhd; if (bt.lid) d.lid = bt.lid; }
        var to = f.elements.toLid ? val(f, 'toLid') : '';
        if (to) d.toLid = to === F(it, 'lid', null) ? null : to; // null = Lagerort des Artikels
        return commit([mk('stock.freeze', d)], t('freeze_ok'));
      }
    });
  }
  function bookDialog(iid, kind, preset, opts) {
    var it = state.items[iid]; if (!it || it.deleted) return;
    opts = opts || {};
    var unit = F(it, 'unit', ''), bts = it.batches || [], frzGet = null, next = false, camPre = null;
    var batchOpts = bts.map(function (bt, i) { return [String(i), batchLabel(bt, unit)]; });
    var body = '<p class="muted">' + esc(F(it, 'name')) + ' – ' + esc(t('qty_label')) + ': ' + esc(num(it.qty) + ' ' + unit) + '</p>' +
      field({ name: 'qty', label: (kind === 'correct' ? t('f_counted') : t('f_amount')) + (unit ? ' (' + unit + ')' : ''), type: 'num', wheel: true, wheelZero: kind === 'correct', required: true, value: preset ? String(preset).replace('.', ',') : '', autofocus: true }) +
      (kind === 'in' ? field({ name: 'lid', label: t('f_batch_loc'), type: 'select', value: F(it, 'lid', '') || '', options: [['', t('f_none')]].concat(locByUse().map(function (l) { return [l.id, F(l, 'name')]; })) }) +
        field({ name: 'mhd', label: t('f_mhd_new'), type: 'date', value: '', hint: t('hint_mhd_new') }) + freezeIntakeHtml() : '') +
      (kind === 'out' && bts.length > 1 ? field({ name: 'batch', label: t('f_batch_out'), type: 'select', value: 'auto', options: [['auto', t('batch_auto')]].concat(batchOpts) }) : '') +
      (kind === 'correct' && bts.length > 1 ? field({ name: 'batch', label: t('f_batch_correct'), type: 'select', value: 'all', options: [['all', t('batch_all')]].concat(batchOpts) }) : '') +
      field({ name: 'note', label: t('f_note'), value: '' }) + (kind === 'out' ? '<p class="hint">' + esc(t('hint_out_open')) + '</p>' : '');
    return openDialog({
      title: t('b_' + kind), body: body, submitLabel: t('b_' + kind),
      extraLabel: opts.next ? t(kind === 'out' ? 'take_next' : 'book_next') : null,
      onExtra: function () { next = true; if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) { camPre = camRequest(); camPre.catch(function () {}); } },
      onInit: function (f) { if (kind === 'in') frzGet = wireFreezeIntake(f, function () { return F(it, 'name', ''); }, function () { return F(it, 'category', ''); }); },
      onSubmit: function (f) {
        var e = {}, q = C.parseNumber(val(f, 'qty')), sel = f.elements.batch ? val(f, 'batch') : null, bt = sel !== null && /^\d+$/.test(sel) ? bts[Number(sel)] : null;
        if (q === null) e.qty = t('err_required');
        else if (isNaN(q) || q < 0 || (kind !== 'correct' && q === 0)) e.qty = kind === 'correct' ? t('err_number') : t('err_positive');
        else if (kind === 'out' && q > (bt ? bt.qty : it.qty) + 1e-9) e.qty = t('err_exceeds', { qty: num(bt ? bt.qty : it.qty) });
        var mhd = kind === 'in' ? (val(f, 'mhd') || null) : null, frz = frzGet ? frzGet(e) : null;
        if (mhd && !frz && !C.isDate(mhd)) e.mhd = t('err_date');
        if (hasErr(e)) return e;
        var d = { iid: iid, qty: q }, note = val(f, 'note');
        if (kind === 'in') {
          if (frz) { d.mhd = frz.mhd; d.frozen = frz.frozen; if (frz.origMhd) d.origMhd = frz.origMhd; } else if (mhd) d.mhd = mhd;
          var bl = val(f, 'lid'); if (bl && bl !== F(it, 'lid', null)) d.lid = bl; // Menge liegt woanders als der Artikel
        }
        if (bt) { d.mhd = bt.mhd; if (bt.lid) d.lid = bt.lid; } // gewählte Charge (null = ohne eigenes Datum)
        if (kind === 'correct' && !bt && bts.length === 1) { d.mhd = bts[0].mhd; if (bts[0].lid) d.lid = bts[0].lid; } // nur eine Charge: diese korrigieren
        if (note) d.note = note;
        return commit([mk('stock.' + kind, d)], t('booked_ok'));
      },
      onError: function () { next = false; stopCam(camPre); camPre = null; }
    }).then(function (ok) {
      if (ok && next) setTimeout(function () { (opts.next === 'scanout' ? scanAndTake : scanAndStore)(camPre); }, 0);
      else stopCam(camPre);
      return ok;
    });
  }

  // Buchung stornieren: Gegenbuchung im Journal (nichts wird gelöscht); Bestand und Verbrauch werden neu berechnet
  // Zugang für eine Gruppe: erst das gekaufte Produkt wählen (Laden-Filter bzw. zuletzt eingelagertes zuerst)
  function groupInDialog(gid, qty) {
    var un = C.units(state).filter(function (u) { return u.group && u.gid === gid; })[0]; if (!un) return;
    if (un.members.length === 1) return bookDialog(un.members[0].id, 'in', qty);
    var shop = ui.shop && ui.shop !== '-' ? ui.shop.toLowerCase() : null;
    var inShop = function (m) { return shop && (F(m, 'shops', null) || []).some(function (n) { return n.toLowerCase() === shop; }) ? 0 : 1; };
    var ms = un.members.slice().sort(function (a, b) { return inShop(a) - inShop(b); }), pick = null;
    return openDialog({
      title: t('group_pick_title'), submitLabel: t('next_step'),
      body: '<p class="muted">' + esc(un.name) + '</p>' + field({ name: 'iid', label: t('group_pick'), type: 'select', value: ms[0].id, options: ms.map(function (m) { return [m.id, F(m, 'name') + ((F(m, 'shops', null) || []).length ? ' (' + F(m, 'shops').join(', ') + ')' : '')]; }) }),
      onSubmit: function (f) { pick = val(f, 'iid'); return true; }
    }).then(function (ok) { if (ok && pick) return bookDialog(pick, 'in', qty); });
  }

  function voidDialog(iid, ref) {
    var it = state.items[iid], h = it && (it.history || []).filter(function (x) { return x.id === ref; })[0];
    if (!h) return;
    var txt = t('h_' + h.type.split('.')[1], { q: num(h.data.qty) + ' ' + F(it, 'unit', '') });
    return openDialog({
      title: t('void_title'), submitLabel: t('void_btn'), danger: true,
      body: '<p>' + esc(t('void_confirm', { b: txt, d: fmtDateTime(h.ts) })) + '</p>' + (it.qty !== undefined ? '<p class="muted">' + esc(t('void_effect')) + '</p>' : ''),
      onSubmit: function () { return commit([mk('op.void', { ref: ref })], t('void_ok')); }
    });
  }

  function usageText(u, unit) { // z. B. „erfasst: 1 Entnahme, zusammen 2 Packung“
    var n = u.n === 1 ? t('outs_1') : t('outs_n', { n: u.n }), q = num(round2(u.total || 0)) + (unit ? ' ' + unit : '');
    return u.longPerMonth !== null ? t('usage_learned', { v: num(round2(u.longPerMonth)) + (unit ? ' ' + unit : ''), n: n, since: fmtDateTs(u.since), q: q })
      : t('usage_few', { n: n, q: q, d: state.settings.adviceMinDays });
  }

  // Läden: bekannte als Ankreuzfelder (zuletzt genutzte zuerst), dazu Feld für neue
  function groupsByUse() { return byRecent(activeSorted(state.groups), function (gr) { return gr.id; }, lastUse(function (o) { return o.type === 'item.upsert' && o.data && o.data.gid; })); }
  // Gängige Läden sind vorgegeben, damit nichts getippt werden muss; eigene kommen dazu. Zuletzt genutzte zuerst.
  var DEFAULT_SHOPS = ['Aldi', 'Lidl', 'Rewe', 'Edeka', 'Kaufland', 'Netto', 'Penny', 'Norma', 'dm', 'Rossmann', 'Müller'];
  function knownShops() {
    var out = C.allShops(state).slice(), seen = {};
    out.forEach(function (n) { seen[n.toLowerCase()] = 1; });
    DEFAULT_SHOPS.forEach(function (n) { if (!seen[n.toLowerCase()]) out.push(n); });
    return out;
  }
  function shopsByUse() { return byRecent(C.allShops(state), function (n) { return n.toLowerCase(); }, lastUse(function (o) { var sh = o.data && o.data.shops; return sh && sh.length ? sh[sh.length - 1].toLowerCase() : null; })); }
  function shopChoices() { // genutzte (zuletzt genutzte zuerst), dann die übrigen Vorgaben
    var used = shopsByUse(), seen = {}; used.forEach(function (n) { seen[n.toLowerCase()] = 1; });
    return used.concat(DEFAULT_SHOPS.filter(function (n) { return !seen[n.toLowerCase()]; }));
  }
  function shopsField(cur) {
    cur = (cur || []).map(function (x) { return x.toLowerCase(); });
    var known = shopChoices();
    return '<fieldset class="field shops"><legend>' + esc(t('f_shops')) + '</legend>' +
      (known.length ? '<div class="chips">' + known.map(function (n, i) {
        return '<label class="chip"><input type="checkbox" name="shopk" value="' + esc(n) + '"' + (cur.indexOf(n.toLowerCase()) >= 0 ? ' checked' : '') + '> ' + esc(n) + '</label>'; }).join('') + '</div>' : '') +
      field({ name: 'shopNew', label: t('f_shop_new'), hint: t('hint_shop_new') }) + '</fieldset>';
  }
  function readShops(f) {
    var known = knownShops(), out = [], seen = {};
    f.querySelectorAll('input[name=shopk]:checked').forEach(function (c) { out.push(c.value); });
    String(val(f, 'shopNew') || '').split(',').forEach(function (n) {
      n = n.trim().replace(/\s+/g, ' '); if (!n) return;
      var ex = known.filter(function (k) { return k.toLowerCase() === n.toLowerCase(); })[0]; out.push(ex || n.slice(0, 60));
    });
    out = out.filter(function (n) { var k = n.toLowerCase(); if (seen[k]) return false; seen[k] = 1; return true; }).slice(0, 10);
    return out.length ? out : null;
  }

  function personForm(p) {
    var isNew = !p, numv = function (k) { var x = F(p, k, null); return x === null ? '' : String(x).replace('.', ','); };
    return openDialog({
      title: t(isNew ? 'person_new' : 'person_edit'),
      body: '<p class="hint">' + esc(t('p_hint')) + '</p>' + field({ name: 'name', label: t('f_name'), required: true, value: F(p, 'name', ''), autofocus: true }) +
        field({ name: 'birthYear', label: t('p_birthYear'), type: 'int', value: F(p, 'birthYear', null) === null ? '' : String(F(p, 'birthYear')) }) +
        field({ name: 'sex', label: t('p_sex'), type: 'select', value: F(p, 'sex', null) || '', options: [['', t('sex_none')], ['w', t('sex_w')], ['m', t('sex_m')]] }) +
        field({ name: 'pal', label: t('p_pal'), type: 'select', value: String(F(p, 'pal', null) || 1.6), options: [['1.4', t('pal_14')], ['1.6', t('pal_16')], ['1.8', t('pal_18')]] }) +
        '<p class="calc" id="pKcal" aria-live="polite"></p>' +
        field({ name: 'kcal', label: t('p_kcal'), type: 'num', value: numv('kcal'), hint: t('p_kcal_hint') }) + field({ name: 'liter', label: t('p_liter'), type: 'num', value: numv('liter') }),
      onInit: function (f) {
        function upd() {
          var by = parseInt(val(f, 'birthYear'), 10), own = C.parseNumber(val(f, 'kcal'));
          var fake = { fields: { birthYear: by >= 1900 ? by : null, sex: val(f, 'sex') || null, pal: Number(val(f, 'pal')), kcal: own !== null && !isNaN(own) ? own : null } };
          var r = C.personKcal(fake, today()), out = f.querySelector('#pKcal');
          out.textContent = r.kcal === null ? '' : r.source === 'own' ? t('p_kcal_own', { k: num(r.kcal) }) : t('p_kcal_dge', { k: num(r.kcal), a: r.age });
        }
        f.addEventListener('input', upd); f.addEventListener('change', upd); upd();
      },
      onSubmit: function (f) {
        var e = {}, name = val(f, 'name');
        if (!name) e.name = t('err_required');
        var by = optInt(f, 'birthYear', e, 1900, Number(today().slice(0, 4)));
        if (e.birthYear) e.birthYear = t('err_year');
        var d = { pid: isNew ? nid('p') : p.id, name: name, kcal: optNum(f, 'kcal', e), liter: optNum(f, 'liter', e),
          birthYear: by === undefined ? null : by, sex: val(f, 'sex') || null, pal: Number(val(f, 'pal')) };
        if (hasErr(e)) return e;
        return commit([mk('person.upsert', d)], t('saved_ok'));
      }
    });
  }

  function locationForm(l) {
    var isNew = !l;
    return openDialog({
      title: t(isNew ? 'location_new' : 'edit'), body: field({ name: 'name', label: t('f_name'), required: true, value: F(l, 'name', ''), autofocus: true }) +
        field({ name: 'freezer', type: 'checkbox', label: t('f_freezer'), value: F(l, 'freezer', false) }),
      onSubmit: function (f) {
        var name = val(f, 'name');
        if (!name) return { name: t('err_required') };
        return commit([mk('location.upsert', { lid: isNew ? nid('l') : l.id, name: name, freezer: !!val(f, 'freezer') })], t('saved_ok'));
      }
    });
  }

  function shopForm() {
    return openDialog({
      title: t('shop_add'),
      body: field({ name: 'name', label: t('f_name'), required: true, autofocus: true }) + field({ name: 'qty', label: t('f_amount') + ' (optional)', type: 'num' }) +
        field({ name: 'unit', label: t('f_unit') }) + field({ name: 'note', label: t('f_note') }) + shopsField(ui.shop && ui.shop !== '-' ? [ui.shop] : []),
      onSubmit: function (f) {
        var e = {}, name = val(f, 'name');
        if (!name) e.name = t('err_required');
        var qty = optNum(f, 'qty', e, true);
        if (hasErr(e)) return e;
        var d = { sid: nid('s'), name: name, qty: qty };
        if (val(f, 'unit')) d.unit = val(f, 'unit');
        if (val(f, 'note')) d.note = val(f, 'note');
        var sh = readShops(f); if (sh) d.shops = sh;
        return commit([mk('shop.add', d)], t('saved_ok'));
      }
    });
  }

  /* ---------- Strichcode-Scanner ---------- */
  function normCode(c) { c = String(c || '').replace(/\D/g, ''); return c.length === 12 ? '0' + c : c; }
  // Kamera nur im Browser des Geräts; Bilder werden lokal ausgewertet und nie übertragen
  function camRequest() { return navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } }); }
  function stopCam(pr) { if (pr) pr.then(function (s) { s.getTracks().forEach(function (tr) { tr.stop(); }); }, function () {}); }
  /* iPhone-Pro-Hauptkameras stellen erst ab ca. 15–20 cm scharf: Dauerfokus und leichter Zoom (falls das Gerät es anbietet),
     damit der Code aus scharfer Entfernung groß genug im Bild ist. */
  function tuneTrack(s) {
    try {
      var tr = s.getVideoTracks()[0], caps = tr && tr.getCapabilities ? tr.getCapabilities() : null, adv = {};
      if (!caps) return;
      if (caps.focusMode && caps.focusMode.indexOf('continuous') >= 0) adv.focusMode = 'continuous';
      if (caps.zoom && caps.zoom.max >= 1.5) adv.zoom = Math.min(2, caps.zoom.max);
      if (Object.keys(adv).length) tr.applyConstraints({ advanced: [adv] }).catch(function () { });
    } catch (e) { }
  }
  function scanBarcode(camPre) {
    var sd = document.getElementById('scan');
    return new Promise(function (resolve) {
      var stream = null, timer = null, done = false, last = null, detector = null, busy = false, t0 = 0, hinted = false;
      sd.innerHTML = '<h2 id="scan_t">' + esc(t('scan_title')) + '</h2>' +
        '<div class="scanview"><video id="scanVideo" playsinline muted autoplay></video><div class="scanframe" aria-hidden="true"></div></div>' +
        '<p id="scanStatus" role="status" aria-live="polite">' + esc(t('scan_starting')) + '</p>' +
        '<div class="btnrow"><label class="btn" for="scanPhoto">' + esc(t('scan_photo')) + '</label><input type="file" id="scanPhoto" class="visually-hidden-file" accept="image/*" capture="environment"></div>' +
        '<form id="scanManual" novalidate><div class="pair">' + field({ name: 'code', label: t('scan_manual'), type: 'int' }) +
        '<div class="field"><span class="lbl-spacer" aria-hidden="true">&nbsp;</span><button class="btn" type="submit">' + esc(t('confirm')) + '</button></div></div></form>' +
        '<div class="dlg-actions"><button type="button" class="btn" id="scanCancel">' + esc(t('cancel')) + '</button></div>';
      sd.setAttribute('aria-labelledby', 'scan_t');
      var video = sd.querySelector('#scanVideo'), status = sd.querySelector('#scanStatus'), canvas = document.createElement('canvas'), ctx2 = canvas.getContext('2d', { willReadFrequently: true });
      function finish(code) {
        if (done) return; done = true; clearTimeout(timer);
        if (stream) stream.getTracks().forEach(function (tr) { tr.stop(); });
        if (sd.open) sd.close();
        resolve(code);
      }
      function hit(code, hits) {
        code = normCode(code);
        if (!Barcode.checkDigitOk(code)) return;
        if (hits >= 2 || last === code) { if (navigator.vibrate) navigator.vibrate(60); finish(code); } else last = code;
      }
      function decodeCanvas(cv, lines) {
        var d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height);
        return Barcode.decode(Barcode.rgbaToLum(d.data, cv.width, cv.height), cv.width, cv.height, { lines: lines });
      }
      function loop() {
        if (done) return;
        if (!busy && video.readyState >= 2 && video.videoWidth) {
          if (detector) {
            busy = true;
            detector.detect(video).then(function (r) { busy = false; if (r && r.length) hit(r[0].rawValue, 1); }).catch(function () { busy = false; detector = null; });
          } else {
            var w = video.videoWidth, h = video.videoHeight, cw = Math.round(w * 0.9), ch = Math.round(h * 0.6);
            var k = Math.min(1, 1280 / cw);
            canvas.width = Math.round(cw * k); canvas.height = Math.round(ch * k);
            ctx2.drawImage(video, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, canvas.width, canvas.height);
            var r = decodeCanvas(canvas, 32);
            if (r) hit(r.code, r.hits);
          }
        }
        if (!hinted && t0 && Date.now() - t0 > 6000) { hinted = true; status.textContent = t('scan_hint_slow'); }
        timer = setTimeout(loop, 140);
      }
      sd.oncancel = function (ev) { ev.preventDefault(); finish(null); };
      sd.querySelector('#scanCancel').addEventListener('click', function () { finish(null); });
      sd.querySelector('#scanManual').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var c = normCode(ev.target.elements.code.value), err = sd.querySelector('#f_code_e');
        if (Barcode.checkDigitOk(c)) finish(c); else { err.textContent = t('err_barcode'); ev.target.elements.code.setAttribute('aria-invalid', 'true'); ev.target.elements.code.focus(); }
      });
      sd.querySelector('#scanPhoto').addEventListener('change', function (ev) {
        var file = ev.target.files && ev.target.files[0]; ev.target.value = '';
        if (!file) return;
        status.textContent = t('scan_photo_running');
        fileToCanvas(file, 2000, false).then(function (cv) {
          var d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height); // Foto: dicht über das ganze Bild prüfen
          var r = Barcode.decode(Barcode.rgbaToLum(d.data, cv.width, cv.height), cv.width, cv.height, { lines: Math.round(cv.height / 6), full: true, stopAt: 3 });
          if (r) finish(normCode(r.code)); else status.textContent = t('scan_photo_fail');
        }).catch(function () { status.textContent = t('scan_photo_fail'); });
      });
      sd.showModal();
      try { if ('BarcodeDetector' in window) detector = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a'] }); } catch (e) { detector = null; }
      if (!camPre && (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) { status.textContent = t('scan_nocam'); return; }
      (camPre || camRequest()).then(function (s) {
        if (done) { s.getTracks().forEach(function (tr) { tr.stop(); }); return; }
        stream = s; video.srcObject = s;
        var p = video.play(); if (p && p.catch) p.catch(function () {});
        tuneTrack(s);
        status.textContent = t('scan_hint'); t0 = Date.now(); loop();
      }).catch(function () { status.textContent = t('scan_nocam'); });
    });
  }

  /* ---------- Bilder und Texterkennung (Tesseract.js, lokal) ---------- */
  function fileToCanvas(file, maxSide, enhance) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () {
        var k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        var cx = c.getContext('2d', { willReadFrequently: true }); cx.drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
        if (enhance) { // Graustufen + Kontrastspreizung
          var d = cx.getImageData(0, 0, c.width, c.height), a = d.data, hist = new Uint32Array(256), i, n = a.length / 4;
          for (i = 0; i < a.length; i += 4) { var y = (a[i] * 77 + a[i + 1] * 150 + a[i + 2] * 29) >> 8; a[i] = y; hist[y]++; }
          var lo = 0, hi = 255, acc = 0;
          for (i = 0; i < 256; i++) { acc += hist[i]; if (acc > n * 0.02) { lo = i; break; } }
          acc = 0; for (i = 255; i >= 0; i--) { acc += hist[i]; if (acc > n * 0.02) { hi = i; break; } }
          var span = Math.max(1, hi - lo);
          for (i = 0; i < a.length; i += 4) { var v = Math.max(0, Math.min(255, (a[i] - lo) * 255 / span)); a[i] = a[i + 1] = a[i + 2] = v; }
          cx.putImageData(d, 0, 0);
        }
        resolve(c);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Bild')); };
      img.src = url;
    });
  }
  function loadScript(src) {
    return new Promise(function (res, rej) {
      if (document.querySelector('script[data-src="' + src + '"]')) return res();
      var s = document.createElement('script'); s.src = src; s.dataset.src = src; s.onload = res; s.onerror = function () { rej(new Error('Skript ' + src)); };
      document.head.appendChild(s);
    });
  }
  var ocrWorker = null, ocrProgress = null;
  function getOcr() {
    if (ocrWorker) return ocrWorker;
    var abs = function (p) { return new URL(p, location.href).href; };
    ocrWorker = loadScript('vendor/ocr/tesseract.min.js').then(function () {
      return window.Tesseract.createWorker('deu', 1, { workerPath: abs('vendor/ocr/worker.min.js'), corePath: abs('vendor/ocr/core'), langPath: abs('vendor/ocr/lang'),
        workerBlobURL: false, logger: function (m) { if (ocrProgress && m.status === 'recognizing text') ocrProgress(m.progress); } });
    });
    ocrWorker.catch(function () { ocrWorker = null; });
    return ocrWorker;
  }
  function ocrFile(file, mode, progress) { return ocrFileData(file, mode, progress).then(function (d) { return d.text; }); }
  /* Text plus Zeilen mit Schrifthöhe (für Produktname = größte Schrift) */
  function ocrFileData(file, mode, progress, need) {
    function shape(data) {
      var lines = data.lines;
      if (!lines && data.blocks) { lines = []; data.blocks.forEach(function (b) { (b.paragraphs || []).forEach(function (pg) { lines.push.apply(lines, pg.lines || []); }); }); }
      lines = (lines || []).map(function (l) { return { text: l.text, height: l.bbox ? l.bbox.y1 - l.bbox.y0 : 0, y: l.bbox ? l.bbox.y0 : 0, conf: l.confidence }; });
      // Güte: Buchstaben in sicher erkannten Zeilen
      var score = lines.reduce(function (a, l) { return a + (l.conf >= 50 ? (String(l.text).match(/[A-Za-zÄÖÜäöüß]/g) || []).length * l.conf / 100 : 0); }, 0);
      return { text: data.text || '', lines: lines, score: score };
    }
    // Versuche nacheinander: normal, verstreuter Text (PSM 11, z. B. bunte Vorderseiten), 90°, 270° (hochkant gedruckte Angaben).
    // Weiter, solange need() noch etwas vermisst (Standard: schwache Güte). Text aller Versuche wird zusammengeführt.
    need = need || function (d) { return d.score < 40; };
    return fileToCanvas(file, 2000, true).then(function (cv) {
      var tries = mode === 'receipt' ? [[0, null], [90, null], [270, null]] : [[0, null], [0, '11'], [90, null], [270, null]];
      return tries.reduce(function (pr, tr) {
        return pr.then(function (acc) {
          if (acc && !need(acc)) return acc;
          return ocrCanvas(tr[0] ? rotateCanvas(cv, tr[0]) : cv, mode, progress, tr[1]).then(shape).then(function (r) {
            if (!acc) return r;
            var best = r.score > acc.score ? r : acc;
            return { text: acc.text + '\n' + r.text, lines: best.lines, score: best.score };
          });
        });
      }, Promise.resolve(null));
    });
  }
  function rotateCanvas(cv, deg) {
    var c = document.createElement('canvas'); c.width = cv.height; c.height = cv.width;
    var x = c.getContext('2d'); x.translate(c.width / 2, c.height / 2); x.rotate(deg * Math.PI / 180); x.drawImage(cv, -cv.width / 2, -cv.height / 2);
    return c;
  }
  function ocrCanvas(cv, mode, progress, psm) {
    return getOcr().then(function (w) {
      return w.setParameters({ tessedit_pageseg_mode: psm || (mode === 'receipt' ? '6' : '3'), preserve_interword_spaces: '1' }).then(function () {
        ocrProgress = progress; return w.recognize(cv);
      });
    }).then(function (res) { ocrProgress = null; return (res && res.data) || { text: '' }; }, function (e) { ocrProgress = null; throw e; });
  }
  function ocrRaw(file, mode, progress) {
    return Promise.all([fileToCanvas(file, 2000, true), getOcr()]).then(function (r) {
      var w = r[1];
      return w.setParameters({ tessedit_pageseg_mode: mode === 'receipt' ? '6' : '3', preserve_interword_spaces: '1' }).then(function () {
        ocrProgress = progress; return w.recognize(r[0]);
      });
    }).then(function (res) { ocrProgress = null; return (res && res.data) || { text: '' }; }, function (e) { ocrProgress = null; throw e; });
  }
  window.NVOcr = { ocrFile: ocrFile, ocrFileData: function (f, m, n) { return ocrFileData(f, m, null, n); } }; // für automatische Tests

  /* ---------- Produktsuche per Strichcode ---------- */
  // Offene Produktdatenbanken (alle Open-Food-Facts-Projekte): Lebensmittel, Kosmetik/Hygiene, Tiernahrung, sonstige Produkte
  var PRODUCT_DBS = [
    { host: 'https://world.openfoodfacts.org', name: 'Open Food Facts', category: null },
    { host: 'https://world.openbeautyfacts.org', name: 'Open Beauty Facts', category: 'Hygiene' },
    { host: 'https://world.openpetfoodfacts.org', name: 'Open Pet Food Facts', category: 'Tiernahrung' },
    { host: 'https://world.openproductsfacts.org', name: 'Open Products Facts', category: null }
  ];
  function lookupProduct(code) {
    var local = Object.keys(state.items).map(function (k) { return state.items[k]; }).filter(function (x) { return F(x, 'barcode', null) === code; })
      .sort(function (a, b) { return b.updatedTs - a.updatedTs; })[0];
    if (local) {
      var o = {}; ['name', 'category', 'unit', 'content', 'contentUnit', 'kcal100', 'kcalBasis', 'kcalSrc', 'kcal', 'liter', 'lid', 'minStock', 'usePerMonth', 'shops'].forEach(function (k) { o[k] = F(local, k, null); });
      return Promise.resolve({ source: 'local', data: o });
    }
    if (navigator.onLine === false) return Promise.resolve({ source: 'offline' });
    var errors = 0, checked = [];
    // Es wird nur der Strichcode übertragen (keine Bestands- oder Haushaltsdaten, keine Cookies, kein Referrer).
    function tryDb(i) {
      if (i >= PRODUCT_DBS.length) return { source: errors === PRODUCT_DBS.length ? 'error' : 'notfound', checked: checked };
      var db = PRODUCT_DBS[i], ctl = window.AbortController ? new AbortController() : null, tm = setTimeout(function () { if (ctl) ctl.abort(); }, 8000);
      return fetch(db.host + '/api/v2/product/' + encodeURIComponent(code) + '.json?fields=product_name,product_name_de,brands,quantity,product_quantity,product_quantity_unit,nutriments',
        { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: ctl ? ctl.signal : undefined })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          clearTimeout(tm); var p = C.parseOffProduct(j);
          if (!p || !p.name) { checked.push(db.name + ': ' + t('db_notfound')); return tryDb(i + 1); }
          if (p.kcalSrc) p.kcalSrc = p.kcalSrc.replace('Open Food Facts', db.name);
          if (db.category) p.category = db.category;
          return { source: 'off', db: db.name, data: p };
        }, function () { clearTimeout(tm); errors++; checked.push(db.name + ': ' + t('db_error')); return tryDb(i + 1); });
    }
    return Promise.resolve(tryDb(0));
  }
  window.NVLookup = lookupProduct; // für automatische Tests

  function scanAndStore(camPre) {
    return scanBarcode(camPre).then(function (code) {
      if (!code) return;
      var known = C.active(state.items).filter(function (x) { return F(x, 'barcode', null) === code; })[0];
      if (known) return bookDialog(known.id, 'in', null, { next: 'scan' });
      toast(t('lookup_running'));
      return lookupProduct(code).then(function (res) {
        var pre = { barcode: code, focusQty: true, stay: true, unit: 'Packung', next: 'scan' };
        if (res.data) Object.keys(res.data).forEach(function (k) { if (res.data[k] !== null && k !== 'packs') pre[k] = res.data[k]; });
        if (res.data && res.data.packs > 1) pre.notice = t('off_multipack', { n: res.data.packs });
        if (res.source !== 'off' && res.source !== 'local') pre.showPhotos = true;
        pre.notice = (pre.notice ? pre.notice + ' ' : '') + t('lookup_' + res.source, { db: res.db || '' }) + (res.checked ? ' (' + res.checked.join(' · ') + ', ' + t('db_code', { c: code }) + ')' : '');
        return itemForm(null, pre);
      });
    });
  }

  // Suchen per Strichcode: Artikel öffnen (Bestand, Chargen, MHD)
  function scanAndFind() {
    return scanBarcode().then(function (code) {
      if (!code) return;
      var hits = C.active(state.items).filter(function (x) { return F(x, 'barcode', null) === code; });
      if (hits.length) { location.hash = '#/item/' + encodeURIComponent((hits.filter(function (x) { return x.qty > 0; })[0] || hits[0]).id); return; }
      return openDialog({ title: t('scan_find'), submitLabel: t('take_store_instead'), body: '<p>' + esc(t('take_unknown', { c: code })) + '</p>', onSubmit: function () { return true; } })
        .then(function (ok) { if (ok) scanAndStore(); });
    });
  }

  // Verbrauch per Strichcode: Artikel suchen, Entnahme mit Menge 1 vorbelegen
  function scanAndTake(camPre) {
    return scanBarcode(camPre).then(function (code) {
      if (!code) return;
      var hits = C.active(state.items).filter(function (x) { return F(x, 'barcode', null) === code; });
      var known = hits.filter(function (x) { return x.qty > 0; })[0] || hits[0];
      if (known && known.qty > 0) return bookDialog(known.id, 'out', 1, { next: 'scanout' });
      return openDialog({
        title: t('take_title'), submitLabel: t('take_store_instead'),
        body: '<p>' + esc(known ? t('take_empty', { n: F(known, 'name') }) : t('take_unknown', { c: code })) + '</p>',
        onSubmit: function () { return true; }
      }).then(function (ok) { if (ok) { if (known) return bookDialog(known.id, 'in', null, { next: 'scan' }); return scanAndStore(); } });
    });
  }

  /* ---------- Kassenbon ---------- */
  function prettyName(s) { return s.toLowerCase().replace(/(^|[\s\-\/])([a-zäöü])/g, function (m, a, b) { return a + b.toUpperCase(); }); }
  function startReceipt(file) {
    ui.receipt = { status: 'ocr', progress: 0, lines: [], text: '' };
    if (location.hash !== '#/receipt') location.hash = '#/receipt'; else render();
    ocrFile(file, 'receipt', function (p) {
      ui.receipt.progress = p;
      var pr = document.getElementById('ocrProg'); if (pr) { pr.value = p; pr.textContent = Math.round(p * 100) + ' %'; }
    }).then(function (text) {
      var lines = C.parseReceipt(text).map(function (l) {
        var m = C.matchReceiptLine(l, state);
        return { raw: l.raw, name: l.name, key: l.key, price: l.price, qty: l.qty, qtyUnit: l.qtyUnit, status: m.status,
          choice: m.status === 'ignore' ? '__ignore' : (m.iid || ''), checked: false, mhd: null };
      });
      ui.receipt = { status: 'review', lines: lines, text: text };
      render();
    }).catch(function (e) { console.error(e); ui.receipt = { status: 'error' }; render(); });
  }
  function vReceipt() {
    var R = ui.receipt, head = '<p><a class="back" href="#/stock">‹ ' + esc(t('back')) + '</a></p><h1 tabindex="-1">' + esc(t('receipt_title')) + '</h1>';
    if (!R) return head + '<p class="muted">' + esc(t('receipt_none')) + '</p>';
    if (R.status === 'ocr') return head + '<p role="status">' + esc(t('receipt_ocr')) + '</p><progress id="ocrProg" max="1" value="' + (R.progress || 0) + '">0 %</progress><p class="hint">' + esc(t('ocr_first_hint')) + '</p>';
    if (R.status === 'error') return head + '<p role="alert" class="errbox">' + esc(t('ocr_failed')) + '</p>';
    var items = activeSorted(state.items), itemTs = lastUse(function (o) { return o.data && o.data.iid; }), checked = R.lines.filter(function (l) { return l.checked; }).length;
    return head + '<p>' + esc(t('receipt_found', { n: R.lines.length })) + ' ' + esc(t('receipt_tick_hint')) + '</p>' +
      (R.lines.length ? '<div class="btnrow"><button class="btn small" data-act="receipt-all">' + esc(t('receipt_all')) + '</button></div><ol class="list rlines">' + R.lines.map(function (l, i) {
        var badgeKey = l.choice === '__ignore' ? ['b-muted', 'rs_ignore'] : !l.choice ? ['b-bad', 'rs_unknown'] : l.status === 'alias' ? ['b-good', 'rs_alias'] : l.status === 'new' ? ['b-good', 'rs_new'] : ['b-warn', 'rs_suggest'];
        var ign = l.choice === '__ignore', it = l.choice && state.items[l.choice];
        var title = it ? F(it, 'name') : prettyName(l.name);
        return '<li class="card rline' + (l.checked ? ' ticked' : '') + '">' +
          '<div class="rhead">' + (ign ? '' : '<input type="checkbox" id="f_r' + i + '_check"' + (l.checked ? ' checked' : '') + ' aria-label="' + esc(t('receipt_tick') + ': ' + title) + '">') +
          '<label for="f_r' + i + '_check" class="grow"><strong>' + esc(title) + '</strong> ' + badge(badgeKey[0], t(badgeKey[1])) + '<br><code class="small">' + esc(l.raw) + '</code></label></div>' +
          field({ name: 'r' + i + '_item', label: t('receipt_item'), type: 'select', value: l.choice, options: [['', t('receipt_choose')], ['__new', t('receipt_new')], ['__ignore', t('receipt_ignore')]].concat(byRecent(items, function (x) { return x.id; }, itemTs).map(function (x) { return [x.id, F(x, 'name') + (F(x, 'unit', '') ? ' (' + F(x, 'unit') + ')' : '')]; })) }) +
          (l.choice && !ign ? '<div class="pair">' + field({ name: 'r' + i + '_qty', label: t('f_amount') + (l.qtyUnit ? ' (' + t('receipt_weight', { q: num(l.qty) }) + ')' : ''), type: 'num', value: String(l.qty).replace('.', ',') }) +
            field({ name: 'r' + i + '_mhd', label: t('mhd_label'), type: 'date', value: l.mhd || '' }) + '</div>' : '') + '</li>';
      }).join('') + '</ol>' : '<p class="muted">' + esc(t('receipt_nolines')) + '</p>') +
      '<div class="btnrow sticky-actions"><button class="btn primary" data-act="receipt-book">' + esc(t('receipt_book_n', { n: checked })) + '</button><button class="btn" data-act="receipt-discard">' + esc(t('receipt_discard')) + '</button></div>' +
      '<details class="card"><summary>' + esc(t('receipt_text')) + '</summary><pre class="ocrtext">' + esc(R.text) + '</pre></details>';
  }
  function receiptChange(el) {
    var m = el.id.match(/^f_r(\d+)_(item|qty|mhd|check)$/); if (!m || !ui.receipt) return false;
    var l = ui.receipt.lines[Number(m[1])];
    if (m[2] === 'qty') { var q = C.parseNumber(el.value); if (q !== null && !isNaN(q) && q > 0) l.qty = q; return true; }
    if (m[2] === 'mhd') { l.mhd = C.isDate(el.value) ? el.value : null; if (l.mhd && l.choice && l.choice !== '__ignore' && !l.checked) { l.checked = true; render(); } return true; }
    if (m[2] === 'check') {
      l.checked = el.checked;
      if (l.checked && !l.choice) { toast(t('receipt_need_item'), true); }
      render(); return true;
    }
    if (el.value === '__new') {
      el.value = l.choice;
      itemForm(null, { name: prettyName(l.name), stay: true, mhd: l.mhd || '' }).then(function (iid) { if (iid) { l.choice = iid; l.status = 'new'; l.checked = true; } render(); });
      return true;
    }
    l.choice = el.value; if (l.status === 'unknown' && el.value && el.value !== '__ignore') l.status = 'suggest';
    if (el.value === '__ignore') l.checked = false;
    render(); return true;
  }
  function receiptBook() {
    var R = ui.receipt, bad = R.lines.filter(function (l) { return l.checked && (!l.choice || l.choice === '__ignore'); });
    if (bad.length) {
      toast(t('receipt_need_item'), true);
      var i = R.lines.indexOf(bad[0]), el = document.getElementById('f_r' + i + '_item'); if (el) el.focus();
      return;
    }
    var list = [], booked = 0;
    R.lines.forEach(function (l) {
      if (l.choice === '__ignore') { if (state.aliases[l.key] !== null) list.push(['alias.set', { key: l.key, iid: null }]); return; }
      if (!l.checked || !state.items[l.choice] || state.items[l.choice].deleted) return;
      var d = { iid: l.choice, qty: l.qty, note: t('receipt_note') + ': ' + l.name }; if (l.mhd) d.mhd = l.mhd;
      list.push(['stock.in', d]); booked++;
      if (state.aliases[l.key] !== l.choice) list.push(['alias.set', { key: l.key, iid: l.choice }]);
    });
    if (!list.length) { toast(t('receipt_none_ticked'), true); return; }
    commit(mkMany(list), t('receipt_booked', { n: booked })).then(function (okd) { if (okd) { ui.receipt = null; location.hash = '#/stock'; } });
  }
  function preloadOcr() {
    var files = ['vendor/ocr/tesseract.min.js', 'vendor/ocr/worker.min.js', 'vendor/ocr/lang/deu.traineddata.gz', 'vendor/ocr/core/tesseract-core-lstm.wasm.js', 'vendor/ocr/core/tesseract-core-simd-lstm.wasm.js'];
    toast(t('ocr_preload_running'));
    return Promise.all(files.map(function (f) { return fetch(f).then(function (r) { if (!r.ok) throw new Error(f); return r.blob(); }); }))
      .then(function () { toast(t('ocr_preload_ok')); }, function () { toast(t('ocr_preload_fail'), true); });
  }

  /* ---------- Export / Import ---------- */
  function exportData(share) {
    var now = Date.now(), b = C.buildBackup(ops, { exportedAt: new Date(now).toISOString(), deviceId: device, appVersion: APP_VERSION });
    var name = 'vorratsfuchs-backup-' + today() + '.json', text = JSON.stringify(b, null, 1);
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

  // Löschen in zwei Schritten: 1. Angebot, vorher ein Backup zu exportieren; 2. endgültige Bestätigung mit Wort
  function resetAll() {
    var exp = false, before = meta.lastExport || 0;
    return openDialog({
      title: t('reset_title'), submitLabel: t('reset_skip_backup'), extraLabel: t('reset_backup_first'),
      body: '<p>' + esc(t('reset_step1')) + '</p><p class="muted">' + esc(meta.lastExport ? t('backup_hint', { when: fmtDateTime(meta.lastExport) }).split('.')[0] + '.' : t('backup_never')) + '</p>',
      onExtra: function () { exp = true; },
      onSubmit: function () {
        if (!exp) return true;
        exp = false;
        return Promise.resolve(exportData(!!navigator.canShare)).then(function () { return true; }, function () { return true; });
      }
    }).then(function (go) {
      if (!go) return;
      var saved = (meta.lastExport || 0) > before;
      return openDialog({
        title: t('reset_title'), danger: true, submitLabel: t('reset_final_btn'),
        body: (saved ? '<p class="note">' + esc(t('reset_saved')) + '</p>' : '<p class="note">' + esc(t('reset_unsaved')) + '</p>') +
          '<p><strong>' + esc(t('reset_step2')) + '</strong></p>' + field({ name: 'word', label: t('reset_word_label'), autofocus: true }),
        onSubmit: function (f) {
          if (val(f, 'word').toUpperCase() !== t('reset_word')) return { word: t('reset_wrong') };
          return Store.clearAll().then(function () { return Store.setMeta({ deviceId: newDeviceId() }); }).then(reload)
            .then(function () { location.hash = '#/overview'; toast(t('reset_ok')); return true; });
        }
      });
    });
  }

  /* ---------- Ereignisse ---------- */
  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-act]');
    if (!el || el.tagName === 'INPUT') return;
    var a = el.dataset.act, d = el.dataset;
    switch (a) {
      case 'item-new': itemForm(null, { next: 'form' }); break;
      case 'scan-in': scanAndStore(); break;
      case 'scan-out': scanAndTake(); break;
      case 'scan-find': scanAndFind(); break;
      case 'op-void': voidDialog(d.iid, d.ref); break;
      case 'group-in': groupInDialog(d.gid, Number(d.qty)); break;
      case 'receipt-book': receiptBook(); break;
      case 'receipt-all': if (ui.receipt) { ui.receipt.lines.forEach(function (l) { if (l.choice && l.choice !== '__ignore') l.checked = true; }); render(); } break;
      case 'receipt-discard': ui.receipt = null; location.hash = '#/stock'; break;
      case 'ocr-preload': preloadOcr(); break;
      case 'item-edit': itemForm(state.items[d.iid]); break;
      case 'item-delete': confirmDialog(t('confirm_delete_item', { name: F(state.items[d.iid], 'name') }), t('delete'), true).then(function (y) {
        if (y) commit([mk('item.delete', { iid: d.iid })], t('deleted_ok')).then(function () { location.hash = '#/stock'; });
      }); break;
      case 'freeze': freezeDialog(d.iid); break;
      case 'book': bookDialog(d.iid, d.kind, d.qty ? Number(d.qty) : null); break;
      case 'care': careDialog(d.iid, d.kind); break;
      case 'adv-yes': adviceAct(Number(d.i), true); break;
      case 'mp-dismiss': mpCommit([]); break;
      case 'suspect-fix': var si = state.items[d.iid], sp = si && C.kcalSuspect(si);
        if (sp) commit([mk('item.upsert', { iid: d.iid, kcal: null, kcal100: sp.value, kcalBasis: sp.unit, kcalSrc: t('src_manual') })], t('saved_ok')); break;
      case 'adv-no': adviceAct(Number(d.i), false); break;
      case 'task-new': taskForm(d.lid, null); break;
      case 'task-edit': var tke = state.tasks[d.tid]; if (tke) taskForm(F(tke, 'lid'), tke); break;
      case 'task-done': taskDoneDialog(d.tid); break;
      case 'task-delete': confirmDialog(t('confirm_delete_task', { name: F(state.tasks[d.tid], 'name') }), t('delete'), true).then(function (y) {
        if (y) commit([mk('task.delete', { tid: d.tid })], t('deleted_ok'));
      }); break;
      case 'person-new': personForm(null); break;
      case 'person-edit': personForm(state.persons[d.pid]); break;
      case 'person-delete': confirmDialog(t('confirm_delete_person', { name: F(state.persons[d.pid], 'name') }), t('delete'), true).then(function (y) {
        if (y) commit([mk('person.delete', { pid: d.pid })], t('deleted_ok'));
      }); break;
      case 'loc-new': locationForm(null); break;
      case 'loc-edit': locationForm(state.locations[d.lid]); break;
      case 'loc-delete':
        var n = C.active(state.items).filter(function (it) { return C.itemLids(it).indexOf(d.lid) >= 0; }).length;
        if (n) { openDialog({ title: t('locations_title'), body: '<p role="alert">' + esc(t('location_in_use', { n: n })) + '</p>', submitLabel: null, cancelLabel: t('close') }); break; }
        confirmDialog(t('confirm_delete_location', { name: F(state.locations[d.lid], 'name') }), t('delete'), true).then(function (y) {
          if (y) commit([mk('location.delete', { lid: d.lid })], t('deleted_ok')).then(function () { if (location.hash.indexOf('#/location/') === 0) location.hash = '#/locations'; });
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
    if (el.id && el.id.indexOf('f_r') === 0 && receiptChange(el)) return;
    if ((el.id === 'receiptFile' || el.id === 'receiptFileQ') && el.files && el.files[0]) { var rf = el.files[0]; el.value = ''; startReceipt(rf); return; }
    if (el.id === 'importFile' && el.files && el.files[0]) {
      var file = el.files[0]; el.value = '';
      file.text().then(importText).catch(function () { toast(t('ie_read'), true); });
    }
  });
  document.addEventListener('submit', function (ev) {
    var f = ev.target;
    if (f.id === 'minPlanForm') { ev.preventDefault(); var sel = mpSelected(f); if (sel.length) mpCommit(sel); return; }
    if (f.id === 'minDaysForm') {
      ev.preventDefault();
      var map = {}, cats = mdCats();
      cats.forEach(function (c, i) { var v = Number(String(f.elements['md' + i].value).replace(',', '.')); if (Number.isInteger(v) && v >= 1 && v <= 999 && v !== C.MIN_DAYS_DEFAULT) map[c] = v; });
      var old = state.settings.minDays || {}, val = Object.keys(map).length ? map : null;
      if (JSON.stringify(old && Object.keys(old).length ? old : null) === JSON.stringify(val)) { toast(t('saved_ok')); return; }
      commit(mkMany([['settings.set', { key: 'minDays', value: val }]]), t('saved_ok'));
      return;
    }
    if (f.id === 'targetForm') {
      ev.preventDefault();
      var e = {}, v = optInt(f, 'targetDays', e, 1, 3650), vw = optInt(f, 'targetDaysWater', e, 1, 3650), vm = optInt(f, 'targetMonthsUse', e, 1, 120);
      showInlineErrors(f, e);
      if (hasErr(e)) return;
      var tl = [];
      if (v !== state.settings.targetDays) tl.push(['settings.set', { key: 'targetDays', value: v }]);
      if (vw !== state.settings.targetDaysWater) tl.push(['settings.set', { key: 'targetDaysWater', value: vw }]);
      if (vm !== state.settings.targetMonthsUse) tl.push(['settings.set', { key: 'targetMonthsUse', value: vm }]);
      if (tl.length) commit(mkMany(tl), t('saved_ok')); else toast(t('saved_ok'));
    }
    if (f.id === 'settingsForm') {
      ev.preventDefault();
      var er = {}, x = optInt(f, 'expiryWarnDays', er, 0, 3650), y = optInt(f, 'backupReminderDays', er, 1, 365);
      var ad = optInt(f, 'adviceDeviation', er, 5, 500), am = optInt(f, 'adviceMinDays', er, 7, 365);
      if (ad === null) er.adviceDeviation = t('err_required'); if (am === null) er.adviceMinDays = t('err_required');
      if (x === null) er.expiryWarnDays = t('err_required');
      if (y === null) er.backupReminderDays = t('err_required');
      showInlineErrors(f, er);
      if (hasErr(er)) return;
      var list = [], s = state.settings, ce = val(f, 'countExpired');
      if (x !== s.expiryWarnDays) list.push(['settings.set', { key: 'expiryWarnDays', value: x }]);
      if (y !== s.backupReminderDays) list.push(['settings.set', { key: 'backupReminderDays', value: y }]);
      if (ad !== s.adviceDeviation) list.push(['settings.set', { key: 'adviceDeviation', value: ad }]);
      if (am !== s.adviceMinDays) list.push(['settings.set', { key: 'adviceMinDays', value: am }]);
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

  // Updates: gemeinsame Update-Steuerung (update.js) – Einstellung je Gerät unter Einstellungen → Updates
  if (window.AppUpdate) AppUpdate.init({ app: 'vorratsapp', version: APP_VERSION,
    isBusy: function () { return document.getElementById('dlg').open || document.getElementById('scan').open; } });
})();
