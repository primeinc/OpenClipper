// Independent pixel-content and presentation-timestamp oracle for exported MP4 files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

function ffmpeg(args, options = {}) {
  const p = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], {
    windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...options,
  });
  assert.equal(p.status, 0, p.error?.message ?? p.stderr?.toString());
  return p.stdout;
}

export function makeIdentityVideo(path, ids, { bits = 8, width = 1280, height = 720, bFrames = 3 } = {}) {
  const w = 320, h = 180;
  assert.ok(ids.every(id => Number.isInteger(id) && id >= 0 && id < 2 ** bits));
  const raw = Buffer.alloc(w * h * ids.length);
  for (const [index, id] of ids.entries()) {
    const row = Buffer.from(Array.from({ length: w }, (_, x) =>
      id & (1 << Math.floor(x * bits / w)) ? 235 : 16));
    for (let y = 0; y < h; y++) row.copy(raw, (index * h + y) * w);
  }
  ffmpeg(["-f", "rawvideo", "-pix_fmt", "gray", "-s", `${w}x${h}`, "-r", "30",
    "-i", "pipe:0", "-an", "-vf", `scale=${width}:${height}:flags=neighbor`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", String(bFrames), "-b_strategy", "0",
    "-g", "60", "-sc_threshold", "0", path], { input: raw });
}

export function readFrameTimeline(path, bits = 6) {
  // Compact independent decode, with no resampling/duplication of the time axis.
  const w = 320, h = 32;
  const raw = ffmpeg(["-i", path, "-map", "0:v:0", "-vf", `scale=${w}:${h}`,
    "-f", "rawvideo", "-pix_fmt", "gray", "-fps_mode", "passthrough", "pipe:1"]);
  const frameSize = w * h;
  assert.equal(raw.length % frameSize, 0, "Incomplete decoded video frame");
  const ids = [];
  for (let offset = 0; offset < raw.length; offset += frameSize) {
    let id = 0;
    for (let band = 0; band < bits; band++) {
      const x = Math.floor((band + 0.5) * w / bits);
      if (raw[offset + Math.floor(h / 2) * w + x] > 128) id |= 1 << band;
    }
    ids.push(id);
  }
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_frames",
    "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", path],
  { encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
  const timestamps = JSON.parse(probe.stdout).frames.map(frame => Number(frame.best_effort_timestamp_time));
  assert.equal(timestamps.length, ids.length, "Pixel/PTS decoder frame count mismatch");
  return { ids, timestamps };
}

export function assertFrameTimeline(actual, expectedIds, expectedPts, label) {
  assert.equal(expectedIds.length, expectedPts.length, "Invalid expected timeline");
  assert.equal(actual.ids.length, expectedIds.length, `Wrong frame count: ${label}`);
  assert.equal(actual.timestamps.length, expectedPts.length, `Wrong timestamp count: ${label}`);
  for (const [i, id] of expectedIds.entries()) {
    const t = actual.timestamps[i];
    assert.ok(Number.isFinite(t) && (i === 0 || t > actual.timestamps[i - 1]),
      `Non-increasing timestamp: ${label} frame ${i}: ${t}`);
    assert.ok(Math.abs(t - expectedPts[i]) <= 0.001,
      `Incorrect frame pacing: ${label} frame ${id} at ${t}, expected ${expectedPts[i]}`);
    assert.equal(actual.ids[i], id,
      `Wrong frame content: ${label} at output frame ${i} (PTS ${t}): source frame ${actual.ids[i]}, expected ${id}`);
  }
}

/** Preserve offsets while intentionally removing the composition-time table
 * and edit list from a known one-track, B-frame regression fixture.
 * Models the missing-CTTS input in Mediabunny issue #49. */
export function removeCompositionTiming(source, destination) {
  const bytes = readFileSync(source);
  const counts = { ctts: 0, edts: 0 };
  const containers = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
  function scan(start, end) {
    for (let offset = start; offset < end;) {
      assert.ok(offset + 8 <= end, "Truncated MP4 fixture box");
      let size = bytes.readUInt32BE(offset), header = 8;
      const type = bytes.toString("ascii", offset + 4, offset + 8);
      if (size === 1) {
        assert.ok(offset + 16 <= end);
        size = Number(bytes.readBigUInt64BE(offset + 8));
        header = 16;
      }
      if (size === 0) size = end - offset;
      assert.ok(Number.isSafeInteger(size) && size >= header && offset + size <= end, "Invalid MP4 fixture box");
      if (type === "ctts" || type === "edts") {
        counts[type]++;
        bytes.write("free", offset + 4, 4, "ascii");
      } else if (containers.has(type)) {
        scan(offset + header, offset + size);
      }
      offset += size;
    }
  }
  scan(0, bytes.length);
  assert.deepEqual(counts, { ctts: 1, edts: 1 }, "Fixture must contain CTTS and edit list");
  writeFileSync(destination, bytes);
}

