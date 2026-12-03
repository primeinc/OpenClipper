import type { RebasingMediaTimestamp, RebasingVideoSample } from "../types/render.types";

/**
 * Rebases a source video sample into clip-local timestamps for windowed export.
 * Returns null when the sample lies entirely outside [windowStart, windowEnd).
 */
export function rebaseVideoSampleForWindow(
  timestampSec: number,
  durationSec: number,
  windowStartSec: number,
  windowEndSec: number,
): RebasingVideoSample | null {
  const sampleEnd = timestampSec + durationSec;

  if (sampleEnd <= windowStartSec || timestampSec >= windowEndSec) {
    return null;
  }

  if (timestampSec < windowStartSec) {
    const trimmedEnd = Math.min(sampleEnd, windowEndSec);
    const duration = trimmedEnd - windowStartSec;
    if (duration <= 0) return null;
    return { timestamp: 0, duration };
  }

  const timestamp = timestampSec - windowStartSec;
  const duration =
    sampleEnd > windowEndSec ? windowEndSec - timestampSec : durationSec;

  if (duration <= 0) return null;
  return { timestamp, duration };
}

/**
 * Rebases a media timestamp into clip-local time, shifting forward when the
 * first sample straddles windowStart (e.g. audio at 59.99s with window at 60s).
 */
export function rebaseMediaTimestampForWindow(
  timestampSec: number,
  windowStartSec: number,
  timeOffsetSec: number,
): RebasingMediaTimestamp {
  const rebased = timestampSec - windowStartSec + timeOffsetSec;
  if (rebased < 0) {
    return {
      timestamp: 0,
      timeOffset: timeOffsetSec + (windowStartSec - timestampSec),
    };
  }
  return { timestamp: rebased, timeOffset: timeOffsetSec };
}

/**
 * A visible sample may have a zero reported duration (e.g. a VP9 hidden
 * packet shares its timestamp). Recover its presentation interval from the
 * next visible sample, or the selected end for the final sample. Positive
 * durations take the original streaming path without buffering.
 *
 * The consumer owns yielded samples. This iterator closes only a pending
 * sample if the consumer stops or the underlying decoder fails.
 */
export async function* videoSamplesWithPresentationDuration<T extends {
  timestamp: number;
  duration: number;
  close(): void;
}>(
  samples: AsyncIterable<T>,
  endSec: number,
): AsyncGenerator<{ sample: T; duration: number }> {
  let pending: T | undefined;
  const repairedDuration = (sample: T, nextTimestamp: number): number => {
    const duration = nextTimestamp - sample.timestamp;
    if (!(Number.isFinite(duration) && duration > 0)) {
      sample.close();
      throw Object.assign(new Error("Video decoder returned a visible picture with no positive presentation interval."), { name: "FrameTimelineError" });
    }
    return duration;
  };

  try {
    for await (const sample of samples) {
      if (pending) {
        const previous = pending;
        pending = sample;
        yield { sample: previous, duration: repairedDuration(previous, sample.timestamp) };
        pending = undefined;
      }
      if (Number.isFinite(sample.duration) && sample.duration > 0) {
        yield { sample, duration: sample.duration };
      } else {
        pending = sample;
      }
    }
    if (pending) {
      const final = pending;
      pending = undefined;
      yield { sample: final, duration: repairedDuration(final, endSec) };
    }
  } finally {
    pending?.close();
  }
}
