const CACHE_NAME = 'share-anything-shell-v3';
const APP_SHELL = [
  '/',
  '/manifest.webmanifest',
  '/runtime-config.js',
  '/native-bridge.js',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/favicon.png',
  '/privacy.html',
  '/terms.html'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('share-anything-shell-') && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname === '/health' || url.pathname === '/healthz') return;
  // Always ask the server for the live HTML and runtime configuration first.
  const networkFirst = url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/runtime-config.js';
  if (networkFirst) {
    event.respondWith(fetch(request).then(response => {
      if (response.ok) caches.open(CACHE_NAME).then(cache => cache.put(request, response.clone()));
      return response;
    }).catch(() => caches.match(request).then(cached => cached || caches.match('/'))));
    return;
  }
  event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(response => {
    if (response.ok) caches.open(CACHE_NAME).then(cache => cache.put(request, response.clone()));
    return response;
  })));
});
