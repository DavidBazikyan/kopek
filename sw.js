// Kopek web app service worker (copied into dist/ by build-web.mjs).
// Keeps the app working offline: pages network-first, built files cache-first.
const VERSION = '1.0.0-mxgdbfh4';
const BASE = '/kopek';
const CACHE = `kopek-${VERSION}`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll([`${BASE}/`, `${BASE}/manifest.webmanifest`]))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Other sites (exchange rates) and the update check always go to the network.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/version.json')) return;

  if (request.mode === 'navigate') {
    // Pages: the newest from the network, the cached app shell when offline.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(`${BASE}/`, copy));
          }
          return response;
        })
        .catch(() => caches.match(`${BASE}/`))
    );
    return;
  }

  // Built files have content hashes in their names, so a cached copy is always right.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
