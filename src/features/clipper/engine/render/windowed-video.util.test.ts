import { describe, expect, it, vi } from "vitest";
import { videoSamplesWithPresentationDuration, rebaseVideoSampleForWindow } from "./windowed-video.util";

const frame = (timestamp: number, duration: number) => ({ timestamp, duration, close: vi.fn() });
type Sample = ReturnType<typeof frame>;
async function* stream(...samples: Sample[]) { yield* samples; }

describe("visible video presentation intervals", () => {
  it("retains a zero-duration VP9 picture using the next visible PTS", async () => {
    const samples = [frame(.167, .033), frame(.2, 0), frame(.233, .034)];
    const actual = [];
    for await (const { sample, duration } of videoSamplesWithPresentationDuration(stream(...samples), .267)) {
      actual.push([sample.timestamp, duration]);
      sample.close();
    }
    expect(actual.map(([pts]) => pts)).toEqual([.167, .2, .233]);
    expect(actual[1]![1]).toBeCloseTo(.033, 9);
    expect(rebaseVideoSampleForWindow(actual[1]![0]!, actual[1]![1]!, .2, .233)).toEqual({ timestamp: 0, duration: .233 - .2 });
    expect(samples.every(s => s.close.mock.calls.length === 1)).toBe(true);
  });

  it("uses the selected end for the final zero-duration picture", async () => {
    const sample = frame(.2, 0);
    for await (const value of videoSamplesWithPresentationDuration(stream(sample), .225)) {
      expect(value.duration).toBeCloseTo(.025, 9);
      value.sample.close();
    }
    expect(sample.close).toHaveBeenCalledTimes(1);
  });

  it("closes a pending next sample when the consumer stops", async () => {
    const first = frame(0, 0);
    const next = frame(.033, .033);
    for await (const { sample } of videoSamplesWithPresentationDuration(stream(first, next), .066)) {
      sample.close();
      break;
    }
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(next.close).toHaveBeenCalledTimes(1);
  });

  it("rejects an impossible interval rather than publishing an omitted picture", async () => {
    const first = frame(.2, 0);
    const next = frame(.2, .03);
    const consume = async () => {
      for await (const { sample } of videoSamplesWithPresentationDuration(stream(first, next), .23)) sample.close();
    };
    await expect(consume()).rejects.toMatchObject({ name: "FrameTimelineError" });
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(next.close).toHaveBeenCalledTimes(1);
  });
});