/** Independent oracle for the pinned portrait AVC fixture from Mediabunny
 * issue #488. Compare decoded pictures, not packet timestamps or counts alone. */
export function readReferenceVideo(path, width = 180, height = 320) {
  const size = width * height;
  const raw = ffmpeg(["-i", path, "-map", "0:v:0", "-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,format=gray`,
    "-an", "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"]);
  assert.equal(raw.length % size, 0);
  const frames = Array.from({ length: raw.length / size }, (_, i) => raw.subarray(i * size, (i + 1) * size));
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_frames",
    "-show_entries", "frame=best_effort_timestamp_time,duration_time,pkt_duration_time", "-of", "json", path],
    { encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
  const metadata = JSON.parse(probe.stdout).frames;
  assert.equal(metadata.length, frames.length);
  const pts = metadata.map(frame => Number(frame.best_effort_timestamp_time));
  assert.ok(pts.every(Number.isFinite));
  const last = metadata.at(-1);
  const duration = Number(last.duration_time ?? last.pkt_duration_time ?? (pts.at(-1) - pts.at(-2)));
  assert.ok(duration > 0, "Unable to determine last frame duration");
  return { frames, pts, start: pts[0], end: pts.at(-1) + duration };
}
function pictureDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}
export function assertReferenceVideo(actual, expected, label, minDistinguishable = 40) {
  assert.equal(actual.frames.length, expected.frames.length, `${label}: wrong decoded frame count`);
  assert.equal(actual.pts.length, expected.pts.length);
  let maxError = 0, distinguishable = 0, nearestMatches = 0;
  for (let i = 0; i < expected.frames.length; i++) {
    const error = pictureDistance(actual.frames[i], expected.frames[i]);
    maxError = Math.max(maxError, error);
    assert.ok(error <= 5, `${label}: frame ${i} picture mismatch (MAE ${error.toFixed(2)})`);
    assert.ok(Math.abs(actual.pts[i] - (expected.pts[i] - expected.start)) <= .001,
      `${label}: frame ${i} PTS mismatch ${actual.pts[i]} != ${expected.pts[i] - expected.start}`);
    if (i) assert.ok(actual.pts[i] > actual.pts[i - 1], `${label}: non-increasing PTS at ${i}`);
    let closestSource = Infinity, closestAlternative = Infinity, alternativeIndex = -1;
    for (let j = 0; j < expected.frames.length; j++) {
      if (i === j) continue;
      closestSource = Math.min(closestSource, pictureDistance(expected.frames[i], expected.frames[j]));
      const candidate = pictureDistance(actual.frames[i], expected.frames[j]);
      if (candidate < closestAlternative) { closestAlternative = candidate; alternativeIndex = j; }
    }
    if (error < closestAlternative) nearestMatches++;
    if (closestSource >= .75) {
      distinguishable++;
      assert.ok(error < closestAlternative,
        `${label}: frame ${i} matches a different source picture ${alternativeIndex} (${closestAlternative.toFixed(2)} vs ${error.toFixed(2)})`);
    }
  }
  assert.ok(distinguishable >= minDistinguishable, `${label}: insufficient independently distinguishable pictures (${distinguishable})`);
  return { frames: expected.frames.length, maxLumaMAE: Number(maxError.toFixed(2)), distinguishable, nearestMatches };
}

/** Check the pinned reference itself, then require the oracle to reject a
 * future picture substituted at a demonstrably distinguishable source slot. */
export function assertReferenceNegativeControl(reference, label, expectedDistinguishable) {
  const normalized = { ...reference, pts: reference.pts.map(t => t - reference.start) };
  const baseline = assertReferenceVideo(normalized, reference, label + ": source self-check", expectedDistinguishable);
  assert.equal(baseline.distinguishable, expectedDistinguishable, label + ": pinned source discriminability changed");
  let slot = -1, future = -1;
  for (let i = 0; i < reference.frames.length - 1 && slot < 0; i++) {
    const nearest = Math.min(...reference.frames.map((frame, j) => i === j ? Infinity : pictureDistance(reference.frames[i], frame)));
    if (nearest < .75) continue;
    for (let j = reference.frames.length - 1; j > i; j--) {
      if (pictureDistance(reference.frames[i], reference.frames[j]) >= .75) { slot = i; future = j; break; }
    }
  }
  assert.ok(slot >= 0 && future > slot, label + ": no discriminable future picture for negative control");
  const wrong = { ...normalized, frames: normalized.frames.slice() };
  wrong.frames[slot] = reference.frames[future];
  assert.throws(() => assertReferenceVideo(wrong, reference, label + ": wrong-picture negative control", expectedDistinguishable), /picture mismatch|matches a different source picture/);
  return { ...baseline, negativeControl: { slot, future } };
}
