/* Offline shell cache for the PWA. API and tiles always go to the network.
   Shell fetches skip Safari's HTTP cache so a new deploy is picked up immediately. */
var CACHE = 'flight-web-v5';
var SHELL = ['./', './index.html', './app.css', './app.css?v=5', './app.js', './app.js?v=5', './config.js', './config.js?v=5', './manifest.json', './icons/icon.svg', './icons/icon-192.png', './icons/apple-touch-icon.png'];
self.addEventListener('install', function (e) { e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); })); self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.pathname.indexOf('/api/') >= 0 || u.pathname.indexOf('/tiles/') >= 0) return;
  e.respondWith(fetch(e.request, { cache: 'no-store' }).then(function (r) {
    var copy = r.clone();
    caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
    return r;
  }).catch(function () { return caches.match(e.request); }));
});
