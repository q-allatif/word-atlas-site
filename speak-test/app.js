// Phone speed test: the page. Downloads the engine once, loads it in a worker, times the two bundled
// clips, checks the scores, and shows one result card. Every failure ends in a message plus the result so far.
import { loadManifest, storedBytes, downloadEngine, removeEngine } from './model-store.js';
import { to16k } from './pronunciada/index.mjs';
import { parseWav } from './wav.js';
import { openMic, micSupported } from './mic.js';

window.speakTestStarted = true;
const VERSION = '95985a8c';
const $ = (id) => document.getElementById(id);

// Test switch. It works only on a developer's own machine (localhost), never on the published page.
const LOCAL = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
const STUCK_MS = ((LOCAL && Number(new URLSearchParams(location.search).get('watchdog'))) || 90) * 1000;
const RUNS = 3;
const VOICE_SECONDS = 6;
const STEP_LABEL = { download: 'Download the engine', load: 'Load the engine', speed: 'Speed test', check: 'Check the scores' };

const mb = (b) => (b / 1e6).toFixed(1);
const sec = (ms) => (ms / 1000 < 10 ? (ms / 1000).toFixed(2) : (ms / 1000).toFixed(1));
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const at = (p) => new URL(p, import.meta.url);

// ---------- what survives a reload or a killed tab ----------
const KEY = 'speaktest.v2';
const readSaved = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };
let saved = readSaved() || { phase: 'idle', step: null, result: null, kills: [], notice: '' };
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* private tab: go on without it */ } };

if (saved.phase === 'running') {
  // The page went away while a test was running. "left" is set when the page was closed or reloaded by hand;
  // without it the browser ended the tab itself.
  const label = STEP_LABEL[saved.step] || 'the start';
  const why = saved.left ? 'closed' : saved.hidden ? 'background' : 'memory';
  saved.notice = why === 'closed' ? `The last test was closed at step “${label}” before it finished.`
    : why === 'background' ? `The last test stopped at step “${label}” while this page was in the background. Keep the page open and on screen during the test.`
    : `The last test stopped at step “${label}”: this phone probably ran out of memory.`;
  if (why !== 'closed') saved.kills.push({ step: saved.step, why, at: Date.now() });
  if (saved.result) saved.result.stopped = { step: saved.step, why };
  saved.phase = 'stopped'; saved.left = false; saved.hidden = false;
  save();
}

let device = null;
let running = false, voiceBusy = false, engineStored = false;
let op = null;            // AbortController of the work in hand
let stuck = null;         // set when the watchdog ended it
let worker = null;        // { w, ready, pending, seq }
let manifest = null, clips = null, reference = null;

// ---------- the phone ----------
async function deviceInfo() {
  const ua = navigator.userAgent;
  let os = '', model = '', browser = '', m;
  try {
    const h = await navigator.userAgentData.getHighEntropyValues(['model', 'platformVersion', 'fullVersionList']);
    model = h.model || '';
    if (h.platform) os = h.platform + (h.platformVersion ? ' ' + String(h.platformVersion).split('.')[0] : '');
    const brands = (h.fullVersionList || h.brands || []).filter((x) => !/not.?a.?brand/i.test(x.brand));
    const b = brands.find((x) => x.brand !== 'Chromium') || brands[0];
    if (b) browser = b.brand.replace('Google ', '') + ' ' + String(b.version).split('.')[0];
  } catch { /* not a Chromium browser: read the user agent text below */ }
  if (!os) {
    if ((m = ua.match(/Android ([\d.]+)/))) os = 'Android ' + m[1];
    else if ((m = ua.match(/(iPhone|iPad|iPod)[^)]*? OS (\d+)[_.](\d+)/))) { os = `iOS ${m[2]}.${m[3]}`; model = m[1]; }
    else if (/Mac OS X/.test(ua)) os = 'macOS';
    else if (/Windows/.test(ua)) os = 'Windows';
    else if (/Linux/.test(ua)) os = 'Linux';
  }
  if (!model && (m = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|[;)])/)) && m[1] !== 'K') model = m[1];
  if (!browser) {
    m = ua.match(/(SamsungBrowser|EdgA|EdgiOS|Edg|OPR|FxiOS|CriOS|Firefox|Chrome)\/(\d+)/) || (/Safari\//.test(ua) && ua.match(/(Version)\/(\d+(?:\.\d+)?)/));
    const names = { SamsungBrowser: 'Samsung Internet', EdgA: 'Edge', EdgiOS: 'Edge', Edg: 'Edge', OPR: 'Opera', FxiOS: 'Firefox', CriOS: 'Chrome', Version: 'Safari' };
    if (m) browser = (names[m[1]] || m[1]) + ' ' + m[2];
  }
  return {
    name: [model, os, browser].filter(Boolean).join(', ') || ua.slice(0, 80),
    cores: navigator.hardwareConcurrency || 0,
    memory: navigator.deviceMemory || 0,
    screen: `${screen.width}x${screen.height}@${+devicePixelRatio.toFixed(2)}`,
  };
}

