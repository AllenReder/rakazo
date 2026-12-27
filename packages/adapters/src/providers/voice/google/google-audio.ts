const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;

/** Decodes G.711 μ-law bytes into mono 16-bit signed little-endian PCM. */
export function ulawToPcm16(ulaw: Uint8Array): Uint8Array {
  const out = new Uint8Array(ulaw.byteLength * 2);
  const dst = new DataView(out.buffer);
  for (let i = 0; i < ulaw.byteLength; i++) {
    const u = ~ulaw[i]! & 0xff;
    const sign = u & 0x80;
    const exponent = (u >> 4) & 0x07;
    const mantissa = u & 0x0f;
    const sample = (((mantissa << 3) + ULAW_BIAS) << exponent) - ULAW_BIAS;
    dst.setInt16(i * 2, sign ? -sample : sample, true);
  }
  return out;
}

/** Encodes mono 16-bit signed little-endian PCM into G.711 μ-law bytes. */
export function pcm16ToUlaw(pcm: Uint8Array): Uint8Array {
  const samples = Math.floor(pcm.byteLength / 2);
  const src = new DataView(pcm.buffer, pcm.byteOffset, samples * 2);
  const out = new Uint8Array(samples);
  for (let i = 0; i < samples; i++) {
    let sample = src.getInt16(i * 2, true);
    let sign = 0;
    if (sample < 0) {
      sign = 0x80;
      sample = -sample;
    }
    if (sample > ULAW_CLIP) sample = ULAW_CLIP;
    sample += ULAW_BIAS;
    let exponent = 7;
    for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) {
      exponent--;
    }
    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    out[i] = ~(sign | (exponent << 4) | mantissa) & 0xff;
  }
  return out;
}
