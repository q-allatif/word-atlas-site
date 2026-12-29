/*
 * Word Atlas offline cache.
 * - App shell (navigation, index.json): network-first, offline falls back to the cached BASE_URL page.
 *   The install stores that page and every script and style file of the build (named in sw-config.js), so one online
 *   visit is enough. A file the line dropped then is stored on a later visit.
 * - Data chunks with ?rev=: cache-first in a cache named by rev; older rev caches are dropped.
 *   Chunks without rev (legacy index): network-first.
 * - Media (img/thumb/audio, sfx): cache-first, capped at about 1,500 entries. Works for a cross-origin
 *   MEDIA_BASE when that origin sends CORS headers. Range requests are answered from the cache
 *   when the file is cached, otherwise passed straight to the network while the full file is
 *   fetched into the cache in the background.
 * - Offline packs: a level's files, stored by the page in caches of their own ("word-atlas-pack-A1", src/lib/packs.ts).
 *   This worker only reads them, and leaves the page's "no-store" requests for them alone.
 * Bases come from sw-config.js, written by the build (vite.config.ts).
 */
const VERSION = "atlas-v2";
const SHELL = `${VERSION}-shell`;
const MEDIA = `${VERSION}-media`;
const DATA = `${VERSION}-data`;
const MEDIA_MAX = 1500;
/** Counting the stored files is slow on an old phone: once in so many, from a random start because the browser stops an idle worker. */
const TRIM_EVERY = 25;
let mediaStored = Math.floor(Math.random() * TRIM_EVERY);

try {
  importScripts("sw-config.js");
} catch (_) {
  /* no config (dev or an old deploy): defaults below */
}
const SCOPE = self.registration ? self.registration.scope : self.location.href;
const CFG = self.ATLAS_SW || {};
const abs = (u, fallback) => new URL(u || fallback, SCOPE).href;
const BASE = abs(CFG.base, "./");
const DATA_BASE = abs(CFG.dataBase, "atlas/");
const MEDIA_BASE = abs(CFG.mediaBase, "atlas/");
const SFX_BASE = abs(CFG.sfxBase, "sfx/");

/** True when the URL is under this worker's own app path (BASE) on this origin. */
const inBase = (url) => url.startsWith(BASE);

/** The host site's API (sign-in, progress) must never be cached or answered by this worker. */
const isApi = (url) => {
  try {
    const p = new URL(url).pathname;
    return p.includes("/api/");
  } catch (_) {
    return true;
  }
};

/**
 * "shell" | "index" | "chunk" | "media" | "asset" | null (not ours: let the browser handle it).
 * Only requests under BASE, DATA_BASE, MEDIA_BASE or SFX_BASE are ever handled; /api/ never is.
 */
