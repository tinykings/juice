// Both filled in by scripts/postbuild.mjs. Keep the shell and its hashed assets
// together for the lifetime of a build, including while a new build downloads.
const BUILD_ID = 'dev';
const BUILD_ASSETS = [];

const CACHE_NAME = `juice-${BUILD_ID}`;
const STATIC_ASSETS = [
  './index.html',
  './manifest.json',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png',
  './favicon-48.png',
  './add-task.png',
  ...BUILD_ASSETS
];
const SHELL_URL = new URL('./index.html', self.location.href).href;
const APP_URL = new URL('./', self.location.href);
const ASSET_URLS = new Set(STATIC_ASSETS.map((url) => new URL(url, self.location.href).href));

self.addEventListener('install', (event) => {
  // A failed download must leave the current worker in place. Bypass the HTTP
  // cache so an old index.html cannot be paired with a new build's scripts.
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(
      STATIC_ASSETS.map((url) => new Request(new URL(url, self.location.href), { cache: 'reload' }))
    ))
  );
  // Let an update wait until existing app windows close, so it cannot replace
  // the assets underneath an open page. First installs activate automatically.
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter((name) => name.startsWith('juice-') && name !== CACHE_NAME)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  const isNavigation = request.mode === 'navigate' ||
    request.headers.get('accept')?.includes('text/html');
  const isAppPage = url.pathname === APP_URL.pathname || url.pathname === new URL(SHELL_URL).pathname;

  // Query parameters (capture links and OAuth callbacks) use the same shell;
  // the page still reads them from window.location. Other routes stay on network.
  if (isNavigation && !isAppPage) return;
  if (!isNavigation && !ASSET_URLS.has(url.href)) return;

  const cacheKey = isNavigation ? SHELL_URL : request;
  const response = caches.open(CACHE_NAME).then(async (cache) => {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    // Normally everything is precached. Recover individual evicted entries on
    // demand, and keep the worker alive until the cache write completes.
    const fresh = await fetch(isNavigation ? SHELL_URL : request);
    if (fresh.ok) {
      try {
        await cache.put(cacheKey, fresh.clone());
      } catch {
        // Storage pressure must not prevent a successful network load.
      }
    }
    return fresh;
  }).catch(() => new Response('Offline', { status: 503 }));

  event.respondWith(response);
  event.waitUntil(response.then(() => {}));
});
