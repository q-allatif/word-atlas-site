/*
 * Word Atlas offline cache.
 * - App shell (navigation, index.json): network-first, offline falls back to the cached BASE_URL page.
 *   The install stores that page with its own script and style, so one online visit is enough.
 * - Data chunks with ?rev=: cache-first in a cache named by rev; older rev caches are dropped.
 *   Chunks without rev (legacy index): network-first.
 * - Media (img/thumb/audio, sfx): cache-first, capped at 1,500 entries. Works for a cross-origin
 *   MEDIA_BASE when that origin sends CORS headers. Range requests are answered from the cache
 *   when the file is cached, otherwise passed straight to the network while the full file is
 *   fetched into the cache in the background.
 * Bases come from sw-config.js, written by the build (vite.config.ts).
 */
const VERSION = "atlas-v2";
const SHELL = `${VERSION}-shell`;
const MEDIA = `${VERSION}-media`;
const DATA = `${VERSION}-data`;
const MEDIA_MAX = 1500;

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
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

async function store(name, key, copy) {
  const cache = await caches.open(name);
  await cache.put(key, copy);
  if (name === MEDIA) await trim(MEDIA, MEDIA_MAX);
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
  const res = await get(req);
  if (cacheable(res)) {
    const copy = res.clone();
    event.waitUntil(store(name, req.url, copy));
  }
  return res;
}

async function media(event) {
  const req = event.request;
  const hit = await caches.match(req.url, { cacheName: MEDIA });
  if (hit) return hit;
  const res = await fetchFull(req.url);
  if (cacheable(res)) {
    const copy = res.clone();
    event.waitUntil(store(MEDIA, req.url, copy));
    return res;
  }
  return fetch(req); // no CORS on the media origin: plain pass-through, not cached
}

/** The built script and style files a page names: only this app's own. */
function shellAssets(html) {
  return [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)]
    .map((m) => new URL(m[1], BASE).href)
    .filter((u) => classify(u, "cors") === "asset");
}

/** The page arrived before this worker did, so its script and style never passed through it: store them with the page. */
async function precache() {
  const cache = await caches.open(SHELL);
  await cache.add(BASE);
  const html = await (await cache.match(BASE)).text();
  await Promise.all(
    shellAssets(html).map(async (u) => {
      if (!(await cache.match(u))) await cache.add(u).catch(() => null);
    }),
  );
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
  if (req.method !== "GET") return;
  const kind = classify(req.url, req.mode);
  if (!kind) return;
  const range = req.headers.get("range");

  if (kind === "media" && range) {
    event.respondWith(
      caches.match(req.url, { cacheName: MEDIA }).then((hit) => {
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

  if (kind === "shell") return event.respondWith(networkFirst(event, SHELL, BASE));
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