async function storageInfo() {
  const s = navigator.storage;
  if (!s) return null;
  const est = s.estimate ? await s.estimate() : {};
  return { persisted: s.persisted ? await s.persisted() : null, usage: est.usage || 0, quota: est.quota || 0 };
}

// ---------- plain words for every failure ----------
class StuckError extends Error {
  constructor() { super(`nothing happened for ${STUCK_MS / 1000} seconds`); this.code = 'stuck'; }
}
function plain(e) {
  const m = String((e && e.message) || e);
  switch (e && (e.code || e.name)) {
    case 'stuck': return `Too slow or stuck: nothing happened for ${STUCK_MS / 1000} seconds.`;
    case 'network': return navigator.onLine === false
      ? 'No internet connection. Connect, then tap Retry to continue.'
      : 'The download was interrupted. Tap Retry to continue from where it stopped.';
    case 'http': return `The site answered with an error (${e.status}). Wait a minute, then tap Retry.`;
    case 'damaged': return 'A piece of the download arrived damaged and was thrown away. Tap Retry to fetch it again.';
    case 'storage': return 'The browser could not store the engine (storage full, a private tab, or a browser inside another app). Open this link in the phone\'s own browser, in a normal tab, then tap Retry.';
    case 'missing': return 'The engine is not stored on this phone any more. Tap the button to download it again.';
    case 'corrupt': return 'The stored engine was damaged, so it was removed. Tap the button to download it again.';
    case 'load-failed': return `This phone could not load the engine (${m}). It may not have enough free memory.`;
    case 'score-failed': return `The scoring failed: ${m}`;
    default: return `Something went wrong: ${m}`;
  }
}

// ---------- watchdog: no step may sit silent ----------
const watchdog = {
  last: 0, timer: 0,
  start() {
    this.kick(); stuck = null;
    this.timer = setInterval(() => {
      if (document.hidden) return this.kick();           // a hidden page is paused by the browser: do not count that
      if (op && Date.now() - this.last > STUCK_MS) { this.kick(); killWorker(); stuck = new StuckError(); op.abort(stuck); }
    }, 1000);
  },
  kick() { this.last = Date.now(); },
  stop() { clearInterval(this.timer); },
};
/** The promise, or the reason the work in hand was aborted, whichever comes first. */
const guard = (p) => new Promise((resolve, reject) => {
  const sig = op.signal;
  if (sig.aborted) return reject(stuck || sig.reason);
  const onAbort = () => reject(stuck || sig.reason);
  sig.addEventListener('abort', onAbort, { once: true });
  Promise.resolve(p).then(resolve, reject).finally(() => sig.removeEventListener('abort', onAbort));
});

