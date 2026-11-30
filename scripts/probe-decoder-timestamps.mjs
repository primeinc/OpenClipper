// Reproduce the exact native-output omission and seek/flush alias cases from
// https://github.com/Vanilagy/mediabunny/pull/645 (2c15df3fa7e7080ef4862737eeab0e7d44f70ef9).
// Native VideoDecoder output is simulated; the installed decoder wrapper is real.
import assert from "node:assert/strict";
import { VideoSampleSink, EncodedPacket } from "mediabunny";
globalThis.VideoDecoder = class extends EventTarget {
  state = "configured";
  configure() {}
  decode() {}
  async flush() {}
  close() {}
};
globalThis.EncodedVideoChunk = class {};
async function prepare() {
  const sink = Object.create(VideoSampleSink.prototype);
  sink._decoderOptions = {};
  sink._track = {
    canDecode: async () => true,
    getCodec: async () => "avc",
    getRotation: async () => 0,
    getFlip: async () => false,
    getDecoderConfig: async () => ({ codec: "avc1.42001e" }),
    getTimeResolution: async () => 30,
  };
  const output = [];
  const decoder = await sink._createDecoder(s => output.push(Math.round(s.timestamp * 30)), e => { throw e; });
  return { decoder, output,
    submit(n) { decoder.decode(new EncodedPacket(new Uint8Array(), "key", n / 30, 1 / 30)); },
    emit(n) { decoder.sampleHandler({
      timestamp: n / 30, duration: 1 / 30,
      setTimestamp(value) { this.timestamp = value; },
      setDuration() {}, setRotation() {}, setFlip() {}, close() {},
    }); }
  };
}
const d = await prepare();
d.submit(0); d.emit(0);
for (const n of [3, 1, 2, 6, 4, 5]) d.submit(n);
for (const n of [2, 3, 4, 5, 6]) d.emit(n);
const omitted = d.output.slice();
await d.decoder.flush();
d.submit(30); d.emit(30);
const afterFlush = d.output.at(-1);
d.decoder.close();
const m = await prepare();
for (const n of [0, 1, 2, 3]) m.submit(n);
for (const n of [0, 2, 3]) m.emit(n);
const monotonic = m.output.slice();
await m.decoder.flush();
m.submit(30); m.emit(30);
const monotonicAfterFlush = m.output.at(-1);
m.decoder.close();
console.log("DECODER_PROBE " + JSON.stringify({ version: process.argv[2], omitted, afterFlush, monotonic, monotonicAfterFlush, correctOmitted: JSON.stringify(omitted) === JSON.stringify([0, 2, 3, 4, 5, 6]) }));
assert.deepEqual(omitted, [0, 1, 2, 3, 4, 5], "Upstream probe behavior changed; inspect before patching");
