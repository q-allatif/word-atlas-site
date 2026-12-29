// Minimal RIFF/WAV reader (PCM16 / float32) -> {sampleRate, samples: Float32Array (mono)}
export function parseWav(buf) {
  const dv = new DataView(buf.buffer ?? buf, buf.byteOffset ?? 0, buf.byteLength);
  if (dv.getUint32(0, false) !== 0x52494646) throw new Error('not RIFF');
  let off = 12, fmt = null, data = null;
  while (off + 8 <= dv.byteLength) {
    const id = dv.getUint32(off, false), size = dv.getUint32(off + 4, true);
    if (id === 0x666d7420) fmt = { tag: dv.getUint16(off + 8, true), ch: dv.getUint16(off + 10, true), sr: dv.getUint32(off + 12, true), bits: dv.getUint16(off + 22, true) };
    if (id === 0x64617461) { data = [off + 8, Math.min(size, dv.byteLength - off - 8)]; break; }
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('bad wav');
  const bytes = fmt.bits / 8, n = Math.floor(data[1] / (bytes * fmt.ch));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < fmt.ch; c++) {
      const p = data[0] + (i * fmt.ch + c) * bytes;
      s += fmt.bits === 16 ? dv.getInt16(p, true) / 32768 : fmt.bits === 32 && fmt.tag === 3 ? dv.getFloat32(p, true) : NaN;
    }
    out[i] = s / fmt.ch;
  }
  return { sampleRate: fmt.sr, samples: out };
}
