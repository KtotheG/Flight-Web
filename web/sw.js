/* One-shot Airspace cache cleanup (shell v24). No fetch interception. */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (key) {
      return key.indexOf('flight-web-') === 0;
    }).map(function (key) { return caches.delete(key); }));
  }).then(function () { return self.registration.unregister(); }));
});
