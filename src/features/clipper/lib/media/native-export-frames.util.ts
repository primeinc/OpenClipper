import { invoke } from "@tauri-apps/api/core";
import { VideoSample, type VideoSamplePixelFormat } from "mediabunny";
import { getTauriFrontendSessionId, ensureTauriFrontendSession, createTauriNativeJobId } from "../../../../shared/utils/tauri-native-jobs.util";

const HEADER_BYTES = 64;
const PIXEL_FORMATS: readonly VideoSamplePixelFormat[] = [
  "I420", "I420P10", "I420P12", "I422", "I422P10", "I422P12", "I444", "I444P10", "I444P12", "RGBA",
];
// FFmpeg n8.1.2 libavutil/pixfmt.h CICP values. Unknown metadata remains unspecified.
const PRIMARIES: Partial<Record<number, VideoColorPrimaries>> = { 1: "bt709", 5: "bt470bg", 6: "smpte170m" };
const TRANSFER: Partial<Record<number, VideoTransferCharacteristics>> = { 1: "bt709", 6: "smpte170m", 13: "iec61966-2-1" };
const MATRIX: Partial<Record<number, VideoMatrixCoefficients>> = { 0: "rgb", 1: "bt709", 5: "bt470bg", 6: "smpte170m" };

export function parseNativeExportFrame(buffer: ArrayBuffer, expectedSequence: number): VideoSample {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < HEADER_BYTES) throw new Error("Truncated native export frame");
  const header = new DataView(buffer);
  const word = (index: number) => header.getUint32(index * 4, true);
  const width = word(2), height = word(3), displayWidth = word(4), displayHeight = word(5);
  const formatCode = word(6);
  const format = PIXEL_FORMATS[formatCode - 1];
  const timestamp = header.getFloat64(48, true), duration = header.getFloat64(56, true);
  if (word(0) !== 1 || word(1) !== expectedSequence || !format || !width || !height || !displayWidth || !displayHeight
    || word(10) > 1 || word(11) !== 0 || !Number.isFinite(timestamp) || !Number.isFinite(duration) || duration <= 0) {
    throw new Error("Invalid native export picture metadata or sequence");
  }
  const bytes = formatCode === 10 ? width * height * 4 : (
    width * height + 2 * (formatCode <= 6 ? Math.ceil(width / 2) : width) * (formatCode <= 3 ? Math.ceil(height / 2) : height)
  ) * ([2, 3, 5, 6, 8, 9].includes(formatCode) ? 2 : 1);
  if (!Number.isSafeInteger(bytes) || bytes > 128 * 1024 * 1024 || buffer.byteLength !== HEADER_BYTES + bytes) throw new Error("Native export picture length mismatch");
  return new VideoSample(new Uint8Array(buffer, HEADER_BYTES), {
    format, codedWidth: width, codedHeight: height, displayWidth, displayHeight,
    timestamp, duration, colorSpace: {
      primaries: PRIMARIES[word(7)], transfer: TRANSFER[word(8)],
      matrix: MATRIX[word(9)], fullRange: word(10) === 1,
    },
  });
}

/** The native decoder owns compressed-picture reordering; every response owns its pixels. */
export async function* nativeExportFrames(
  filePath: string, videoOrdinal: number, videoTrackCount: number, startSec: number, endSec: number, signal: AbortSignal,
): AsyncGenerator<VideoSample> {
  await ensureTauriFrontendSession();
  signal.throwIfAborted();
  const sessionId = getTauriFrontendSessionId();
  const jobId = createTauriNativeJobId("export-frames");
  const key = { sessionId, jobId };
  let closing: Promise<void> | undefined;
  const close = () => closing ??= invoke<void>("close_clipper_export_frames", key);
  const cancel = () => { void close().catch(() => {}); };
  await invoke<void>("open_clipper_export_frames", { ...key, filePath, videoOrdinal, videoTrackCount, startSec, endSec });
  signal.addEventListener("abort", cancel, { once: true });
  let sequence = 0, last = -Infinity;
  try {
    signal.throwIfAborted();
    while (true) {
      const buffer = await invoke<ArrayBuffer>("next_clipper_export_frame", key);
      signal.throwIfAborted();
      if (buffer.byteLength === 0) break;
      const sample = parseNativeExportFrame(buffer, sequence++);
      if (sample.timestamp <= last) { sample.close(); throw new Error("Native export pictures are not in presentation order"); }
      last = sample.timestamp;
      yield sample; // the renderer owns the yielded sample and closes it
    }
    if (!sequence) throw new Error("Native export decoded no pictures");
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    await close();
  }
}
