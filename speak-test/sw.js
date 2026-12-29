/* Service worker of the phone speed test. Its one job: keep a copy of this folder's small files, so the
 * page opens without a connection after the first visit.
 *
 * It handles ONLY same-origin GET requests under its own folder, and not the three large engine files
 * (engine/): the page downloads those itself, checks them and keeps them in parts. Every other request,
 * and the rest of the site, is left to the browser untouched. It only ever deletes caches whose name
 * starts with "speak-test-shell-".
 */
const VERSION = '95985a8c';
const SHELL = 'speak-test-shell-' + VERSION;
const CORE = ["./","NOTICES.txt","app.js","data/clip-long.wav","data/clip-short.wav","data/engine-manifest.json","data/reference.json","index.html","mic-worklet.js","mic.js","model-store.js","pronunciada/LICENSE.txt","pronunciada/NOTICE.txt","pronunciada/index.mjs","pronunciada/pronunciada-module.mjs","style.css","wav.js","worker.js"];
const FOLDER = new URL('./', self.location.href);
const LARGE = new URL('./engine/', FOLDER).pathname;
const SLOW_MS = 4000;

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll(CORE.map((p) => new URL(p, FOLDER).href))).catch(() => {}));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('speak-test-shell-') && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

// The network first, so a newer page is never hidden by an old copy; the copy when there is no connection.
async function answer(event, key) {
  const cache = await caches.open(SHELL);
  const kept = await cache.match(key);
  let fresh;
  try {
    const net = fetch(event.request);
    net.catch(() => {});
    // with a copy in hand, a connection that does not answer in 4 s is treated as no connection
    fresh = kept ? await Promise.race([net, new Promise((_, no) => setTimeout(() => no(new Error('slow')), SLOW_MS))]) : await net;
  } catch (e) {
    if (kept) return kept;
    throw e;
  }
  if (fresh.status === 200 && fresh.type === 'basic') {
    const tag = fresh.headers.get('ETag');
    if (!kept || !tag || tag !== kept.headers.get('ETag')) event.waitUntil(cache.put(key, fresh.clone()).catch(() => {}));
  }
  return fresh;
}

self.addEventListener('fetch', (event) => {
  const r = event.request;
  if (r.method !== 'GET' || r.headers.has('range')) return;
  if (r.cache === 'only-if-cached' && r.mode !== 'same-origin') return;
  const url = new URL(r.url);
  if (url.origin !== FOLDER.origin || !url.pathname.startsWith(FOLDER.pathname)) return;   // not this folder: not touched
  if (url.pathname.startsWith(LARGE)) return;                                              // the page stores these itself
  event.respondWith(answer(event, url.origin + url.pathname));
});
