import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeIdentityVideo, readFrameTimeline, assertFrameTimeline } from "./frame-order-fixture.mjs";

const dir = mkdtempSync(join(tmpdir(), "clipper-frame-order-oracle-"));
try {
  const ids = Array.from({ length: 180 }, (_, i) => i);
  const pts = ids.map(id => id / 30);
  const clean = join(dir, "clean.mp4");
  makeIdentityVideo(clean, ids);
  const expected = readFrameTimeline(clean, 8);
  assertFrameTimeline(expected, ids, pts, "unmodified fixture");
  // Simulate a one-second-premature frame and its later displaced counterpart.
  // Encoding/muxing assigns completely valid monotonic timestamps to the wrong pictures.
  const corrupt = ids.slice();
  [corrupt[20], corrupt[50]] = [corrupt[50], corrupt[20]];
  const defective = join(dir, "premature.mp4");
  makeIdentityVideo(defective, corrupt);
  const actual = readFrameTimeline(defective, 8);
  assert.deepEqual(actual.timestamps, expected.timestamps, "Negative control must retain valid PTS");
  assert.throws(() => assertFrameTimeline(actual, ids, pts, "negative control"),
    /Wrong frame content: .*output frame 20 .*source frame 50, expected 20/);
  console.log("PASS independent oracle: 180 decoded frames; rejects a one-second premature frame despite identical PTS");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
