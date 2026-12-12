const CACHE_NAME = 'secureauth-cache-v1';
const ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/main.js',
  '/i18n.js',
  '/strings.en.json',
  '/strings.fr.json',
  '/service-worker.js',
  'https://cdn.jsdelivr.net/npm/tailwindcss@2.2.19/dist/tailwind.min.css',
  // Add your icons and other assets here:
  '/assets/icons/icon-192.png',
  '/assets/icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS))
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key)))
    )
  );
});

self.addEventListener('fetch', eve
