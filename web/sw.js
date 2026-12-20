/* One-shot cleanup (shell v14). iOS Safari breaks when a worker intercepts page fetches,
   so this worker deletes its caches, reloads open windows, and unregisters. */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) { return caches.delete(k); }));
  }).then(function () {
    return self.clients.claim();
  }).then(function () {
    return self.clients.matchAll({ type: 'window' });
  }).then(function (clients) {
    clients.forEach(function (client) {
      if (client.navigate) client.navigate(client.url);
    });
    return self.registration.unregister();
  }));
});
