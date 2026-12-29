// Scoring worker: the pinned Pronunciada engine (npm package, WebAssembly, one thread). scorer.score() is
// synchronous, so it must never run on the page itself.
import { createScorer } from './pronunciada/index.mjs';
import { loadManifest, readFile } from './model-store.js';

// The engine's own memory. WebAssembly memory only grows, so its size at any moment is its peak so far.
// The package does not hand out its module, so the memory is picked up when the module is created.
let wasmMemory = null;
for (const name of ['instantiate', 'instantiateStreaming']) {
  const real = WebAssembly[name];
  if (typeof real !== 'function') continue;
  WebAssembly[name] = async function (...args) {
    const out = await real.apply(WebAssembly, args);
    try {
      for (const v of Object.values((out.instance || out).exports)) if (v instanceof WebAssembly.Memory) wasmMemory = v;
    } catch { /* the figure is then simply not shown */ }
    return out;
  };
}
const memoryBytes = () => (wasmMemory ? wasmMemory.buffer.byteLength : 0);

let scorer = null;
const post = (m) => self.postMessage(m);
const fail = (id, e, code) => post({ type: 'error', id, code: (e && e.code) || code, message: String((e && e.message) || e) });

async function init() {
  const t0 = performance.now();
  const man = await loadManifest();
  const total = man.files.reduce((s, f) => s + f.parts.length, 0);
  let done = 0;
  const part = () => post({ type: 'progress', stage: 'read', done: ++done, total });
  // each file is put together from its stored parts and checked (length and SHA-256) before use
  const wasm = await readFile(man, 'wasm', part);
  const model = await readFile(man, 'model', part);
  const bundle = await readFile(man, 'lang', part);
  const t1 = performance.now();
  post({ type: 'progress', stage: 'create' });
  // the checked bytes are what the engine runs: it gets no address to download anything from
  const wasmUrl = URL.createObjectURL(new Blob([wasm], { type: 'application/wasm' }));
  try {
    scorer = await createScorer({ lang: 'en', model, bundle, locateFile: () => wasmUrl });
  } finally {
    URL.revokeObjectURL(wasmUrl);
  }
  const t2 = performance.now();
  post({ type: 'ready', timings: { readMs: t1 - t0, createMs: t2 - t1, totalMs: t2 - t0 }, memoryBytes: memoryBytes(), language: scorer.language });
}

function score({ id, wave, target }) {
  const t0 = performance.now();
  const r = scorer.score(wave, target);
  post({
    type: 'result', id, ms: performance.now() - t0, audioSec: wave.length / 16000, memoryBytes: memoryBytes(),
    res: {
      prob: r.prob, scores: r.scores, completeness: r.completeness, warnings: r.warnings || [],
      words: r.words.map((w) => ({ text: w.text, prob: w.prob, omitted: !!w.omitted })),
    },
  });
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') await init();
    else if (m.type === 'score') score(m);
  } catch (err) {
    fail(m.id, err, m.type === 'init' ? 'load-failed' : 'score-failed');
  }
};
self.addEventListener('unhandledrejection', (e) => fail(undefined, e.reason, 'worker-failed'));