let wake = null;
async function keepAwake(on) {
  try {
    if (on && navigator.wakeLock) wake = await navigator.wakeLock.request('screen');
    else if (!on && wake) { await wake.release(); wake = null; }
  } catch { /* not allowed: the note on the page asks to keep it on screen */ }
}

// ---------- step list ----------
let stepNow = null;       // { id, text, since }
function setStep(id, state, text) {
  const li = document.querySelector(`[data-step="${id}"]`);
  if (state) li.dataset.state = state;
  if (state === 'run') { stepNow = { id, text: text || '', since: Date.now() }; saved.step = id; save(); }
  else if (state && stepNow && stepNow.id === id) stepNow = null;
  if (text === undefined) return;
  if (stepNow && stepNow.id === id) { stepNow.text = text; paintStep(); } else li.querySelector('.detail').textContent = text;
}
/** The running step always shows how long it has been going: never a silent spinner. */
function paintStep() {
  if (!stepNow) return;
  const s = Math.round((Date.now() - stepNow.since) / 1000);
  const clock = s >= 2 ? `${s} s` : '';
  document.querySelector(`[data-step="${stepNow.id}"] .detail`).textContent = [stepNow.text, clock].filter(Boolean).join(' · ');
}
setInterval(paintStep, 1000);
function resetSteps() {
  stepNow = null;
  for (const li of document.querySelectorAll('#steps li')) { delete li.dataset.state; li.querySelector('.detail').textContent = ''; }
  document.querySelector('.bar').hidden = true;
}

// ---------- worker ----------
function killWorker() {
  if (!worker) return;
  const me = worker; worker = null;
  me.w.terminate();
  for (const p of me.pending.values()) p.reject(new Error('the scoring engine was stopped'));
}
function startWorker(onProgress) {
  killWorker();                                            // one engine in memory at a time
  const w = new Worker(at('./worker.js'), { type: 'module' });
  const me = { w, ready: null, pending: new Map(), seq: 0 };
  worker = me;
  return new Promise((resolve, reject) => {
    const failAll = (err) => { reject(err); for (const p of me.pending.values()) p.reject(err); me.pending.clear(); };
    w.onerror = (e) => { if (e.preventDefault) e.preventDefault(); failAll(Object.assign(new Error(e.message || 'the worker could not start'), { code: 'load-failed' })); };
    w.onmessage = (e) => {
      const m = e.data;
      watchdog.kick();
      if (m.type === 'progress') onProgress(m);
      else if (m.type === 'ready') { me.ready = m; resolve(m); }
      else if (m.type === 'result' && me.pending.has(m.id)) { me.pending.get(m.id).resolve(m); me.pending.delete(m.id); }
      else if (m.type === 'error') {
        const err = Object.assign(new Error(m.message), { code: m.code });
        if (me.pending.has(m.id)) { me.pending.get(m.id).reject(err); me.pending.delete(m.id); } else failAll(err);
      }
    };
    w.postMessage({ type: 'init' });
  });
}
/** wave: mono Float32Array at 16 kHz. target: the sounds the sentence should have (made ahead of time). */
function score(wave, target) {
  const me = worker;
  if (!me || !me.ready) return Promise.reject(new Error('the scoring engine is not running'));
  const id = ++me.seq, copy = wave.slice();
  return new Promise((resolve, reject) => {
    me.pending.set(id, { resolve, reject });
    me.w.postMessage({ type: 'score', id, wave: copy, target }, [copy.buffer]);
  });
}
const loadText = (m) => (m.stage === 'read' ? `Reading and checking the stored files: part ${m.done} of ${m.total}` : 'Preparing the engine…');

