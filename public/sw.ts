// Keeps a copy of the app's screens on the phone so it opens without signal.
// Money records are never cached here.
// This file runs in a service worker, not in a page.
declare const self: ServiceWorkerGlobalScope;

const CACHE = 'saudin-21';
const SHELL = [
  '/',
  '/app.css',
  '/app.js',
  '/ui.js',
  '/shared.js',
  '/office.js',
  '/dashboard.js',
  '/agent.js',
  '/manifest.json',
  '/robots.txt',
  '/icon-192.png',
  '/fonts/anek-devanagari-latin-wdth-normal.woff2',
  '/fonts/anek-devanagari-latin-ext-wdth-normal.woff2',
];
self.addEventListener('install', e =>
  e.waitUntil(
    caches
      .open(CACHE)
      .then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  ),
);
self.addEventListener('activate', e =>
  e.waitUntil(
    caches
      .keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  ),
);
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const saved = () => caches.match(e.request, { ignoreSearch: true });
  e.respondWith(
    fetch(e.request)
      .then(async r => {
        if (r.ok) {
          const copy = r.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        // With the office PC off, Tailscale or Cloudflare answers with an error page. Use the saved screens instead.
        return r.status >= 500 ? (await saved()) || r : r;
      })
      .catch(async () => (await saved()) || Response.error()),
  );
});
