import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { nativeExportFrames, parseNativeExportFrame } from "./native-export-frames.util";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../../../shared/utils/tauri-native-jobs.util", () => ({
  ensureTauriFrontendSession: async () => {},
  getTauriFrontendSessionId: () => "session",
  createTauriNativeJobId: () => "job",
}));
const ipc = vi.mocked(invoke);
const key = { sessionId: "session", jobId: "job" };

function picture({ sequence = 0, pts = 0, duration = 1 / 30, width = 4, height = 2, value = 32, format = 1 }: {
  sequence?: number; pts?: number; duration?: number; width?: number; height?: number; value?: number; format?: number;
} = {}): ArrayBuffer {
  const size = format === 10 ? width * height * 4 : width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2);
  const buffer = new ArrayBuffer(64 + size);
  const view = new DataView(buffer);
  [1, sequence, width, height, width, height, format, 1, 1, 1, 0, 0].forEach((word, i) => view.setUint32(4 * i, word, true));
  view.setFloat64(48, pts, true);
  view.setFloat64(56, duration, true);
  new Uint8Array(buffer, 64).fill(value);
  return buffer;
}

describe("native export picture transport", () => {
  beforeEach(() => ipc.mockReset());

  it.each([[4, 2], [5, 3], [3, 1]])("owns packed I420 pixels, including %ix%i chroma edges", async (width, height) => {
    const buffer = picture({ width, height, pts: 1.25, duration: .017, value: 31 });
    const sample = parseNativeExportFrame(buffer, 0);
    new Uint8Array(buffer, 64).fill(62);
    try {
      expect(sample.timestamp).toBe(1.25);
      expect(sample.duration).toBe(.017);
      expect(sample.codedWidth).toBe(width);
      expect(sample.codedHeight).toBe(height);
      const owned = new Uint8Array(sample.allocationSize());
      await sample.copyTo(owned);
      expect([...owned]).toEqual(Array(owned.length).fill(31));
    } finally { sample.close(); }
  });

  it("retains extended CICP color metadata and exact 10-bit pixels", async () => {
    const buffer = new ArrayBuffer(64 + 24);
    const view = new DataView(buffer);
    [1, 0, 4, 2, 4, 2, 2, 9, 16, 9, 0, 0].forEach((word, i) => view.setUint32(4 * i, word, true));
    view.setFloat64(56, 1 / 30, true);
    const data = new Uint16Array(buffer, 64);
    for (let i = 0; i < data.length; i++) data[i] = 100 + i * 67;
    const expected = [...new Uint8Array(buffer, 64)];
    const sample = parseNativeExportFrame(buffer, 0);
    try {
      expect(sample.format).toBe("I420P10");
      expect(sample.colorSpace.toJSON()).toEqual({ primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: false });
      const copied = new Uint8Array(sample.allocationSize());
      await sample.copyTo(copied);
      expect([...copied]).toEqual(expected);
    } finally { sample.close(); }
  });

  it("validates version, sequence, format, duration, reserved words and exact pixel length", () => {
    expect(() => parseNativeExportFrame(new ArrayBuffer(63), 0)).toThrow("Truncated");
    expect(() => parseNativeExportFrame(picture({ sequence: 2 }), 1)).toThrow("metadata or sequence");
    expect(() => parseNativeExportFrame(picture({ duration: 0 }), 0)).toThrow("metadata or sequence");
    expect(() => parseNativeExportFrame(picture({ pts: NaN }), 0)).toThrow("metadata or sequence");
    expect(() => parseNativeExportFrame(picture({ format: 11 }), 0)).toThrow("metadata or sequence");
    const bad = picture();
    new DataView(bad).setUint32(44, 1, true);
    expect(() => parseNativeExportFrame(bad, 0)).toThrow("metadata or sequence");
    expect(() => parseNativeExportFrame(picture().slice(0, -1), 0)).toThrow("length mismatch");
    expect(() => parseNativeExportFrame(new ArrayBuffer(100), 0)).toThrow("metadata or sequence");
  });

  it("keeps picture identity and timestamp paired and closes once at EOF", async () => {
    const messages = [picture({ sequence: 0, pts: 0, value: 32 }), picture({ sequence: 1, pts: .033, value: 33 }), new ArrayBuffer(0)];
    ipc.mockImplementation(async cmd => cmd === "next_clipper_export_frame" ? messages.shift() : undefined);
    const seen = [];
    for await (const sample of nativeExportFrames("C:/media.mp4", 0, 1, 0, 1, new AbortController().signal)) {
      const bytes = new Uint8Array(sample.allocationSize());
      await sample.copyTo(bytes);
      seen.push([bytes[0], sample.timestamp]);
      sample.close();
    }
    expect(seen).toEqual([[32, 0], [33, .033]]);
    expect(ipc.mock.calls).toEqual([
      ["open_clipper_export_frames", { ...key, filePath: "C:/media.mp4", videoOrdinal: 0, videoTrackCount: 1, startSec: 0, endSec: 1 }],
      ["next_clipper_export_frame", key], ["next_clipper_export_frame", key], ["next_clipper_export_frame", key],
      ["close_clipper_export_frames", key],
    ]);
  });

  it("closes after a consumer stops early", async () => {
    ipc.mockImplementation(async cmd => cmd === "next_clipper_export_frame" ? picture() : undefined);
    for await (const sample of nativeExportFrames("C:/media.mp4", 0, 1, 0, 1, new AbortController().signal)) {
      sample.close();
      break;
    }
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(["open_clipper_export_frames", "next_clipper_export_frame", "close_clipper_export_frames"]);
  });

  it("rejects non-increasing PTS rather than relabeling a second picture", async () => {
    const messages = [picture(), picture({ sequence: 1, value: 62 })];
    ipc.mockImplementation(async cmd => cmd === "next_clipper_export_frame" ? messages.shift() : undefined);
    const stream = nativeExportFrames("C:/media.mp4", 0, 1, 0, 1, new AbortController().signal);
    const first = await stream.next();
    if (first.done) throw new Error("Expected first picture");
    first.value.close();
    await expect(stream.next()).rejects.toThrow("not in presentation order");
    expect(ipc.mock.calls.at(-1)).toEqual(["close_clipper_export_frames", key]);
  });

  it("cancels an in-flight read without issuing a second close", async () => {
    const controller = new AbortController();
    let failRead: (error: Error) => void = () => {};
    let reading: () => void = () => {};
    const started = new Promise<void>(resolve => { reading = resolve; });
    ipc.mockImplementation(async cmd => {
      if (cmd === "next_clipper_export_frame") {
        return new Promise((_, reject) => { failRead = reject; reading(); });
      }
      if (cmd === "close_clipper_export_frames") failRead(new Error("Native export frame stream ended"));
      return undefined;
    });
    const read = nativeExportFrames("C:/media.mp4", 0, 1, 0, 1, controller.signal).next();
    await started;
    controller.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(ipc.mock.calls.filter(([cmd]) => cmd === "close_clipper_export_frames")).toHaveLength(1);
  });
});