function classify(url, mode) {
  if (isApi(url)) return null;
  if (mode === "navigate") return inBase(url) ? "shell" : null;
  if (url.startsWith(DATA_BASE)) {
    const rest = url.slice(DATA_BASE.length).split("?")[0];
    if (rest === "index.json") return "index";
    if (/^entries\/\d+\.json$/.test(rest)) return "chunk";
  }
  if (url.startsWith(MEDIA_BASE) && /^(img|thumb|audio)\//.test(url.slice(MEDIA_BASE.length))) return "media";
  if (url.startsWith(SFX_BASE)) return "media";
  if (inBase(url) && new URL(url).origin === self.location.origin) return "asset";
  return null;
}

/** Caches to drop on activate: only older "atlas-" ones; the host site's own caches are never touched. */
function staleCaches(keys) {
  return keys.filter((k) => k.startsWith("atlas-") && !k.startsWith(VERSION));
}

/** The data cache for a chunk URL: scoped by its rev, or the unversioned cache. */
function dataCacheFor(url) {
  const rev = new URL(url).searchParams.get("rev");
  return rev ? `${DATA}-${rev}` : DATA;
}

/** Parse a single "bytes=a-b" / "bytes=a-" / "bytes=-n" range against a size; null if unsatisfiable. */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start, end;
  if (m[1] === "") {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start <= end && start < size ? { start, end } : null;
}

/** A 206 (or 416) answer to a Range request from a cached full response. */
async function rangeFrom(cached, header) {
  const blob = await cached.blob();
  const r = parseRange(header, blob.size);
  if (!r) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${blob.size}` } });
  const part = blob.slice(r.start, r.end + 1);
  return new Response(part, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": cached.headers.get("Content-Type") || blob.type || "application/octet-stream",
      "Content-Range": `bytes ${r.start}-${r.end}/${blob.size}`,
      "Content-Length": String(part.size),
      "Accept-Ranges": "bytes",
    },
  });
}

/** Only full, readable responses are cached (opaque ones cannot be sliced and cost large quota). */
const cacheable = (res) => res && res.status === 200 && (res.type === "basic" || res.type === "cors");

async function trim(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map((k) => cache.delete(k)));
}

/** The device is full: the oldest quarter of the media goes, so that the next file has room. */
async function shed() {
  const keys = await (await caches.open(MEDIA)).keys();
  await trim(MEDIA, Math.floor(keys.length * 0.75));
}

async function store(name, key, copy) {
  const cache = await caches.open(name);
  try {
    await cache.put(key, copy);
  } catch (err) {
    if (err && err.name === "QuotaExceededError") await shed();
    return;
  }
  if (name === MEDIA && ++mediaStored % TRIM_EVERY === 0) await trim(MEDIA, MEDIA_MAX);
  if (name.startsWith(`${DATA}-`)) {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith(`${DATA}-`) && k !== name).map((k) => caches.delete(k)));
  }
}

/** Fetch a whole media file in CORS mode so it can be cached; null when the origin refuses CORS. */
async function fetchFull(url) {
  try {
    return await fetch(url, { mode: "cors", credentials: "omit" });
  } catch (_) {
    return null;
  }
}

/**
 * Word data. With no answer at all it is dropped just before the page gives up on it (20 s, src/atlas/data.ts):
 * left open here, it would hold up the next try for the same file.
 */
function fetchData(req) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 19000);
  return fetch(req, { signal: ctl.signal }).finally(() => clearTimeout(timer));
}

async function networkFirst(event, name, fallback, get = fetch) {
  const req = event.request;
  try {
    const res = await get(req);
    if (cacheable(res)) {
      const copy = res.clone(); // clone before the page reads the body
      event.waitUntil(store(name, req.url, copy));
    }
    return res;
  } catch (err) {
    const hit = (await caches.match(req.url)) || (fallback && (await caches.match(fallback)));
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(event, name, get = fetch) {
  const req = event.request;
  const hit = await caches.match(req.url);
  if (hit) return hit;
  let res;
  try {
    res = await get(req);
  } catch (err) {
    // Offline after the word list has changed: the entries of an offline pack are still there under the earlier revision.
    const earlier = name !== SHELL && (await caches.match(req.url, { ignoreSearch: true }));
    if (earlier) return earlier;
    throw err;
  }
  if (cacheable(res)) {
    const copy = res.clone();
    event.waitUntil(store(name, req.url, copy));
  }
  return res;
}

/** An offline pack holds the pictures in one size: offline, the full one stands in for the small one. */
async function fullPicture(url) {
  const small = `${MEDIA_BASE}thumb/`;
  return url.startsWith(small) ? caches.match(`${MEDIA_BASE}img/${url.slice(small.length)}`) : undefined;
}

async function media(event) {
  const req = event.request;
  const hit = await caches.match(req.url);
  if (hit) return hit;
  const res = await fetchFull(req.url);
  if (cacheable(res)) {
    const copy = res.clone();
    event.waitUntil(store(MEDIA, req.url, copy));
    return res;
  }
  const full = !res && (await fullPicture(req.url));
  if (full) return full;
  return fetch(req); // no CORS on the media origin: plain pass-through, not cached
}

/** The built script and style files a page names: only this app's own. */
function shellAssets(html) {
  return [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)]
    .map((m) => new URL(m[1], BASE).href)
    .filter((u) => classify(u, "cors") === "asset");
}

/** Stores the files that are not stored yet; one the line drops is left out. */
async function addMissing(urls) {
  const cache = await caches.open(SHELL);
  await Promise.all(
    urls.map(async (u) => {
      if (!(await cache.match(u))) await cache.add(u).catch(() => null);
    }),
  );
}

/** Every script and style file of this worker's build: the pages of the app are in files of their own. */
const FILES = (CFG.files || []).map((f) => abs(f)).filter((u) => classify(u, "cors") === "asset");

/** The page arrived before this worker did, so its script and style never passed through it: store them with the page. */
async function precache() {
  const cache = await caches.open(SHELL);
  await cache.add(BASE);
  const html = await (await cache.match(BASE)).text();
  await addMissing([...new Set([...shellAssets(html), ...FILES, ...(CFG.words ? [CFG.words] : [])])]);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    precache()
      .catch(() => null)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(staleCaches(keys).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.cache === "no-store") return; // no-store: a file on its way into an offline pack
  const kind = classify(req.url, req.mode);
  if (!kind) return;
  const range = req.headers.get("range");

  if (kind === "media" && range) {
    event.respondWith(
      caches.match(req.url).then((hit) => {
        if (hit) return rangeFrom(hit, range);
        // Uncached: hand the Range request to the network untouched, and warm the cache with the full file.
        event.waitUntil(
          fetchFull(req.url).then((res) => (cacheable(res) ? store(MEDIA, req.url, res) : null)),
        );
        return fetch(req);
      }),
    );
    return;
  }
  if (range) return; // ranges on anything else go straight to the network

  if (kind === "shell") {
    const page = networkFirst(event, SHELL, BASE);
    event.waitUntil(page.then(() => addMissing(FILES), () => null));
    return event.respondWith(page);
  }
  if (kind === "index") return event.respondWith(networkFirst(event, SHELL, undefined, fetchData));
  if (kind === "chunk") {
    const name = dataCacheFor(req.url);
    return event.respondWith(name === DATA ? networkFirst(event, DATA, undefined, fetchData) : cacheFirst(event, name, fetchData));
  }
  if (kind === "media") return event.respondWith(media(event));
  return event.respondWith(cacheFirst(event, SHELL));
});

/* Exposed for the node tests (src/lib/offline.test.ts); harmless in the browser. */
self.__atlasSw = { classify, staleCaches, dataCacheFor, parseRange, BASE, DATA_BASE, MEDIA_BASE, SFX_BASE };
