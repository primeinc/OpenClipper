# Native tracking and picture-clock regression checks

## Contract

- A decoded picture has one presentation time. Native subject detection and native export use the same `PictureClock` rather than independently interpreting packet timestamps.
- For constant-cadence H.264 MOV/MP4 with missing composition offsets, recovery is permitted only when the decoded picture identities form a complete one-to-one mapping to the observed packets. Prepared media is remuxed with corrected presentation/decode timestamps; its compressed video and audio payloads are not re-encoded.
- Valid composition timestamps and variable cadence use the ordinary native path. The prepared range's time origin is separate from the source-file origin.
- Camera crops are computed in display coordinates. The direct `VideoFrame.visibleRect` optimization is used only where display and zero-origin visible coordinates agree. Padded coded allocations are allowed. Other geometry uses the existing canvas path.
- Analyzer, detector, render-signature and prepared-file versions prevent reuse of incompatible derived state. The original input is never rewritten.
- The Windows vision backend probes actual DirectML provider registration before choosing OS WinML. Supported hardware is not intentionally disabled; bundled ORT remains the fallback.

## Where to inspect

| Concern | Source |
| --- | --- |
| Picture identity and composition recovery | `src-tauri/src/video/ffmpeg/presentation_clock.rs` |
| Native export | `src-tauri/src/video/ffmpeg/export_frames.rs` |
| Keyframe selection and preparation | `src-tauri/src/video/ffmpeg/frames.rs` |
| Analysis clock | `src-tauri/src/video/smart_crop/pipeline/decode_session.rs`, `decode_loop.rs` |
| Direct crop coordinate contract | `src/features/clipper/engine/render/format.util.ts` |
| Prepared range version | `src-tauri/src/clipper/data.rs`, `src/features/clipper/persistence/clipper-persistence-schemas.util.ts` |

## Verification

The **Export regression** workflow runs the native tests and the real Edge/WebView2 media regression. The **Unsigned desktop verification build** workflow additionally packages the actual Windows executable and runs `scripts/smoke-desktop.mjs`. Use the package and proof artifacts from the same successful source revision.

The packaged tests exercise the real Select and Export UI, not a replacement renderer. They check:

- numbered source pictures, presentation times, B-frame/monotonic streams, non-aligned ranges, and upstream reorder fixtures;
- ordinary and anamorphic moving crops, nonzero range origins, repaired composition timing, replacement of a version-two prepared file without changing the original, and both panels of a split layout;
- actual subject detection and tracking with normal, stale-analysis, anamorphic, and rotation-tagged footage;
- actual playback draw trajectories, inter-draw camera jumps, and preview compositor screenshots;
- no browser-decoder construction on protected export cases, and retained direct-crop acceleration on eligible geometry.

`scripts/pan-fixture.mjs` independently decodes the picture identity carried by the marker. `scripts/subject-follow-fixture.mjs` checks marker visibility, centering, timestamps and inter-picture jumps; frozen and deliberately jerky negative controls must fail. The live preview probe records completed draws without capturing the viewport during playback, because a compositor capture can resize the window and legitimately trigger the offscreen pause policy.

The native regression also compares compressed packet hashes and AAC packet payloads/timestamps on repaired prepared ranges. All proof is fixture- and revision-specific; hosted Windows does not establish behavior on a user's physical GPU or unprovided footage.
