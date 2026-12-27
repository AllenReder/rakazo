/**
 * Linearly resamples mono 16-bit signed little-endian PCM between sample rates.
 */
export function resamplePcm16(pcm: Uint8Array, fromRate: number, toRate: number): Uint8Array {
  if (fromRate === toRate || pcm.byteLength < 2) return pcm;
  const inputSamples = Math.floor(pcm.byteLength / 2);
  const outputSamples = Math.max(1, Math.round((inputSamples * toRate) / fromRate));
  const src = new DataView(pcm.buffer, pcm.byteOffset, inputSamples * 2);
  const out = new Uint8Array(outputSamples * 2);
  const dst = new DataView(out.buffer);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outputSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = src.getInt16(Math.min(idx, inputSamples - 1) * 2, true);
    const s1 = src.getInt16(Math.min(idx + 1, inputSamples - 1) * 2, true);
    const sample = Math.round(s0 + (s1 - s0) * frac);
    dst.setInt16(i * 2, Math.max(-32768, Math.min(32767, sample)), true);
  }
  return out;
}
