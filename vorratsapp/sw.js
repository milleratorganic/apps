/* Service Worker: App vollständig offline. Version erhöhen, um den Cache zu erneuern. */
var PREFIX = 'vorratsapp-';
var CACHE = PREFIX + 'v0.11.0';
var ASSETS = ['./', 'index.html', 'app.css', 'app.js', 'core.js', 'barcode.js', 'bls.js', 'manifest.webmanifest', 'fuchs.svg', 'fuchs-192.png', 'fuchs-512.png', 'tests.html', 'tests.js'];
// Texterkennung (ca. 9 MB): wird nach der Installation im Hintergrund geladen, Fehler blockieren den Start nicht.
var OCR = ['vendor/ocr/tesseract.min.js', 'vendor/ocr/worker.min.js', 'vendor/ocr/lang/deu.traineddata.gz', 'vendor/ocr/core/tesseract-core-lstm.wasm.js', 'vendor/ocr/core/tesseract-core-simd-lstm.wasm.js'];

self.addEventListener('install', function (e) {
  // cache: 'reload' umgeht den HTTP-Cache des Browsers (GitHub Pages: 10 Min.), sonst landen alte Dateien im neuen Cache
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(ASSETS.map(function (u) { return new Request(u, { cache: 'reload' }); })); }).then(function () { return self.skipWaiting(); }));
});
// Nur eigene Caches löschen: andere Apps derselben Domain bleiben unberührt.
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf(PREFIX) === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }).then(function () {
    caches.open(CACHE).then(function (c) {
      OCR.forEach(function (f) { c.match(f).then(function (hit) { if (!hit) c.add(f).catch(function () {}); }); });
    });
  }));
});
self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  // Seiten und Manifest: zuerst Netz (max. 3 s), damit Updates sofort ankommen; offline aus dem Speicher.
  if (req.mode === 'navigate' || /manifest\.webmanifest$/.test(url.pathname)) {
    e.respondWith(caches.open(CACHE).then(function (c) {
      function fromCache() {
        return c.match(req, { ignoreSearch: true }).then(function (hit) { return hit || (req.mode === 'navigate' ? c.match('index.html') : undefined); });
      }
      var net = fetch(req, { cache: 'no-store' }).then(function (res) { if (res.ok) c.put(req, res.clone()); return res; });
      var timeout = new Promise(function (r) { setTimeout(r, 3000); });
      return Promise.race([net, timeout]).then(function (res) {
        return res || fromCache().then(function (hit) { return hit || net; });
      }).catch(function () { return fromCache().then(function (hit) { return hit || Response.error(); }); });
    }));
    return;
  }
  e.respondWith(caches.open(CACHE).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res.ok && /\/vendor\//.test(url.pathname)) c.put(req, res.clone());
        return res;
      }).catch(function () {
        if (req.mode === 'navigate') return c.match('index.html');
        return Response.error();
      });
    });
  }));
});
