// Buy a Tree service worker.
// Strategy (never trap players on an old version):
//  - /api/*          : network only, never cached (game state is live).
//  - page navigations: network-first, cached shell only as offline fallback.
//  - static assets   : cache-first with background refresh (icons, manifest).
// Bump CACHE_VERSION whenever the shell/assets change; old caches are
// deleted on activate, and skipWaiting + clients.claim take over at once.
'use strict';

const CACHE_VERSION = 'buy-a-tree-v2';
const SHELL = [
  '/',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
  '/icon.svg',
];

const OFFLINE_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Buy a Tree 🌳 — offline</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#050807;color:#f4fff0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;padding:24px">
<div><div style="font-size:3.2rem">🌳💤</div>
<h1 style="color:#a3e635;margin:12px 0 6px">You're offline</h1>
<p style="color:#a7c4a0">Your orchard keeps growing fruit while you're away.<br>
Reconnect and reopen Buy a Tree to collect it 🧺</p></div></body></html>`;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()) // install must not fail on one asset
  );
});

// Page asks a waiting worker to take over immediately (update check on load).
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return; // writes always hit the network
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Live game state: never cached, never served stale.
  if (url.pathname.startsWith('/api/')) return;

  // Page loads: network-first so deploys reach players immediately;
  // fall back to the cached shell, then the offline page.
  if (request.mode === 'navigate' || url.pathname === '/') {
    event.respondWith(
      fetch(request)
        .then(res => {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then(cache => cache.put('/', copy));
          return res;
        })
        .catch(() => caches.match('/')
          .then(cached => cached || new Response(OFFLINE_HTML, {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })))
    );
    return;
  }

  // Static assets (icons, manifest): cache-first, refresh in background.
  event.respondWith(
    caches.match(request).then(cached => {
      const network = fetch(request)
        .then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then(cache => cache.put(request, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
