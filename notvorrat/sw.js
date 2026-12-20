/* Service Worker: App-Shell vollständig offline. Version erhöhen, um Cache zu erneuern. */
var PREFIX = 'notvorrat-';
var CACHE = PREFIX + 'v0.1.2';
var ASSETS = ['./', 'index.html', 'app.css', 'app.js', 'core.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'tests.html', 'tests.js'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(ASSETS); }).then(function () { return self.skipWaiting(); }));
});
// Nur eigene Caches löschen: andere Apps derselben Domain bleiben unberührt.
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf(PREFIX) === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(function (c) { return c.match(req, { ignoreSearch: true }); }).then(function (hit) {
    if (hit) return hit;
    return fetch(req).catch(function () {
      if (req.mode === 'navigate') return caches.open(CACHE).then(function (c) { return c.match('index.html'); });
      return Response.error();
    });
  }));
});
