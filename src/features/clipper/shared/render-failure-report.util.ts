import { recordLocalDiagnostic } from "../../../shared/utils/local-diagnostics.util";
import type { ClipperCodecAcceleration, ClipperQualityPreset, ClipperResolutionCap } from "../settings/settings.util";
import { isDiskFullError } from "./disk-full-error.util";

export interface RenderDiagnostics {
  stage?: "preflight" | "configure" | "encode" | "finalize";
  sourceKind?: "native-path" | "blob";
  videoDecoder?: "native-ffmpeg" | "webcodecs";
  sample?: { width: number; height: number; path?: "direct" | "canvas" };
  audio?: { sourceSampleRate: number; sourceChannels: number; outputSampleRate: number; outputChannels: number; mode: "copy" | "transcode" };
  source?: { codec: string | null; width: number; height: number };
  encoder?: VideoEncoderConfig;
  codecPreferences?: { decode: ClipperCodecAcceleration; requestedEncode: ClipperCodecAcceleration; selectedEncode: ClipperCodecAcceleration };
}

export interface RenderFailureDetails extends RenderDiagnostics {
  clipIndex?: number | null;
  formatId?: string;
  quality?: ClipperQualityPreset;
  resolutionCap?: ClipperResolutionCap;
  requestedWidth?: number;
  requestedHeight?: number;
}

export type RenderFailureReporter = (
  error: unknown,
  details?: RenderFailureDetails,
  signal?: AbortSignal,
) => void;

/** One reporter per user attempt: formats report first, the UI catches the same error later. */
export function createRenderFailureReporter(
  operation: "batch" | "rerender",
  defaults: RenderFailureDetails = {},
): RenderFailureReporter {
  const reported = new Map<unknown, Set<string | undefined>>();

  return (error, details = {}, signal) => {
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return;

    const context = { ...defaults, ...details };
    const formats = reported.get(error);
    // The outer handler has no format; its error was already captured by a format handler.
    if (formats && (!context.formatId || formats.has(context.formatId))) return;
    reported.set(error, (formats ?? new Set()).add(context.formatId));

    try {
      recordLocalDiagnostic(isDiskFullError(error) ? "render-disk-full" : "render-failed", {
        operation, stage: context.stage, sourceKind: context.sourceKind,
        width: context.source?.width ?? context.sample?.width,
        height: context.source?.height ?? context.sample?.height,
        requestedWidth: context.requestedWidth, requestedHeight: context.requestedHeight,
        audioMode: context.audio?.mode,
      });
    } catch {
      // Diagnostics must not replace the render error or interrupt export cleanup.
    }
  };
}
