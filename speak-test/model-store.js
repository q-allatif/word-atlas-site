// The engine's three large files (58 MB in all) on this phone: download, keep, check, read, remove.
// Shared by the page (download) and the worker (read + check). The files come from this site's own
// engine/ folder: there is no request to any other site.
//
// Each file is kept in the Cache API as parts of 4 MiB, never as one entry:
//  - a part is stored only after its SHA-256 matches the list in data/engine-manifest.json,
//    so a cut or damaged download never leaves a bad part behind;
//  - a cut download continues from the first missing part (HTTP Range), also after a reload;
//  - nothing needs a whole file in memory while it downloads.
// The engine counts as "stored" only when every part of every file is present. Before each use the
// worker puts the parts together and checks the byte length and the SHA-256 of each whole file.

export const ENGINE_CACHE = 'speak-test-engine-v2';
const HERE = new URL('./', import.meta.url);

export class StoreError extends Error {
  /** code: 'network' | 'http' | 'damaged' | 'storage' | 'missing' | 'corrupt' */
  constructor(code, message, extra = {}) { super(message); this.name = 'StoreError'; this.code = code; Object.assign(this, extra); }
}

let manifestPromise = null;
/** { engine, version, partBytes, totalBytes, files: [{ id, name, path, bytes, sha256, parts: [sha256 of each part] }] } */
export function loadManifest() {
  if (!manifestPromise) {
    manifestPromise = fetch(new URL('data/engine-manifest.json', HERE)).then((r) => {
      if (!r.ok) throw new StoreError('network', `manifest: HTTP ${r.status}`);
      return r.json();
    }).catch((e) => { manifestPromise = null; throw e instanceof StoreError ? e : new StoreError('network', String((e && e.message) || e)); });
  }
  return manifestPromise;
}

const partKey = (f, i) => new URL(`engine-parts/${f.sha256.slice(0, 16)}/${String(i).padStart(3, '0')}`, HERE).href;
const partSize = (man, f, i) => (i < f.parts.length - 1 ? man.partBytes : f.bytes - man.partBytes * (f.parts.length - 1));

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));

async function storedSet(f, cache) {
  const urls = new Set((await cache.keys()).map((r) => r.url));
  const have = new Set();
  for (let i = 0; i < f.parts.length; i++) if (urls.has(partKey(f, i))) have.add(i);
  return have;
}
const sizeOf = (man, f, have) => { let n = 0; for (const i of have) n += partSize(man, f, i); return n; };

/** Bytes of the engine that are on this phone now (equal to man.totalBytes when it is complete). */
export async function storedBytes(man) {
  if (!('caches' in self) || !(await caches.has(ENGINE_CACHE))) return 0;
  const cache = await caches.open(ENGINE_CACHE);
  let n = 0;
  for (const f of man.files) n += sizeOf(man, f, await storedSet(f, cache));
  return n;
}

export async function removeEngine() {
  if ('caches' in self) await caches.delete(ENGINE_CACHE);
}

