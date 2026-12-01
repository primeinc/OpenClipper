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

export function makeIdentityVideo(path, ids, { bits = 8, width = 1280, height = 720 } = {}) {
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
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "3", "-b_strategy", "0",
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

