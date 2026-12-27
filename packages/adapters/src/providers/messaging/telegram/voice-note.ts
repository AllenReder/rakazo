import { randomBytes } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { MAX_VOICE_AUDIO_BYTES } from "@rakazo/core";
import { resamplePcm16 } from "../../../voice/resample-pcm16.js";

function monoWave(bytes: Uint8Array) {
  if (bytes.byteLength > MAX_VOICE_AUDIO_BYTES) return;
  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") return;
  let rate = 0;
  let channels = 0;
  // Speech providers can include metadata and padding before the audio.
  for (let start = 12; start + 8 <= wav.length; ) {
    const tag = wav.toString("ascii", start, start + 4);
    const size = wav.readUInt32LE(start + 4);
    start += 8;
    if (start + size > wav.length) return;
    if (tag === "fmt ") {
      if (size < 16 || wav.readUInt16LE(start) !== 1 || wav.readUInt16LE(start + 14) !== 16) return;
      channels = wav.readUInt16LE(start + 2);
      rate = wav.readUInt32LE(start + 4);
      if ((channels !== 1 && channels !== 2) || rate < 8000 || rate > 96000) return;
    }
    if (tag === "data" && channels) {
      if (!size || size % (channels * 2)) return;
      const input = wav.subarray(start, start + size);
      if (channels === 1) return { rate, pcm: input };
      const pcm = Buffer.alloc(size / 2);
      for (let i = 0; i < size; i += 4)
        pcm.writeInt16LE((input.readInt16LE(i) + input.readInt16LE(i + 2)) >> 1, i / 2);
      return { rate, pcm };
    }
    start += size + (size % 2);
  }
}

// RFC 3533 `6. Compute the Ogg checksum while the page's checksum field is zero.
function page(serial: number, sequence: number, flags: number, end: number, packets: Uint8Array[]) {
  const lacing: number[] = [];
  for (const packet of packets) {
    let left = packet.length;
    while (left >= 255) {
      lacing.push(255);
      left -= 255;
    }
    lacing.push(left);
  }
  const header = Buffer.alloc(27 + lacing.length);
  header.write("OggS");
  header[5] = flags;
  header.writeBigUInt64LE(BigInt(end), 6);
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(sequence, 18);
  header[26] = lacing.length;
  header.set(lacing, 27);
  const data = Buffer.concat([header, ...packets]);
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ ((crc >>> 31) * 0x04c11db7);
  }
  data.writeUInt32LE(crc >>> 0, 22);
  return data;
}

const sampleRate = 24000;
const frameSize = 480;

/** Encode PCM speech as a Telegram voice note. RFC 7845 timestamps and pre-skip count 48 kHz samples. */
export async function wavVoiceNote(bytes: Uint8Array, signal?: AbortSignal) {
  const source = monoWave(bytes);
  if (!source) return;
  signal?.throwIfAborted();
  const opus = await import("libopus-wasm");
  const encoder = await opus.createEncoder({
    channels: 1,
    sampleRate,
    frameSize,
    bitrate: 32000,
    application: opus.Application.Voip,
    signal: opus.Signal.Voice,
  });
  try {
    const stream = randomBytes(4).readUInt32LE();
    const pcm = resamplePcm16(source.pcm, source.rate, sampleRate);
    const delay = encoder.getLookahead();
    const samples = pcm.byteLength / 2 + delay;
    const head = Buffer.alloc(19);
    head.write("OpusHead");
    head[8] = 1;
    head[9] = 1;
    head.writeUInt16LE(delay * 2, 10);
    head.writeUInt32LE(source.rate, 12);
    const tags = Buffer.alloc(22);
    tags.write("OpusTags");
    tags.writeUInt32LE(6, 8);
    tags.write("Rakazo", 12);
    const pages = [page(stream, 0, 2, 0, [head]), page(stream, 1, 0, 0, [tags])];
    let packets: Uint8Array[] = [];
    const frame = new Uint8Array(frameSize * 2);
    for (let start = 0; start < samples; start += frameSize) {
      frame.fill(0);
      frame.set(pcm.subarray(start * 2, (start + frameSize) * 2));
      packets.push(encoder.encode(frame));
      const last = start + frameSize >= samples;
      if (packets.length === 25 || last) {
        pages.push(
          page(
            stream,
            pages.length,
            last ? 4 : 0,
            Math.min(start + frameSize, samples) * 2,
            packets,
          ),
        );
        packets = [];
        // A long clip must not block incoming messages, cancellation or lease renewals.
        await setImmediate(undefined, { signal });
      }
    }
    return Buffer.concat(pages);
  } finally {
    encoder.free();
  }
}
