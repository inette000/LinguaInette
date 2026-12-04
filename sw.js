const CACHE = 'lingua-tavern-pwa-v17';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './style.css',
  './icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
  './src/storage.js',
  './src/reader.js',
  './src/app.js',
  './src/diff.js',
  './src/llm.js',
  './src/translator.js',
  './src/llm-parse.js',
  './src/text.js',
  './src/levels.js',
  './src/bank.js',
  './src/srs.js',
  './src/known.js',
  './src/activity.js',
  './src/article.js',
  './src/speech.js',
  './data/en_cefr.json',
  './data/en_forms.json',
  './data/sentences_en.json',
  './data/sentences_zh.json',
  './data/zh_hsk.json',
  './data/zh_chars.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    // Network first so a fresh deploy shows up; the cached shell keeps the app (and ?share=1 launches) working offline.
    event.respondWith(fetch(request).catch(async () =>
      (await caches.match(new URL('./index.html', self.location.href)))
      || (await caches.match(new URL('./', self.location.href)))
      || Response.error()));
    return;
  }
  // Stale-while-revalidate: instant offline-capable answers, silently refreshed in the background.
  event.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(request);
    const refresh = fetch(request).then((response) => {
      if (response.ok) cache.put(request, response.clone());
      return response;
    });
    if (cached) {
      event.waitUntil(refresh.catch(() => {}));
      return cached;
    }
    return refresh;
  }));
});
