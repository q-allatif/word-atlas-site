// Microphone capture as raw PCM through an AudioWorklet. MediaRecorder is not used: its file format differs
// per browser. The samples stay in this page; the worker resamples them to 16 kHz.

export const micSupported = () =>
  !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && (window.AudioContext || window.webkitAudioContext));

/**
 * Call directly inside the tap handler: the AudioContext is created and resumed before anything is awaited,
 * which iOS needs. Resolves to { rate, start(), stop() -> Float32Array, close() }.
 */
export function openMic() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  const resumed = ctx.resume().catch(() => {});
  return (async () => {
    let stream = null;
    const close = () => {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    };
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      await resumed;
      if (ctx.state !== 'running') await ctx.resume();
      if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') throw Object.assign(new Error('AudioWorklet is missing'), { name: 'NotSupportedError' });
      await ctx.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url));
    } catch (e) { close(); throw e; }
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'cap');
    const chunks = [];
    let on = false;
    node.port.onmessage = (e) => { if (on) chunks.push(e.data); };
    const mute = ctx.createGain(); mute.gain.value = 0;       // keeps the graph running without playing the voice back
    src.connect(node); node.connect(mute); mute.connect(ctx.destination);
    return {
      rate: ctx.sampleRate,
      start() { on = true; },
      stop() {
        on = false;
        node.disconnect(); src.disconnect(); close();
        const n = chunks.reduce((s, c) => s + c.length, 0);
        const raw = new Float32Array(n);
        let o = 0;
        for (const c of chunks) { raw.set(c, o); o += c.length; }
        return raw;
      },
      close,
    };
  })();
}
