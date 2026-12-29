/* Update-Steuerung für die Offline-Apps (gleiche Datei in allen Apps).
   Der Service Worker lädt neue Versionen im Hintergrund in einen eigenen Cache, liefert aber weiter die
   „festgelegte“ (gepinnte) Version aus, bis die App sie freigibt (Nachricht APPLY). So gilt die Wahl auch,
   wenn das System den neuen Service Worker von selbst aktiviert (z. B. nach dem Schließen der App).
   Einstellung je Gerät (localStorage, Schlüssel <app>.update):
     auto   – automatisch aktualisieren, danach Hinweis mit Änderungen (Standard)
     silent – automatisch aktualisieren, ohne Hinweis
     ask    – vor jedem Update fragen (Änderungen unter „Mehr“)
     off    – bis auf Weiteres keine Updates
   Änderungen stehen in changes.json: [{ "version": "1.2.0", "date": "2026-12-29", "changes": ["…"] }, …] */
(function () {
  'use strict';
  var MODES = [['auto', 'Automatisch, mit Hinweis (Standard)'], ['silent', 'Automatisch, ohne Hinweis'],
    ['ask', 'Vorher fragen'], ['off', 'Keine Updates']];
  var cfg = null, reg = null, pending = null, dismissed = false, reloading = false;

  function ls(k, v) { try { if (v === undefined) return localStorage.getItem(cfg.app + '.' + k); localStorage.setItem(cfg.app + '.' + k, v); } catch (e) { return null; } }
  function mode() { var m = ls('update'); return MODES.some(function (x) { return x[0] === m; }) ? m : 'auto'; }
  function cmp(a, b) { // Versionsvergleich 1.2.10 > 1.2.9
    var x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (var i = 0; i < Math.max(x.length, y.length); i++) { var d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 ? 1 : -1; }
    return 0;
  }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmt(d) { var p = String(d || '').split('-'); return p.length === 3 ? p[2] + '.' + p[1] + '.' + p[0] : ''; }

  function ask(w, msg) { // Frage an den wartenden Service Worker
    return new Promise(function (res) {
      var ch = new MessageChannel(), t = setTimeout(function () { res(null); }, 3000);
      ch.port1.onmessage = function (e) { clearTimeout(t); res(e.data); };
      try { w.postMessage(msg, [ch.port2]); } catch (e) { clearTimeout(t); res(null); }
    });
  }
  function changesFrom(cacheName, from, to) {
    var get = cacheName ? caches.open(cacheName).then(function (c) { return c.match('changes.json'); }) : fetch('changes.json', { cache: 'no-store' });
    return get.then(function (r) { return r ? r.json() : []; }).catch(function () { return []; }).then(function (list) {
      return (list || []).filter(function (e) { return cmp(e.version, from) > 0 && (!to || cmp(e.version, to) <= 0); }).sort(function (a, b) { return cmp(b.version, a.version); });
    });
  }
  function listHtml(entries) {
    if (!entries.length) return '<p class="upd-muted">Keine Angaben zu Änderungen.</p>';
    return entries.map(function (e) {
      return '<p class="upd-ver">Version ' + esc(e.version) + (e.date ? ' · ' + esc(fmt(e.date)) : '') + '</p><ul>' + (e.changes || []).map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul>';
    }).join('');
  }

  function banner(title, entries, buttons) {
    var b = document.getElementById('updBanner');
    if (!b) { b = document.createElement('div'); b.id = 'updBanner'; b.className = 'upd'; b.setAttribute('role', 'status'); b.setAttribute('aria-live', 'polite'); document.body.appendChild(b); }
    b.innerHTML = '<p class="upd-title">' + esc(title) + '</p>' +
      '<details class="upd-more"><summary>Mehr</summary>' + listHtml(entries) + '</details>' +
      '<div class="upd-btns">' + buttons.map(function (x, i) { return '<button type="button" class="upd-btn' + (x.primary ? ' upd-primary' : '') + '" data-i="' + i + '">' + esc(x.label) + '</button>'; }).join('') + '</div>';
    b.hidden = false;
    b.querySelectorAll('button[data-i]').forEach(function (btn) { btn.addEventListener('click', function () { b.hidden = true; buttons[Number(btn.dataset.i)].run(); }); });
  }
  function hideBanner() { var b = document.getElementById('updBanner'); if (b) b.hidden = true; }

  function sw() { return navigator.serviceWorker.controller || (reg && reg.active); }
  function activate() { // neue Version übernehmen; danach lädt die App einmal neu
    var w = sw(); if (!pending || !w || reloading) return;
    if (cfg.isBusy && cfg.isBusy()) { setTimeout(activate, 2000); return; }
    ask(w, { type: 'APPLY' }).then(function () { reloading = true; location.reload(); });
  }
  function refresh() { // fragt den Service Worker, ob eine neuere Version bereitliegt
    var w = sw(); if (!w) return;
    ask(w, { type: 'GET_VERSION' }).then(function (info) {
      if (!info || !info.version || cmp(info.version, cfg.version) <= 0) { pending = null; renderSettings(); return; }
      if (pending && pending.version === info.version) return;
      pending = info;
      var m = mode();
      renderSettings();
      if (m === 'auto' || m === 'silent') return activate();
      if (m === 'ask' && !dismissed) {
        changesFrom(pending.cache, cfg.version, pending.version).then(function (list) {
          banner('Neues Update verfügbar: Version ' + pending.version, list, [
            { label: 'Später', run: function () { dismissed = true; } },
            { label: 'Jetzt aktualisieren', primary: true, run: activate }]);
        });
      }
    });
  }
  function check() { if (reg) reg.update().catch(function () {}); }

  function showUpdated() { // nach einem automatischen Update einmal zeigen, was neu ist
    var seen = ls('seen');
    ls('seen', cfg.version);
    if (!seen || seen === cfg.version || mode() !== 'auto') return;
    changesFrom(null, seen, cfg.version).then(function (list) {
      banner('Aktualisiert auf Version ' + cfg.version, list, [{ label: 'OK', primary: true, run: function () {} }]);
    });
  }

  var settingsEl = null;
  function renderSettings(el) {
    if (el) settingsEl = el;
    if (!cfg || !settingsEl || !document.body.contains(settingsEl)) return; // vor init(): nur merken
    var m = mode();
    settingsEl.innerHTML = '<label class="upd-label" for="updMode">Bei neuer Version</label><select id="updMode">' +
      MODES.map(function (x) { return '<option value="' + x[0] + '"' + (x[0] === m ? ' selected' : '') + '>' + esc(x[1]) + '</option>'; }).join('') + '</select>' +
      '<p class="upd-muted">Installiert: Version ' + esc(cfg.version) + (pending ? ' · bereit: Version ' + esc(pending.version) : '') + '</p>' +
      (pending ? '<button type="button" class="upd-btn upd-primary" id="updNow">Jetzt auf Version ' + esc(pending.version) + ' aktualisieren</button>' : '') +
      '<button type="button" class="upd-btn" id="updCheck">Nach Updates suchen</button>' +
      '<details class="upd-more"><summary>Was ist neu?</summary><div id="updLog"></div></details>';
    settingsEl.querySelector('#updMode').addEventListener('change', function (e) {
      ls('update', e.target.value); dismissed = false;
      if (pending && (e.target.value === 'auto' || e.target.value === 'silent')) activate();
    });
    var now = settingsEl.querySelector('#updNow'); if (now) now.addEventListener('click', activate);
    settingsEl.querySelector('#updCheck').addEventListener('click', function (e) { e.target.textContent = 'Suche …'; check(); setTimeout(function () { if (document.body.contains(e.target)) e.target.textContent = 'Nach Updates suchen'; }, 3000); });
    changesFrom(null, '0', cfg.version).then(function (list) { var d = settingsEl && settingsEl.querySelector('#updLog'); if (d) d.innerHTML = listHtml(list.slice(0, 10)); });
  }

  function init(o) {
    cfg = o;
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') { renderSettings(); return; }
    // Ein neuer Service Worker übernimmt sofort, liefert aber weiter die festgelegte Version: kein Neuladen nötig, nur nachfragen
    navigator.serviceWorker.addEventListener('controllerchange', function () { setTimeout(refresh, 300); });
    navigator.serviceWorker.register(o.sw || 'sw.js', { updateViaCache: 'none' }).then(function (r) {
      reg = r;
      navigator.serviceWorker.ready.then(refresh);
      r.addEventListener('updatefound', function () {
        var w = r.installing; if (!w) return;
        w.addEventListener('statechange', function () { if (w.state === 'activated') setTimeout(refresh, 300); });
      });
      document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') check(); });
      setInterval(check, 30 * 60 * 1000);
    }).catch(function (e) { if (window.console) console.warn('SW', e); });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showUpdated); else showUpdated();
    renderSettings();
  }

  window.AppUpdate = { init: init, renderSettings: renderSettings, hide: hideBanner, refresh: refresh, _cmp: cmp };
})();