// ---------- data ----------
async function getManifest() {
  if (!manifest) manifest = await loadManifest();
  return manifest;
}
async function loadClips() {
  if (clips) return;
  const get = async (p) => { const r = await fetch(at(p)); if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`); return r; };
  const ref = await (await get('./data/reference.json')).json();
  const list = [];
  for (const c of ref.clips) {
    const wav = new Uint8Array(await (await get('./' + c.file)).arrayBuffer());
    list.push({ ...c, label: c.id === 'short' ? 'Short sentence' : 'Long sentence', wave: parseWav(wav).samples });
  }
  reference = ref; clips = list;
}

// ---------- the test ----------
async function stepDownload(r) {
  setStep('download', 'run', 'Looking at what is stored…');
  const man = await guard(getManifest());
  r.engine = `${man.engine} ${man.version}`;
  const have = await guard(storedBytes(man));
  if (have === man.totalBytes) {
    r.download = { state: 'stored', bytes: 0, ms: 0, tries: 0 };
    setStep('download', 'ok', `Already on this phone (${mb(man.totalBytes)} MB). No download needed.`);
    return;
  }
  const d = r.download || (r.download = { state: 'run', bytes: 0, ms: 0, tries: 0 });
  d.state = 'run'; d.tries++; d.total = man.totalBytes;
  const base = d.bytes, baseMs = d.ms, t0 = performance.now();
  const bar = document.querySelector('.bar'), fill = bar.querySelector('.fill');
  bar.hidden = false;
  let painted = 0, kept = 0;
  try {
    await downloadEngine(man, {
      signal: op.signal,
      onProgress: (p) => {
        watchdog.kick();
        const now = performance.now();
        d.bytes = base + p.fetched; d.ms = baseMs + (now - t0); d.at = p.received;
        if (now - painted < 200 && p.received < p.total) return;
        painted = now;
        fill.style.width = `${(100 * p.received / p.total).toFixed(1)}%`;
        const speed = p.fetched > 2e6 ? ` · ${mb(p.fetched / ((now - t0) / 1000))} MB per second` : '';
        setStep('download', null, `${mb(p.received)} of ${mb(p.total)} MB${speed}`);
        if (now - kept > 2000) { kept = now; save(); }
      },
    });
  } catch (e) {
    d.state = 'failed'; d.ms = baseMs + (performance.now() - t0);
    d.at = await storedBytes(man).catch(() => 0);
    fill.style.width = `${(100 * d.at / man.totalBytes).toFixed(1)}%`;
    throw e;
  }
  d.state = 'done'; d.ms = baseMs + (performance.now() - t0); d.at = man.totalBytes;
  setStep('download', 'ok', `${mb(d.bytes)} MB in ${sec(d.ms)} s${d.tries > 1 ? ` (${d.tries} tries)` : ''}`);
}

async function stepLoad(r) {
  setStep('load', 'run', 'Starting…');
  await guard(loadClips());
  r.clipSec = clips.map((c) => c.audioSec);
  const ready = await guard(startWorker((m) => setStep('load', null, loadText(m))));
  r.load = { ms: ready.timings.totalMs, readMs: ready.timings.readMs, createMs: ready.timings.createMs };
  r.memory = { engine: ready.memoryBytes };
  setStep('load', 'ok', `${sec(r.load.ms)} s`);
}

/** Each clip three times; the middle time counts. */
async function stepSpeed(r) {
  setStep('speed', 'run', '');
  r.speed = {};
  for (const c of clips) {
    const times = [], got = [];
    for (let i = 0; i < RUNS; i++) {
      setStep('speed', null, `${c.label} (${c.audioSec.toFixed(1)} s of speech): run ${i + 1} of ${RUNS}`);
      const res = await guard(score(c.wave, c.target));
      times.push(res.ms); got.push(res.res);
      r.speed[c.id] = { runs: times.map(Math.round), median: median(times), results: got.map(numbersOf) };
      if (res.memoryBytes) r.memory.engine = Math.max(r.memory.engine, res.memoryBytes);
      save();
    }
  }
  setStep('speed', 'ok', `short ${sec(r.speed.short.median)} s · long ${sec(r.speed.long.median)} s`);
}

/** The numbers of one result that are compared with the reference: sentence, parts, completeness, every word. */
const numbersOf = (res) => ({ prob: res.prob, completeness: res.completeness, ...Object.fromEntries(Object.entries(res.scores || {}).map(([k, v]) => ['scores.' + k, v])),
  ...Object.fromEntries(res.words.map((w, i) => [`word ${i + 1} (${w.text})`, w.prob])) });

function stepCheck(r) {
  setStep('check', 'run', '');
  const bad = [];
  let worst = 0, compared = 0;
  for (const c of clips) {
    for (const got of r.speed[c.id].results) {
      for (const [k, want] of Object.entries(c.expect)) {
        if (typeof want !== 'number') continue;
        const d = Math.abs(got[k] - want);
        compared++;
        if (d > worst || Number.isNaN(d)) worst = d;
        if (!(d <= reference.tolerance)) bad.push(`${c.id} sentence, ${k}: ${got[k]}, expected ${want}`);
      }
    }
  }
  r.scores = { ok: bad.length === 0 && compared > 0, compared, worst: Number.isNaN(worst) ? null : +worst.toFixed(6), bad: [...new Set(bad)].slice(0, 3) };
  if (r.scores.ok) setStep('check', 'ok', `Scores correct: ${clips.map((c) => r.speed[c.id].results[0].prob.toFixed(3)).join(' and ')}, as expected.`);
  else setStep('check', 'fail', `Scores differ. ${r.scores.bad[0] || 'Nothing could be compared.'}`);
}

async function runTest() {
  if (running || voiceBusy) return;
  running = true;
  if (saved.phase === 'done') saved.kills = [];
  const before = saved.result && saved.result.download;
  const r = { version: VERSION, engine: '', at: Date.now(), device, download: null, load: null, speed: null, memory: null, scores: null, voice: null, failed: null, stopped: null };
  // a download that was cut keeps its count of bytes, seconds and tries
  if (before && (before.state === 'failed' || before.state === 'run')) r.download = { ...before };
  saved = { ...saved, phase: 'running', step: null, left: false, hidden: document.hidden, result: r, notice: '' };
  save();
  resetSteps();
  $('notice').hidden = true; $('card').hidden = true;
  $('start').disabled = true; $('start').textContent = 'Testing…';
  $('remove').disabled = true; $('voiceBtn').disabled = true;
  op = new AbortController();
  watchdog.start();
  keepAwake(true);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  try {
    await stepDownload(r);
    await stepLoad(r);
    await stepSpeed(r);
    stepCheck(r);
    saved.phase = 'done';
  } catch (error) {
    const e = stuck || error;
    const id = saved.step || 'download';
    if (e && e.code === 'corrupt') await removeEngine().catch(() => {});
    if (id !== 'download') killWorker();
    r.failed = { step: id, code: (e && (e.code || e.name)) || 'error', message: plain(e) };
    setStep(id, 'fail', r.failed.message);
    saved.phase = 'failed';
  } finally {
    watchdog.stop(); op = null; stepNow = null; running = false;
    keepAwake(false);
    r.storage = await storageInfo().catch(() => null);
    save();
    showCard(r);
    await refreshStored();
    $('start').disabled = false; $('start').textContent = startLabel();
    $('remove').disabled = false; $('voiceBtn').disabled = false;
    $('card').scrollIntoView({ block: 'start' });
  }
}
const startLabel = () => (saved.phase === 'failed' ? (saved.result.failed.step === 'download' ? 'Retry' : 'Try again')
  : saved.phase === 'stopped' ? 'Start the test again' : saved.phase === 'done' ? 'Run the test again' : 'Start test');

// ---------- result card ----------
function restartsText() {
  const k = saved.kills || [];
  if (!k.length) return 'no';
  const last = k[k.length - 1];
  return `yes, ${k.length} time${k.length > 1 ? 's' : ''} (last at “${STEP_LABEL[last.step] || 'the start'}”${last.why === 'background' ? ', page in the background' : ''})`;
}
function parts(r) {
  const d = r.download, out = {};
  out.phone = `${r.device.name}`;
  out.hardware = `${r.device.cores || '?'} cores${r.device.memory ? `, ${r.device.memory} GB memory` : ''}, screen ${r.device.screen}`;
  out.engine = `${r.engine || 'not read'}, one thread`;
  out.download = !d ? 'not started' : d.state === 'stored' ? 'already stored, no download'
    : d.state === 'done' ? `${mb(d.bytes)} MB in ${sec(d.ms)} s${d.tries > 1 ? ` (${d.tries} tries)` : ''}`
    : `stopped at ${mb(d.at || 0)} of ${mb(d.total || 0)} MB after ${sec(d.ms)} s`;
  out.load = r.load ? `${sec(r.load.ms)} s` : 'not done';
  const s = r.speed;
  out.speed = s && s.short ? `short ${sec(s.short.median)} s, long ${s.long ? sec(s.long.median) + ' s' : 'not done'}` : 'not done';
  out.memory = r.memory && r.memory.engine ? `${Math.round(r.memory.engine / 1048576)} MB at most (the engine's own)` : r.speed ? 'not reported by this browser' : 'not measured';
  out.scores = !r.scores ? 'not checked' : r.scores.ok ? 'scores correct' : `scores differ (${r.scores.bad[0] || 'nothing compared'})`;
  out.restarts = restartsText();
  out.voice = r.voice ? `${sec(r.voice.ms)} s for ${r.voice.audioSec.toFixed(1)} s of speech` : '';
  out.end = r.failed ? `stopped at “${STEP_LABEL[r.failed.step] || r.failed.step}”: ${r.failed.message}`
    : r.stopped ? `stopped at “${STEP_LABEL[r.stopped.step] || 'the start'}” (${r.stopped.why === 'memory' ? 'the browser ended the tab: probably out of memory' : r.stopped.why === 'background' ? 'the page was in the background' : 'the page was closed'})`
    : '';
  return out;
}
function showCard(r) {
  const p = parts(r);
  const when = new Date(r.at);
  $('cardTitle').innerHTML = '';
  $('cardTitle').append('Result', Object.assign(document.createElement('small'), { textContent: when.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) }));
  const head = $('headline');
  head.className = 'headline' + (p.end ? ' bad' : '');
  head.textContent = p.end ? `The test did not finish: ${p.end}`
    : r.speed && r.speed.short ? `This phone scores a ${r.clipSec[0].toFixed(1)}-second sentence in ${sec(r.speed.short.median)} s.` : 'No result yet.';
  const rows = [
    ['Phone', p.phone], ['', p.hardware], ['Engine', p.engine], ['Download', p.download], ['Load', p.load], ['Speed', p.speed],
    ['Memory', p.memory], ['Scores', p.scores, r.scores ? (r.scores.ok ? 'good' : 'bad') : ''], ['Tab restart', p.restarts],
  ];
  if (p.voice) rows.push(['My voice', p.voice]);
  const dl = $('rows');
  dl.innerHTML = '';
  for (const [k, v, cls] of rows) {
    const row = document.createElement('div');
    row.append(Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: v, className: cls || '' }));
    dl.append(row);
  }
  $('line').hidden = true; $('copied').hidden = true;
  $('card').hidden = false;
}
/** One compact line with everything, for a message. */
function lineOf(r) {
  const p = parts(r), s = r.storage;
  const when = new Date(r.at), pad = (n) => String(n).padStart(2, '0');
  return [
    `speak-test ${r.version}`,
    `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`,
    p.phone, p.hardware, `engine: ${p.engine}`,
    `download: ${p.download}`, `load: ${p.load}`, `speed: ${p.speed}`, `memory: ${p.memory}`,
    p.scores + (r.scores && r.scores.worst !== null ? ` (largest difference ${r.scores.worst})` : ''),
    s ? `storage: ${mb(s.usage)} of ${mb(s.quota)} MB, kept safe: ${s.persisted ? 'yes' : 'no'}` : 'storage: unknown',
    `tab restart: ${p.restarts}`,
    p.voice ? `voice: ${p.voice}` : '',
    p.end ? `NOT FINISHED: ${p.end}` : 'finished',
  ].filter(Boolean).join(' | ');
}
async function copyResult() {
  const text = lineOf(saved.result), ta = $('line');
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch { /* older browsers: select the text instead */ }
  ta.value = text; ta.hidden = false;
  if (!ok) { ta.focus(); ta.select(); try { ok = document.execCommand('copy'); } catch { ok = false; } }
  $('copied').textContent = ok ? 'Copied. Paste it into a message.' : 'Press and hold the text above, then choose Copy.';
  $('copied').hidden = false;
}