/** Download the missing parts of one file. onBytes(storedOfThisFile, fetchedNow) on every chunk. */
async function downloadFile(man, f, cache, signal, onBytes) {
  const n = f.parts.length;
  const have = await storedSet(f, cache);
  let stored = sizeOf(man, f, have);
  onBytes(stored, 0);
  const firstMissing = (from) => { let i = from; while (i < n && have.has(i)) i++; return i; };
  const url = new URL(f.path, HERE);
  let next = firstMissing(0);
  let allowRange = true;
  while (next < n) {
    const start = next * man.partBytes;
    const ranged = allowRange && start > 0;
    let resp;
    try {
      resp = await fetch(url, { cache: 'no-store', signal, headers: ranged ? { Range: `bytes=${start}-` } : {} });
    } catch (e) {
      if (signal && signal.aborted) throw signal.reason || e;
      throw new StoreError('network', String((e && e.message) || e));
    }
    if (resp.status !== 200 && resp.status !== 206) {
      if (ranged && resp.status === 416) { allowRange = false; continue; }
      throw new StoreError('http', `The server answered ${resp.status} for ${f.name}.`, { status: resp.status });
    }
    // 206: the body starts at `start`. 200: the server sent the whole file from byte 0.
    let idx = resp.status === 206 ? next : 0;
    let buf = new Uint8Array(partSize(man, f, idx));
    let fill = 0;
    const reader = resp.body.getReader();
    let ended = false;
    try {
      read: for (;;) {
        let chunk;
        try { chunk = await reader.read(); } catch (e) {
          if (signal && signal.aborted) throw signal.reason || e;
          throw new StoreError('network', String((e && e.message) || e));
        }
        if (chunk.done) { ended = true; break; }
        const v = chunk.value;
        let o = 0;
        while (o < v.length) {
          if (idx >= n) throw new StoreError('damaged', `The server sent more bytes than ${f.name} has.`);
          const take = Math.min(buf.length - fill, v.length - o);
          if (!have.has(idx)) buf.set(v.subarray(o, o + take), fill);
          fill += take; o += take;
          if (fill === buf.length) {
            if (!have.has(idx)) {
              if ((await sha256(buf)) !== f.parts[idx]) throw new StoreError('damaged', `Part ${idx + 1} of ${n} of ${f.name} did not match its checksum.`, { part: idx });
              try {
                await cache.put(partKey(f, idx), new Response(buf, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) } }));
              } catch (e) { throw new StoreError('storage', String((e && e.name) || e)); }
              have.add(idx); stored += buf.length;
            }
            idx++; fill = 0;
            if (idx < n) buf = new Uint8Array(partSize(man, f, idx));
            // everything after this point is already stored: stop reading this response
            if (firstMissing(idx) >= n || (have.has(idx) && resp.status === 206)) { onBytes(stored, v.length); break read; }
          }
        }
        onBytes(stored + (have.has(idx) ? 0 : fill), v.length);
      }
    } finally {
      if (!ended) reader.cancel().catch(() => {});   // also on errors: never keep downloading in the background
    }
    const after = firstMissing(0);
    // the response ended before even one more part was complete
    if (after < n && after === next) throw new StoreError('network', 'The connection was cut.');
    next = after;
  }
  onBytes(f.bytes, 0);
}

/**
 * Download every part that is not stored yet, file after file. Safe to call again after any failure.
 * onProgress({ received, total, fetched, file }): received = bytes on the phone so far, fetched = bytes from the network in this call.
 */
export async function downloadEngine(man, { signal, onProgress = () => {} } = {}) {
  if (!('caches' in self)) throw new StoreError('storage', 'This browser has no Cache storage.');
  let cache;
  try { cache = await caches.open(ENGINE_CACHE); } catch (e) { throw new StoreError('storage', String((e && e.message) || e)); }
  const done = {};
  for (const f of man.files) done[f.id] = sizeOf(man, f, await storedSet(f, cache));
  let fetched = 0;
  const report = (file) => onProgress({ received: man.files.reduce((s, f) => s + done[f.id], 0), total: man.totalBytes, fetched, file });
  report(man.files[0].name);
  for (const f of man.files) {
    if (done[f.id] === f.bytes) continue;
    await downloadFile(man, f, cache, signal, (stored, got) => { done[f.id] = stored; fetched += got; report(f.name); });
  }
}

/**
 * Put the stored parts of one file together and check them: byte length of each part and of the whole,
 * then SHA-256 of the whole file. Returns a Uint8Array. Throws StoreError 'missing' or 'corrupt'.
 */
export async function readFile(man, id, onPart = () => {}) {
  const f = man.files.find((x) => x.id === id);
  if (!('caches' in self) || !(await caches.has(ENGINE_CACHE))) throw new StoreError('missing', 'The engine is not stored on this phone.');
  const cache = await caches.open(ENGINE_CACHE);
  const out = new Uint8Array(f.bytes);
  const n = f.parts.length;
  let off = 0;
  for (let i = 0; i < n; i++) {
    const r = await cache.match(partKey(f, i));
    if (!r) throw new StoreError('missing', `Part ${i + 1} of ${n} of ${f.name} is not stored.`);
    const b = new Uint8Array(await r.arrayBuffer());
    if (b.length !== partSize(man, f, i)) throw new StoreError('corrupt', `Part ${i + 1} of ${f.name} has ${b.length} bytes, expected ${partSize(man, f, i)}.`);
    out.set(b, off); off += b.length;
    onPart();
  }
  if (off !== f.bytes) throw new StoreError('corrupt', `${f.name} has ${off} bytes, expected ${f.bytes}.`);
  if ((await sha256(out)) !== f.sha256) throw new StoreError('corrupt', `${f.name} does not match its SHA-256.`);
  return out;
}
