import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { EncodedPacket, VideoSampleSink, type VideoSample } from "mediabunny";

// Adapted from Mediabunny #644 / unmerged PR #645 at
// 2c15df3fa7e7080ef4862737eeab0e7d44f70ef9.
// Real installed wrapper, simulated native outputs. A bad decoder must never
// turn a future picture into the expected earlier picture by rewriting its PTS.
// The patched dependency intentionally keeps this seam private in its published
// declarations. Model only the runtime methods exercised by these tests.
interface DecoderHarness {
  decode(packet: EncodedPacket): void;
  sampleHandler(sample: VideoSample): void;
  flush(): Promise<void>;
  close(): void;
}
interface SinkHarness {
  _decoderOptions: Record<string, never>;
  _track: object;
  _createDecoder(onSample: (sample: VideoSample) => void, onError: (error: unknown) => never): Promise<DecoderHarness>;
}

afterEach(() => vi.unstubAllGlobals());
async function prepare() {
  vi.stubGlobal("VideoDecoder", class extends EventTarget {
    state = "configured";
    configure() {}
    decode() {}
    async flush() {}
    close() {}
  });
  vi.stubGlobal("EncodedVideoChunk", class {});
  const sink = Object.create(VideoSampleSink.prototype) as SinkHarness;
  sink._decoderOptions = {};
  sink._track = {
    canDecode: async () => true,
    getCodec: async () => "avc",
    getRotation: async () => 0,
    getFlip: async () => false,
    getDecoderConfig: async () => ({ codec: "avc1.42001e" }),
    getTimeResolution: async () => 30,
  };
  const output: { picture: number; pts: number }[] = [];
  const pictures = new WeakMap<object, number>();
  const decoder = await sink._createDecoder(sample => {
    output.push({ picture: pictures.get(sample)!, pts: Math.round(sample.timestamp * 30) });
  }, error => { throw error; });
  const submit = (frame: number) => decoder.decode(new EncodedPacket(new Uint8Array(), "key", frame / 30, 1 / 30));
  const emit = (frame: number) => {
    const sample = {
      timestamp: frame / 30, duration: 1 / 30,
      setTimestamp(this: { timestamp: number }, value: number) { this.timestamp = value; },
      setDuration() {}, setRotation() {}, setFlip() {}, close() {},
    } as unknown as VideoSample;
    pictures.set(sample, frame);
    decoder.sampleHandler(sample);
  };
  return { decoder, submit, emit, output };
}
const ordered = (frames: number[]) => frames.map(picture => ({ picture, pts: picture }));
test("genuine B-frame packet reorder preserves each presented picture", async () => {
  const d = await prepare();
  try {
    for (const frame of [0, 3, 1, 2, 6, 4, 5]) d.submit(frame);
    for (const frame of [0, 1, 2, 3, 4, 5, 6]) d.emit(frame);
    await d.decoder.flush();
    assert.deepEqual(d.output, ordered([0, 1, 2, 3, 4, 5, 6]));
    d.submit(0); d.emit(0);
    assert.deepEqual(d.output.at(-1), { picture: 0, pts: 0 });
  } finally { d.decoder.close(); }
});
test("a missing native picture cannot shift all later pictures earlier", async () => {
  const d = await prepare();
  try {
    for (const frame of [0, 3, 1, 2, 6, 4, 5]) d.submit(frame);
    d.emit(0);
    assert.throws(() => d.emit(2), { name: "FrameTimelineError" });
    assert.deepEqual(d.output, ordered([0]));
  } finally { d.decoder.close(); }
});
test("a premature future native picture cannot be assigned the next earlier timestamp", async () => {
  const d = await prepare();
  try {
    for (const frame of [0, 3, 1, 2, 6, 4, 5, ...Array.from({ length: 31 }, (_, i) => i + 7)]) d.submit(frame);
    d.emit(0); d.emit(1);
    assert.throws(() => d.emit(32), { name: "FrameTimelineError" });
    assert.deepEqual(d.output, ordered([0, 1]));
  } finally { d.decoder.close(); }
});
test("missing-ctts nominal timestamps retain the upstream chronological-output repair", async () => {
  const d = await prepare();
  try {
    for (const frame of [0, 1, 2, 3]) d.submit(frame);
    for (const frame of [0, 3, 1, 2]) d.emit(frame);
    assert.deepEqual(d.output, [{ picture: 0, pts: 0 }, { picture: 3, pts: 1 }, { picture: 1, pts: 2 }, { picture: 2, pts: 3 }]);
    await d.decoder.flush();
    d.submit(30); d.emit(30);
    assert.deepEqual(d.output.at(-1), { picture: 30, pts: 30 });
  } finally { d.decoder.close(); }
});
test("a missing tail picture cannot be silently finalized", async () => {
  const d = await prepare();
  try {
    for (const frame of [0, 3, 1, 2]) d.submit(frame);
    for (const frame of [0, 1, 2]) d.emit(frame);
    await assert.rejects(d.decoder.flush(), { name: "FrameTimelineError" });
  } finally { d.decoder.close(); }
});
