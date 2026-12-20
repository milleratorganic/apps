/* Service Worker: App-Dateien offline vorhalten. Luftbilder werden nicht zwischengespeichert. */
const CACHE = 'schlagkartei-v1.5.0';
const FILES = ['./', 'index.html', 'app.css', 'app.js', 'manifest.webmanifest',
  'vendor/leaflet.js', 'vendor/leaflet.css', 'vendor/leaflet-geoman.min.js', 'vendor/leaflet-geoman.css',
  'vendor/proj4.js', 'vendor/jspdf.umd.min.js', 'vendor/jspdf.plugin.autotable.min.js', 'vendor/shp.min.js', 'vendor/fflate.js',
  'vendor/images/layers.png', 'vendor/images/layers-2x.png', 'vendor/images/marker-icon.png', 'vendor/images/marker-icon-2x.png', 'vendor/images/marker-shadow.png',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('schlagkartei-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  // Cache zuerst; große Dateien (Texterkennung, PDF) werden beim ersten Gebrauch nachgeladen und gespeichert
  e.respondWith(caches.match(e.request, {ignoreSearch: true}).then(r => r ||
    fetch(e.request).then(res => { if (res.ok && /\/vendor\//.test(u.pathname)) { const c = res.clone(); caches.open(CACHE).then(ca => ca.put(e.request, c)); } return res; })
      .catch(() => e.request.mode === 'navigate' ? caches.match('index.html') : Response.error())));
});