// ---------- stored engine ----------
async function refreshStored() {
  try {
    const man = await getManifest();
    const have = await storedBytes(man);
    engineStored = have === man.totalBytes;
    let t = have === 0 ? 'Nothing is stored yet.' : engineStored ? `The engine: ${mb(have)} MB.` : `Part of the engine: ${mb(have)} of ${mb(man.totalBytes)} MB.`;
    const s = await storageInfo().catch(() => null);
    if (s && s.quota) t += ` This site uses ${mb(s.usage)} MB; the browser allows ${s.quota > 2e9 ? (s.quota / 1e9).toFixed(1) + ' GB' : mb(s.quota) + ' MB'}.`;
    $('stored').textContent = t;
    $('remove').hidden = have === 0;
  } catch (e) {
    $('stored').textContent = `The storage could not be read (${(e && e.message) || e}).`;
  }
}
async function removeStored() {
  if (running || voiceBusy) return;
  killWorker();
  await removeEngine().catch(() => {});
  await refreshStored();
  if (!engineStored) $('stored').textContent = 'Removed. Nothing is stored now.';   // the browser's own count lags behind
}

// ---------- try my voice ----------
const micMessage = (e) => (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')
  ? 'The microphone was not allowed, so nothing was recorded. The rest of this page still works. To try your voice, allow the microphone for this site, then tap the button again.'
  : e && (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') ? 'No microphone was found on this device.'
  : `The microphone could not be used (${(e && (e.name || e.message)) || e}). The rest of this page still works.`);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls || '', textContent: text || '' });

