import { pcmToWav } from "@rakazo/core";
import { createDecoder } from "libopus-wasm";
import { expect, it } from "vitest";
import { wavVoiceNote } from "./voice-note.js";

it("preserves speech duration across resampling, Opus lookahead and the padded final packet", async () => {
  const samples = 12571;
  const pcm = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(i % 80 < 40 ? 4000 : -4000, i * 4);
  const wav = Buffer.from(pcmToWav(pcm, { sampleRate: 22050, channels: 2 }));
  const padding = Buffer.from([74, 85, 78, 75, 1, 0, 0, 0, 0, 0]);
  const input = Buffer.concat([wav.subarray(0, 36), padding, wav.subarray(36)]);
  input.writeUInt32LE(input.length - 8, 4);
  const stream = (await wavVoiceNote(input))!;
  const decoder = await createDecoder({ channels: 1, sampleRate: 48000 });
  try {
    let delay = 0;
    let end = 0;
    let samplesDecoded = 0;
    let hasSignal = false;
    for (let offset = 0; offset < stream.length; ) {
      const size = stream[offset + 26]!;
      const seq = stream.readUInt32LE(offset + 18);
      const segments = stream.subarray(offset + 27, offset + 27 + size);
      const flags = stream[offset + 5]!;
      if (flags & 4) end = Number(stream.readBigUInt64LE(offset + 6));
      offset += 27 + size;
      let start = offset;
      for (const length of segments) {
        offset += length;
        if (length === 255) continue;
        const packet = stream.subarray(start, offset);
        if (seq === 0) delay = packet.readUInt16LE(10);
        if (seq >= 2) {
          const decoded = decoder.decode(packet);
          samplesDecoded += decoded.length;
          hasSignal ||= decoded.some((s) => Math.abs(s) > 300);
        }
        start = offset;
      }
    }
    expect(end - delay).toBe(2 * Math.round((samples * 24000) / 22050));
    expect(samplesDecoded - end).toBeGreaterThanOrEqual(0);
    expect(samplesDecoded - end).toBeLessThan(960);
    expect(hasSignal).toBe(true);
  } finally {
    decoder.free();
  }
});

it("leaves an incomplete or implausibly sampled WAV for file delivery", async () => {
  const wav = pcmToWav(new Uint8Array(1000), { sampleRate: 24000, channels: 1 });
  expect(await wavVoiceNote(wav.subarray(0, 80))).toBeUndefined();
  new DataView(wav.buffer).setUint32(24, 1, true);
  expect(await wavVoiceNote(wav)).toBeUndefined();
});
