import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { precedingIndex } from "./layout/arbiter.util";
import { buildSalientKeyframes } from "./salience/salient-region.util";
import type { SubjectDetectionSample } from "../../shared/smart-crop.util";

const sample = (time: number, x: number): SubjectDetectionSample => ({
  time,
  detections: [],
  autoflipFaces: [{ box: { x, y: 0.2, width: 0.1, height: 0.2 }, keypoints: [] }],
});

describe("AutoFlip scene boundary", () => {
  it("does not select the preceding shot because of sub-nanosecond accumulated clock error", () => {
    let time = 0;
    const samples = Array.from({ length: 30 }, () => {
      const result = { time };
      time += 0.2;
      return result;
    });
    assert.equal(precedingIndex(samples, 5), 25);
    assert.equal(precedingIndex(samples, 5 - 1e-6), 24);
  });

  it("emits a keyframe at an off-grid scene cut and never borrows the other shot's evidence", () => {
    const result = buildSalientKeyframes({
      clipStart: 0,
      clipEnd: 6,
      sceneCuts: [5.13],
      detections: [sample(4.98, 0.1), sample(5.14, 0.7)],
    });
    const before = result.find((frame) => Math.abs(frame.time - 5) < 1e-9);
    const boundary = result.find((frame) => Math.abs(frame.time - 5.13) < 1e-9);
    assert.ok(before?.regions.length);
    assert.ok(before.regions.every((region) => region.box.x < 0.3));
    assert.ok(boundary?.isShotChange);
    assert.ok(boundary.regions.length);
    assert.ok(boundary.regions.every((region) => region.box.x > 0.6));
    assert.equal(result.filter((frame) => frame.isShotChange).length, 1);
  });

  it("keeps missing evidence empty rather than borrowing a face from the previous shot", () => {
    const result = buildSalientKeyframes({
      clipStart: 0,
      clipEnd: 6,
      sceneCuts: [5.13],
      detections: [sample(5.12, 0.1), sample(5.4, 0.7)],
    });
    const boundary = result.find((frame) => Math.abs(frame.time - 5.13) < 1e-9);
    assert.ok(boundary?.isShotChange);
    assert.equal(boundary.regions.length, 0);
  });
});
