// بيخلي واجهة التطبيق تفتح بسرعة حتى من غير نت (الأسئلة نفسها محتاجة نت)
const CACHE = 'askmyfile-v10';
const ASSETS = [
  './', './index.html', './styles.css', './app.js', './db.js', './gemini.js', './pdftools.js', './md.js', './export.js',
  './manifest.webmanifest', './vendor/pdf.min.mjs', './vendor/pdf.worker.min.mjs', './vendor/pdf-lib.min.js',
  './fonts/lalezar-ar.woff2', './fonts/lalezar-la.woff2', './fonts/plex-ar-400.woff2', './fonts/plex-ar-700.woff2', './fonts/plex-la-400.woff2', './fonts/plex-la-700.woff2',
  './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' علشان ناخد أحدث نسخة من السيرفر مش نسخة قديمة من كاش المتصفح
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// من الكاش فورًا، وتحديث الكاش في الخلفية
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const fresh = fetch(req, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        })
        .catch(() => cached);
      return cached || fresh;
    })
  );
});
