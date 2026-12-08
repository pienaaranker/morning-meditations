// Serves the app shell from cache so it opens instantly and offline, and refreshes
// the cache in the background so updates arrive on the next launch.
// Requests to Gemini and GitHub are cross-origin and pass straight through.
const CACHE = 'mornings-v15';
const SHELL = [
  './', 'index.html', 'styles.css', 'app.js', 'db.js', 'util.js', 'gemini.js', 'github.js', 'recorder.js', 'import.js', 'wake.js', 'narrate.js',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' skips the HTTP cache, so an update never installs stale files.
  const requests = SHELL.map((url) => new Request(url, { cache: 'reload' }));
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(requests)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(request, { ignoreSearch: true });
    const fresh = fetch(request)
      .then((res) => { if (res.ok) cache.put(request, res.clone()); return res; })
      .catch(() => cached);
    if (cached) {
      event.waitUntil(fresh);
      return cached;
    }
    return fresh;
  }));
});