async function tryVoice() {
  if (running || voiceBusy) return;
  const out = $('voiceOut');
  if (!micSupported()) { out.textContent = 'This browser cannot record sound on this page.'; return; }
  if (!engineStored) { out.textContent = 'Run the speed test first: it puts the engine on this phone.'; return; }
  const opening = openMic();                               // starts inside this tap, before anything is awaited
  voiceBusy = true;
  $('start').disabled = true; $('remove').disabled = true; $('voiceBtn').disabled = true;
  let mic = null;
  try {
    out.textContent = 'Allow the microphone when the phone asks.';
    try { mic = await opening; } catch (e) { out.textContent = micMessage(e); return; }
    op = new AbortController();
    watchdog.start();
    await guard(loadClips());
    if (!worker || !worker.ready) {
      out.textContent = 'Loading the engine…';
      await guard(startWorker(() => {}));
    }
    const text = clips[0].text;
    const left = el('span', '', String(VOICE_SECONDS));
    const rec = el('p', 'rec', 'Recording. Read it aloud now: ');
    rec.append(left, ' s left');
    const stop = el('button', 'mid', 'Stop');
    stop.type = 'button';
    out.replaceChildren(el('p', 'say', text), rec, stop);
    mic.start();
    const t0 = Date.now();
    await new Promise((done) => {
      const tick = setInterval(() => {
        watchdog.kick();
        const rest = VOICE_SECONDS - (Date.now() - t0) / 1000;
        left.textContent = String(Math.max(0, Math.ceil(rest)));
        if (rest <= 0) { clearInterval(tick); done(); }
      }, 200);
      stop.onclick = () => { clearInterval(tick); done(); };
    });
    const rate = mic.rate;
    let raw = mic.stop();
    mic = null;
    if (raw.length > VOICE_SECONDS * rate) raw = raw.subarray(0, Math.floor(VOICE_SECONDS * rate));
    if (raw.length < 0.3 * rate) { out.textContent = 'No sound was recorded. Tap the button to try again.'; return; }
    out.replaceChildren(el('p', 'say', text), el('p', '', 'Scoring…'));
    const t1 = performance.now();
    // the engine's own way from a recording to 16 kHz samples
    const buffer = new AudioBuffer({ length: raw.length, numberOfChannels: 1, sampleRate: rate });
    buffer.copyToChannel(raw, 0);
    const got = await guard(to16k(buffer).then((wave) => score(wave, clips[0].target)));
    const ms = performance.now() - t1;
    const res = got.res;
    const box = [el('p', 'say', text)];
    if (!res.words.some((w) => !w.omitted)) box.push(el('p', '', 'No clear speech was heard. Try again, closer to the phone.'));
    else {
      const words = el('div', 'words');
      for (const w of res.words) {
        const s = el('span', w.omitted || w.prob < 0.5 ? 'b' : w.prob < 0.75 ? 'm' : 'g', w.text);
        s.append(el('small', '', w.omitted ? 'not said' : String(Math.round(w.prob * 100))));
        words.append(s);
      }
      box.push(el('p', '', `Sentence: ${Math.round(res.prob * 100)} of 100. Each word, of 100:`), words);
    }
    box.push(el('p', 'small', `Scoring took ${sec(ms)} s for ${got.audioSec.toFixed(1)} s of speech. Nothing was uploaded.`));
    out.replaceChildren(...box);
    if (saved.result) {
      saved.result.voice = { ms, scoreMs: got.ms, audioSec: got.audioSec, prob: res.prob, rate };
      if (saved.result.memory && got.memoryBytes) saved.result.memory.engine = Math.max(saved.result.memory.engine, got.memoryBytes);
      save();
      if (!$('card').hidden) showCard(saved.result);
    }
  } catch (e) {
    out.textContent = plain(stuck || e);
  } finally {
    if (mic) mic.close();
    watchdog.stop(); op = null;
    voiceBusy = false;
    $('start').disabled = false; $('remove').disabled = false; $('voiceBtn').disabled = false;
  }
}

// ---------- start ----------
addEventListener('pagehide', () => { if (running) { saved.left = true; save(); } });
document.addEventListener('visibilitychange', () => {
  watchdog.kick();
  if (!running) return;
  saved.hidden = document.hidden; save();
  if (!document.hidden) keepAwake(true);
});
$('start').onclick = runTest;
$('copy').onclick = copyResult;
$('remove').onclick = removeStored;
$('voiceBtn').onclick = tryVoice;
window.speakTest = { version: VERSION, get saved() { return saved; }, line: () => (saved.result ? lineOf(saved.result) : '') };

(async () => {
  $('version').textContent = `version ${VERSION}`;
  // offline copy of the page's small files; the test itself does not wait for it
  if (navigator.serviceWorker && window.isSecureContext) navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  device = await deviceInfo();
  if (saved.notice) { $('notice').textContent = saved.notice; $('notice').hidden = false; }
  if (saved.result) showCard(saved.result);
  await refreshStored();
  $('start').textContent = startLabel();
  $('start').disabled = false;
})().catch((e) => {
  $('notice').textContent = `The page could not start: ${(e && e.message) || e}. Reload the page.`;
  $('notice').hidden = false;
});
