# Open Clipper

A local-first Windows desktop video editor based on [Open Clipper by GrepCut](https://github.com/GrepCut/OpenClipper). This fork removes the external Studio website integration, vendor account and publishing middleware, application telemetry and automatic app-initiated network activity. Local editing-package export and direct provider publishing remain available; optional external access requires explicit consent. Windows and WebView2 can have separate platform-managed network activity, as documented in the privacy contract. The original MIT license and attribution remain intact.

**Read the [privacy contract](docs/PRIVACY.md) before using optional connections.** Local editing, reframing, captions, batch rendering and local file exports remain available. Cloud providers, YouTube imports, MCP project access, model downloads and local diagnostics are off by default. A cloud provider must be enabled for the individual project; reminders are on until separately disabled for that provider. API credentials are session-only by default, with a separate opt-in to Windows Credential Manager.

## Verified builds and releases

The single Open Clipper product is maintained on `master`. This integration is not a separate privacy edition. Download an unsigned Windows portable build only from a successful [privacy-native workflow](https://github.com/primeinc/OpenClipper/actions/workflows/privacy-native.yml) for the intended commit. Compare the artifact digest, executable hash and embedded `source-revision.txt` with the matching build evidence. Actions artifacts expire and older privacy tags do not automatically include subsequent security repairs.

See [release and verification](docs/RELEASE.md) for the exact-head review gate, package validation, supported platforms and distribution procedure. The [privacy contract](docs/PRIVACY.md) explains per-project consent and OS-managed WebView2 activity.

## Features

- Local video import, clip selection and editing, keyframe-aligned auto-parts.
- Local Parakeet or Whisper transcription and MDX vocals isolation; install missing models explicitly.
- Native subject tracking and autoreframing; multiple output aspect ratios.
- Transcript editing, caption styling and local batch rendering.
- Local editing-package export and export management graph; no Studio website transfer.
- Optional YouTube import, Groq/OpenRouter transcription, direct YouTube/X publishing and MCP, with project-scoped consent.
- Optional local diagnostic/replay captures, authenticated loopback MCP HTTP, explicit external links and manual signed updates, off at launch.

## First run

Create a local project without signing in. If you need speech or vocals models, enable model downloads in Settings and explicitly download them, or install compatible verified model files offline. To use a cloud provider, enter its session key in Settings, enable that provider in Project privacy, and confirm the operation.

## Developing from source

### Prerequisites

Windows is the primary development target today. These tools are required only to build and run from source.

- [Node.js](https://nodejs.org/) **24** with npm
- [Rust](https://www.rust-lang.org/tools/install) **1.91 or newer**
- [Visual Studio 2022](https://visualstudio.microsoft.com/) or [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with **Desktop development with C++** and the **Windows 10 SDK**
- [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/) (required by Tauri 2 on Windows)
- [CMake](https://cmake.org/) and [Git](https://git-scm.com/) for the sherpa DirectML build
- Static **FFmpeg** via [vcpkg](https://vcpkg.io/) (`x64-windows-static-md`). The current configuration uses `C:\ffmpeg\vcpkg`. If your installation differs, adjust `VCPKG_ROOT`, `FFMPEG_DIR`, and the MSVC `linker` path in [src-tauri/.cargo/config.toml](src-tauri/.cargo/config.toml), plus the FFmpeg library search path in [src-tauri/build.rs](src-tauri/build.rs).
- The native libraries described in [DirectML (Windows GPU)](#directml-windows-gpu). The checked-in Cargo configuration points to the local sherpa DirectML build. Vocals isolation also needs a separate ONNX Runtime DLL.

### Development

```powershell
npm ci --strict-allow-scripts
npm run sherpa:directml
npm run tauri:dev
```

No vendor backend or account configuration is required. See [DirectML (Windows GPU)](#directml-windows-gpu) for native dependencies.

### Build

| Goal | Command |
| --- | --- |
| Fast unsigned executable, no installer | `npm run tauri:build:fast` |
| Full desktop installer | `npm run tauri:build` |
| Launch an existing fast build | `npm run tauri:preview:fast` |
| Frontend verification | `npm test`, `npx tsc --noEmit`, `npm run build:tauri` |

No default updater feed or automatic checks. Optional manual signed updates use a user-approved HTTPS feed, artifact origin and independently verified signing key. Use builds verified against the exact integrated commit on master.

## MCP

Local stdio uses the separately launched `open-clipper-mcp.exe`. Optional authenticated loopback HTTP can be enabled for the session on the MCP screen; copy the provided address and bearer token into a compatible client. No listener starts automatically. Explicitly enable MCP for each project before exposing its transcript or export metadata to an external client. The client may have its own network connections; its privacy policy is independent.

```powershell
node scripts/stage-open-clipper-mcp.mjs
```

Build and stage the companion binary from the same revision as the desktop app. Use its absolute executable path in the MCP client configuration.

## Stack

| Layer      | Version |
| ---------- | ------- |
| Tauri      | 2.x     |
| React      | 19.x    |
| Vite       | 7.x     |
| TypeScript | 5.8.x   |

Bundle identifier: `com.openclipper.privacy`

## Reframe engine

The reframe engine adapts Google's AutoFlip to find shot boundaries, identify important subjects, and plan a camera path for each output format. [Google AutoFlip](https://github.com/google/mediapipe/tree/master/mediapipe/examples/desktop/autoflip)

The vision bundle is `clipper-vision-v7-yolox-s-yunet-multiscale`. The analyzer version is `autoflip-v47-stable-split-panels` for analysis without speaker detection and `autoflip-v46-light-asd-conversation-layout` when speaker detection is enabled. The range selection workflow enables speaker detection with autoreframing. [Analyzer version constants](src/features/clipper/engine/autoflip/config/config.constants.ts)

### Two-tier pipeline

**Native pipeline (Windows).** The `start_clipper_winml_analysis` Tauri command starts FFmpeg decoding and vision inference. The face and object detectors share the decoded video stream. The native pipeline uses WinML and ONNX Runtime with DirectML acceleration where available.

- Shot detection checks every decoded frame using histogram correlation, frame differences, and an adaptive rule that compares sudden changes with recent motion. Border and static-band detection identify the active picture area so framing can exclude bars embedded in the source.
- YuNet face and YOLOX object detectors sample the video at **5 FPS** (every 200 ms). MoveNet runs as a conditional pose fallback. Grid-based motion measurements add context at the same sampling cadence using the decoded frames.
- ByteTrack v2 maintains separate person, face, and pose tracks within a shot. Trackers reset at shot cuts. Light-ASD scores which tracked faces are speaking by combining face crops and audio where multiple faces are present.

**TypeScript graph.** `buildAutoFlipTrack` combines person, face, and pose tracks, ranks subjects using observations over time, and plans a baseline camera path for each shot and output format. The layout planner evaluates candidate crops and panel layouts against that path. The app compacts the chosen viewports into `layoutTracks` for preview and export.

```mermaid
flowchart LR
  subgraph native["Native Windows pipeline"]
    decode["FFmpeg decode"] --> cuts["Shot cuts and active picture"]
    decode --> detections["Face, object, and pose detection at 5 FPS"]
    decode --> motion["Grid motion samples"]
    detections --> tracks["ByteTrack subject tracks"]
    cuts --> tracks
    tracks --> speaker["Light-ASD speaker scores"]
    audio["Source audio"] --> speaker
  end
  subgraph autoflip["TypeScript AutoFlip graph"]
    identity["Identity fusion and subject ranking"] --> camera["Per-format camera path"]
    camera --> layout["Visibility checks and layout selection"]
    layout --> compact["Compact layout tracks"]
  end
  tracks --> identity
  motion --> identity
  cuts --> camera
  speaker --> identity
  compact --> output["Preview and export"]
```

### Models

The desktop installer includes the vision models in `src-tauri/resources/models/clipper-vision/`. The manifest records model variants, input shapes, and hashes for build-time verification. Downloadable speech and vocals models use a separate CDN. [Vision model manifest](src-tauri/resources/models/clipper-vision/manifest.json)

| Model | Role |
| ----- | ---- |
| YOLOX-S | Detects people and objects. Uses tiled recovery on wide or tall frames to recover small or missed person detections. |
| YuNet multiscale | Detects face boxes and five facial keypoints. The fused FP16 graph combines 384, 960, and 1536 pixel views in ONNX Runtime with DirectML where available. Separate graphs handle tiled recovery. |
| MoveNet MultiPose Lightning | Supplies pose keypoints and can add person boxes when YOLOX misses a subject. |
| Light-ASD | Scores speaking activity for tracked faces from face crops and audio. |

ByteTrack v2 assigns and updates trajectories from detections. The motion grid derives its measurements directly from image changes. Both run alongside the models in the native pipeline.

### Identity and composition

| Identifier | Scope |
| ---------- | ----- |
| `trackId` | Native ByteTrack trajectory within a person, face, or pose stream. |
| `canonicalId` | Shot-local identity that combines person, face, and pose evidence using Hungarian assignment. |
| `projectIdentityId` | Entity tracked across the analyzed range, associated by local IDs or recent box overlap (intersection over union). |

An unambiguous face or pose match confirms a YOLOX person detection for project memory. This reduces false matches from graphics or mannequins. Identity matching relies on track IDs and geometry, and the memory ranks subjects using observations across the range. Local framing can still use a sustained person track with weaker evidence, which helps in action footage.

When speaker detection runs, the graph maps face-level Light-ASD scores to canonical identities. It uses the scores to infer speaker turns across the analyzed footage and folds brief utterances into the surrounding turn. The conversation planner uses the resulting turns, participant visibility, and face movement to identify stretches suited to a stable conversation layout.

### Camera path

The graph starts with the native `sceneCuts` and subdivides long scenes for planning. The polynomial solver handles steady framing and the kinematic solver handles tracking motion. Both are adapted from AutoFlip. The production baseline shifts a crop window of fixed size for each target aspect ratio. It samples the path at up to 5 FPS, and the renderer interpolates between samples within each shot.

### Visibility and layout

The layout planner evaluates whether a shifted or wider crop can keep important subjects visible, whether to focus on the main subject, or whether to use a stable split. It compares candidates with the baseline `aspectTracks` using subject coverage and layout scores. The layout modes are `single-crop`, `split` with two or three panels for portrait and square outputs, and `contain` to fit the full frame with padding. Use **Skip auto reframing** to select the full-frame path. Landscape **16:9** uses a single viewport.

Across a continuous split, the planner holds each panel at a fixed size and smooths its movement within the active picture. For a detected conversation, the planner uses a shared crop when everyone fits or keeps a separate crop for each participant and puts the active speaker in the top panel. A speaker change in a split is rendered as a cut.

The full analysis retains candidate layouts, scores, and decision reasons. The app stores compact `layoutTracks` by aspect ID (`9-16`, `16-9`, `1-1`, `4-5`), with the selected viewports and cut markers shared by preview and export.

### Code map

| Area             | Path                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Native pipeline  | [src-tauri/src/video/smart_crop/](src-tauri/src/video/smart_crop/)                                                                                                             |
| Tauri command    | `start_clipper_winml_analysis` in [src-tauri/src/commands/clipper/video.rs](src-tauri/src/commands/clipper/video.rs)                                                           |
| AutoFlip graph   | [src/features/clipper/engine/autoflip/build-track.util.ts](src/features/clipper/engine/autoflip/build-track.util.ts)                                                           |
| Pipeline stages  | [analyze-faces.util.ts](src/features/clipper/pipeline/stages/analyze-faces.util.ts), [analyze-subjects.util.ts](src/features/clipper/pipeline/stages/analyze-subjects.util.ts) |
| Types and output | [src/features/clipper/shared/smart-crop.util.ts](src/features/clipper/shared/smart-crop.util.ts)                                                                               |

## Models

Download speech and vocals models from the setup screen or Settings. The normal desktop cache is `%LOCALAPPDATA%\com.openclipper.privacy\models\`.

| Model | Directory name | Desktop lookup |
| ----- | -------------- | -------------- |
| Parakeet | `nemo-parakeet-tdt-0.6b-v3-int8` | Valid `PARAKEET_MODEL_DIR` or `SHERPA_ONNX_MODEL_DIR` override, then `public/models/` in debug builds, then AppData or the legacy cache |
| Whisper Large v3 Turbo | `whisper-large-v3-turbo-dml` | AppData only; no automatic `public/models/` fallback |
| MDX vocals isolation | `uvr-mdx-net-voc-ft` | Valid `OPEN_CLIPPER_VOCALS_MODEL_DIR` override, then AppData, then `public/models/` |

Each model directory must contain all required files. For offline development, prepare complete model directories and use the lookup locations above. Whisper files must be placed in its AppData model directory. MDX also accepts the older `OPEN_CLIPPER_DEMUCS_MODEL_DIR` override.

WinML vision models ship in `src-tauri/resources/models/clipper-vision/`. The build checks their hashes, and the installer includes them.

Speech and vocals model publishing uses the manifest and tools in [Models Automation](models_automation/README.md). Vision models are not included in that CDN upload.

## DirectML (Windows GPU)

On Windows, reframe vision, local speech recognition, and MDX vocals isolation use GPU acceleration where available. Vision uses the Windows WinML/DirectML stack. It does not need the custom sherpa build.

Parakeet and Whisper use `sherpa-onnx`. GPU speech recognition needs a DirectML-enabled build; stock prebuilt libraries are CPU-only. The speech runners can fall back to CPU if DirectML is unavailable.

### Speech recognition libraries

1. Install the C++ tools, Windows SDK, CMake, and Git listed above.
2. Build the native libraries:

   ```powershell
   npm run sherpa:directml
   ```

3. If you built the app before preparing these libraries, clear the old Cargo build cache:

   ```powershell
   cargo clean --manifest-path src-tauri/Cargo.toml
   ```

`npm run sherpa:directml` installs libraries in `third_party/sherpa-onnx-directml/install/lib`. It adds `SHERPA_ONNX_LIB_DIR` to [src-tauri/.cargo/config.toml](src-tauri/.cargo/config.toml) if the setting is missing. The checked-in configuration already points there. The native build copies the library DLLs beside the app executable.

### Vocals isolation runtime

Vocals isolation uses a separate ONNX Runtime from the one used by sherpa:

1. Download [Microsoft.ML.OnnxRuntime.DirectML 1.23.0](https://www.nuget.org/packages/Microsoft.ML.OnnxRuntime.DirectML/1.23.0) and extract the NuGet package under `third_party/onnxruntime-directml/1.23.0/`.
2. Check that `runtimes/win-x64/native/onnxruntime.dll` exists under that directory. Keep the x64 runtime dependencies available, including `DirectML.dll` and `onnxruntime_providers_shared.dll`. If downloaded separately, `DirectML.dll` comes from the package's `Microsoft.AI.DirectML` dependency.
3. Build or start the app using the commands above. The native build copies `onnxruntime.dll` beside the executable as `onnxruntime_ort.dll`, so it does not conflict with sherpa's `onnxruntime.dll`. If the supporting DLLs are missing from the build directory, copy them beside the executable. Installer builds stage runtime DLLs from that directory and require `DirectML.dll` to be present.

You can point `OPEN_CLIPPER_ORT_DLL` at an existing compatible runtime DLL instead. MDX prefers DirectML on Windows and can fall back to CPU when the provider is unavailable. Set `OPEN_CLIPPER_VOCALS_CPU=1` to force CPU processing. CPU processing still needs the ONNX Runtime DLL.

## Contributing

Report privacy-edition defects in this fork. Do not publish private project data, keys, or unreviewed diagnostic logs.

## License

[MIT](LICENSE). Copyright 2026 GrepCut

The MIT license covers the Open Clipper source code. Bundled models and other third-party components have their own license terms. See the [vision model and tracker notices](src-tauri/resources/models/clipper-vision/MODEL_LICENSES.md).
