/* Service Worker: App vollständig offline. Neue Versionen werden im Hintergrund geladen und erst nach Freigabe durch die App ausgeliefert (update.js). */
var PREFIX = 'vorratsapp-';
var CACHE = PREFIX + 'v0.14.3';
var ASSETS = ['./', 'index.html', 'app.css', 'app.js', 'core.js', 'barcode.js', 'bls.js', 'update.js', 'changes.json', 'manifest.webmanifest', 'fuchs.svg', 'fuchs-192.png', 'fuchs-512.png', 'tests.html', 'tests.js'];
// Texterkennung (ca. 9 MB): wird nach der Installation im Hintergrund geladen, Fehler blockieren den Start nicht.
var LAZY = ['vendor/ocr/tesseract.min.js', 'vendor/ocr/worker.min.js', 'vendor/ocr/lang/deu.traineddata.gz', 'vendor/ocr/core/tesseract-core-lstm.wasm.js', 'vendor/ocr/core/tesseract-core-simd-lstm.wasm.js'];

/* ---- ab hier in allen Apps gleich: Auslieferung der festgelegten Version, Freigabe durch die App ---- */
var CTL = PREFIX + 'ctl'; // merkt sich unter „pin“ den Cache, der ausgeliefert wird
function getPin() { return caches.open(CTL).then(function (c) { return c.match('pin'); }).then(function (r) { return r ? r.text() : null; }); }
function setPin(name) { return caches.open(CTL).then(function (c) { return c.put('pin', new Response(name)); }); }
function versionOf(name) { return String(name || '').slice(PREFIX.length + 1); }
function cleanup(keep) { // eigene alte Caches löschen (andere Apps derselben Domain bleiben unberührt)
  return caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf(PREFIX) === 0 && k !== CTL && keep.indexOf(k) < 0; }).map(function (k) { return caches.delete(k); }));
  });
}
self.addEventListener('install', function (e) {
  // cache: 'reload' umgeht den HTTP-Cache des Browsers (GitHub Pages: 10 Min.), sonst landen alte Dateien im neuen Cache
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(ASSETS.map(function (u) { return new Request(u, { cache: 'reload' }); })); })
    .then(getPin).then(function (pin) {
      // Erstinstallation oder Umstieg von einer Version ohne Freigabe-Regel: diese Version sofort festlegen
      if (!pin) return setPin(CACHE);
      return caches.has(pin).then(function (ok) { if (!ok) return setPin(CACHE); });
    }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(getPin().then(function (pin) { return cleanup([pin, CACHE]); }).then(function () { return self.clients.claim(); }).then(function () {
    caches.open(CACHE).then(function (c) { LAZY.forEach(function (f) { c.match(f).then(function (hit) { if (!hit) c.add(f).catch(function () {}); }); }); });
  }));
});
self.addEventListener('message', function (e) {
  var d = e.data || {}, port = e.ports && e.ports[0], reply = function (x) { if (port) port.postMessage(x); };
  if (d.type === 'GET_VERSION') getPin().then(function (pin) { reply({ version: versionOf(CACHE), cache: CACHE, pinned: versionOf(pin) }); });
  if (d.type === 'APPLY') { // Freigabe: neue Version ausliefern; nachgeladene Dateien (vendor) übernehmen
    getPin().then(function (old) {
      var copy = old && old !== CACHE ? Promise.all([caches.open(old), caches.open(CACHE)]).then(function (cs) {
        return cs[0].keys().then(function (reqs) {
          return Promise.all(reqs.filter(function (r) { return /\/vendor\//.test(r.url); }).map(function (r) {
            return cs[1].match(r).then(function (hit) { if (!hit) return cs[0].match(r).then(function (res) { if (res) return cs[1].put(r, res); }); });
          }));
        });
      }) : Promise.resolve();
      return copy.then(function () { return setPin(CACHE); }).then(function () { return cleanup([CACHE]); });
    }).then(function () { reply({ ok: true, version: versionOf(CACHE) }); }, function () { reply({ ok: false }); });
  }
});
self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(getPin().then(function (pin) { return caches.open(pin || CACHE); }).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      if (req.mode === 'navigate') return c.match('index.html').then(function (h) { return h || fetch(req); });
      return fetch(req).then(function (res) {
        if (res.ok && /\/vendor\//.test(url.pathname)) c.put(req, res.clone()); // große Dateien beim ersten Gebrauch speichern
        return res;
      }).catch(function () { return Response.error(); });
    });
  }));
});
