// Offline support: the whole app is precached. Pages are served network-first
// (so updates show up on the next visit) and fall back to the cache offline.
// Bump VERSION when files change.

const VERSION = '1.3.0';
const CACHE = `otp-vault-${VERSION}`;
const ASSETS = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/clipit/protocol.js',
  'js/clipit/relay.js',
  'js/clipit/session.js',
  'js/clipit/settings.js',
  'js/clipit/ui.js',
  'js/crypto.js',
  'js/dom.js',
  'js/i18n.js',
  'js/icons.js',
  'js/importers.js',
  'js/keys-ui.js',
  'js/keys.js',
  'js/model.js',
  'js/otp.js',
  'js/qr.js',
  'js/store.js',
  'js/vault.js',
  'vendor/jsQR.js',
  'vendor/noble-pq.js',
  'vendor/qrcode.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(ASSETS.map(a => new Request(a, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('otp-vault-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await Promise.race([fetch(req), timeout(4000)]);
      if (res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    } catch {
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') return cache.match('index.html');
      return Response.error();
    }
  })());
});
