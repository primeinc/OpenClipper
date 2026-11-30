// Bundle the real application modules using the same Vite build as the desktop frontend.
// No dev-server dependency optimization, dynamic module URLs, or test-only renderer.
import { runRenderClipJob } from "../src/features/clipper/pipeline/stages/render.util";
import { renderClipperFormat } from "../src/features/clipper/engine/render/format.util";
import { CLIPPER_FORMAT_DEFS } from "../src/features/clipper/shared/formats.util";
import { DEFAULT_CLIPPER_SETTINGS } from "../src/features/clipper/settings/settings.util";
import { exportAudioConfig } from "../src/features/clipper/lib/media/video-frame-effect-audio.util";
import { Input, BlobSource, ALL_FORMATS, AudioSample, AudioSampleSource, BufferTarget, Mp4OutputFormat, Output, VideoSampleSink } from "mediabunny";

globalThis.__clipperSmoke = {
  runRenderClipJob, renderClipperFormat, DEFAULT_CLIPPER_SETTINGS, exportAudioConfig, CLIPPER_FORMAT_DEFS,
  Input, BlobSource, ALL_FORMATS, AudioSample, AudioSampleSource, BufferTarget, Mp4OutputFormat, Output, VideoSampleSink,
};
