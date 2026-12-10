/* Service worker: keeps the app files so it starts offline, and offers updates.
   importScripts makes a change to config.js (the app version) count as a new worker. */
importScripts('config.js');
const CACHE = 'tab-v' + (self.TAB_CONFIG ? self.TAB_CONFIG.APP_VERSION : 0);
const FILES = ['./', 'index.html', 'config.js', 'money.js', 'merge.js', 'outbox.js', 'store.js', 'sync.js', 'migrate.js', 'app.js', 'manifest.webmanifest'];
const CDN = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';

self.addEventListener('install', e => {
  // The new worker waits until the person taps "Update ready" (a SKIP_WAITING message).
  e.waitUntil(caches.open(CACHE).then(async c => {
    await c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })));
    try { await c.add(new Request(CDN, { mode: 'cors' })); } catch (err) { /* cached on first successful load instead */ }
  }));
});

self.addEventListener('message', e => { if (e.data === 'SKIP_WAITING') self.skipWaiting(); });

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('tab-v') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET') return;
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && req.url !== CDN) return;           // Supabase calls and Turnstile always go to the network
  // Cache first so the app starts instantly offline. A new release arrives through the update prompt.
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    } catch (err) {
      if (req.mode === 'navigate') return (await c.match('index.html')) || Response.error();
      return Response.error();
    }
  }));
});
