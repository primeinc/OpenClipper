# Open Clipper release and verification

This document defines acceptance of the single Open Clipper Windows desktop application on `master`, retaining its original installed identity and data directory while removing the unwanted GrepCut vendor SaaS dependencies. It does not claim OS-level network isolation.

## Acceptance contract

| Surface | Required evidence |
| --- | --- |
| Scope | Integrate the privacy repairs into the one Open Clipper on `master`, retaining `com.openclipper.app`, PR #1 exports and PR #4 dependency fixes |
| Frontend | Locked npm install, TypeScript, frontend tests, production build, module graph and CSP/vendor-boundary checks |
| Windows | Locked Cargo resolution and unchanged Tauri manifest/lockfile; packaged desktop and MCP binaries; real native dialog and project/provider authorization tests |
| Media | Real UI-driven rendering, independent picture identity/PTS check, local editing-package export |
| Privacy | Denied default behavior, positive proxy control, project/provider separation, native source binding and trusted publication confirmation, cancellation and revocation |
| Review | Exact-head code and security review of real app-level egress/correctness risks; original PR #2 security findings reconciled against the scoped vendor-SaaS removal requirement |
| Delivery | Independently downloaded ZIP and executable SHA-256, embedded source revision, runtime DLLs, model manifests and license |
| Integration | PR merged with expected-head check; read back destination tree, version reference and WI-751 status |

A green frontend check alone is not release acceptance. If code or tests change, recompute the exact-head CI and review evidence. Do not merge a pending review or an unverified candidate.

## Verify the Windows package

Select a successful run of [Privacy native Windows build](https://github.com/primeinc/OpenClipper/actions/workflows/privacy-native.yml) for the **intended SHA**, not simply the newest run. Download `OpenClipper-privacy-native-preview`; Actions previews expire and Windows executables are unsigned. Record its published ZIP digest and executable digest from the same workflow and verify the actual downloaded bytes.

```powershell
Get-FileHash .\OpenClipper-privacy-native-preview.zip -Algorithm SHA256
Expand-Archive .\OpenClipper-privacy-native-preview.zip .\verified-openclipper
Get-Content .\verified-openclipper\source-revision.txt
Get-FileHash .\verified-openclipper\open-clipper.exe -Algorithm SHA256
Get-FileHash .\verified-openclipper\open-clipper-mcp.exe -Algorithm SHA256
```

Check that `open-clipper.exe`, `open-clipper-mcp.exe`, `sherpa-onnx-c-api.dll`, `onnxruntime.dll`, `onnxruntime_ort.dll`, `DirectML.dll`, the bundled vision models, `LICENSE` and `source-revision.txt` exist. Archive integrity and hashes do not substitute for code review and runtime execution.

### Historical baseline, not an approval for later commits

Windows run [46845488184](https://github.com/primeinc/OpenClipper/actions/runs/46845488184) and frontend run [46845488124](https://github.com/primeinc/OpenClipper/actions/runs/46845488124) verified `e55b9d5fc3555ff9a032a3cab2411b8ef786161a` on December 2, 2026. I independently downloaded artifact [15587071947](https://github.com/primeinc/OpenClipper/actions/runs/46845488184/artifacts/15587071947), verified ZIP integrity, the embedded revision and required components. ZIP SHA-256: `30df17585d9c8bad4f9a794df5e9a079a53adb0844cd749e807e19838fb644b0`. EXE SHA-256: `aa30182e20aa034c4d29a39d87c777dd6440353f9f840d6ae6186247b96e0126`. That artifact expires December 9, 2026; these digests **do not** approve any subsequent source change.

## Proof limits and negative controls

- The recording deny proxy must first prove it observes a deliberate local test connection. Its absence of application/provider attempts then applies only to the observation window, not the whole OS. SmartScreen, WebView2 and Windows telemetry are independent.
- `privacy_inflight_native_audio_cancellation` must start a real FFmpeg extraction, observe actual streamed PCM, set cancellation and require a cancellation error. A pre-cancelled test is not a substitute. This does not establish GPU cancellation time or live external transfer behavior.
- Cross-project sources, same-sized file substitutions, revoked grants and forged native IPC must be rejected. Direct publication uses the selected project's native export path, held bytes and one native confirmation; it is **not** an independently proven renderer-origin receipt.
- Windows is the supported verification target in this runbook; test the `cfg(not(windows))` snapshot implementation in a real production runtime before claiming Linux/macOS support.
- No live OAuth publication, updater installation, signed installer, or deployment on the user's workstation is asserted by the CI results.

## Integration and closure

1. Pin exact PR head/base commit and its tree; verify complete CI, code/security reviews and all six original findings with source/test references.
2. Resolve original review threads individually, preserving findings and corrective links. Never resolve solely because another PR has zero fresh findings.
3. Merge the exact tested, reviewed PR head into `master` with an expected-head constraint, then read back `master` SHA/tree, original app identity and absent vendor updater.
4. Preserve historical tags. Publish a new tag and real GitHub Release for the verified unified application; never retarget old tags or call expiring Actions previews permanent releases.
5. Update WI-751 with merged SHA, exact acceptance evidence, artifact digest, review reconciliation and bounded limitations. Read back persisted terminal state.

See [PRIVACY.md](PRIVACY.md) for data flows, consent boundaries, WebView2 configuration, provenance and trust limitations.

Cancellation coverage includes additional native tests of vocals preprocessing and session-cache wait. GPU inference and ORT session construction remain opaque blocking calls: cancellation is checked before and after but not within their native implementation.

### Exact cancellation and staged-file proof

Inspect the current native tests for observed session-cache contention, cancellable STFT/iSTFT host loops, and safe replacement of an existing vocals file using a job-owned `tempfile::NamedTempFile` (locked version 3.27.0). The system removes raw full-mix `native.wav` after successful vocals isolation and retains only the selected derived file during any authorized cloud permit. The final cancellation check precedes the atomic file replacement; an individual ONNX inference call remains opaque. CI success on an earlier SHA does not validate these new paths.

### Additional negative acceptance controls

Native cloud IPC must reject a forged `endSec` whose interval exceeds ten minutes, and FFmpeg must reject an end timestamp exceeding the actual source duration without generating padding files. The vocals-model SHA verifier must check revocation while hashing, not only after hashing. An idle promoted permit must be removed by its scheduled 7200-second expiration task, not solely by a future command. These controls are distinct from checks proving that explicit cancellation and revocation work when a client is present.

### Enforced resource ceilings and unattended preparation cleanup

Native source range validation is conditional: unisolated cloud transcription permits at most ten minutes, while optional in-memory vocals isolation permits at most thirty seconds and only one isolator can hold heavyweight inference buffers at once. A first-operation-owned periodic sweeper (30-second cadence) cleans expired preparation reservations and promoted audio without creating a separate timer for every permit. Each native approval is awaited for at most five minutes; a timed-out consent cannot keep the source snapshot or prepared audio alive in the caller. The operating-system dialog may remain displayed separately; never treat such an orphaned dialog as a valid later consent.

### Windows native-dialog resource invariant

Both source and provider native confirmations use the same two-worker permit pool. A timed-out join handle does **not** release the permit; the blocking dialog thread owns it until the underlying Windows dialog exits. Subsequent consent attempts wait with cancellation checks and a bounded queue timeout, then fail closed rather than creating additional orphan windows. The regression `privacy_abandoned_native_dialog_slots_remain_bounded` checks permit exhaustion and release independent of desktop UI timing.

### Resource regression verification

On the exact candidate run the native tests `cloud_snapshot_limit_only_applies_to_external_preparation` and `late_native_range_seeks_into_long_source`. The latter must produce the correct source samples from a late range in a 180-second local WAV. The source gate must limit parallel pre-consent hashing without affecting local rendering or exports. Build/runtime acceptance must refer to the new SHA, not an earlier green artifact.

### Intended privacy boundary

Open Clipper removes proprietary GrepCut/Studio telemetry, remote Studio launch/transfer, vendor account middleware, original vendor staging and automatic vendor updates. It preserves local editing, exports, diagnostics, transcription, optional model downloads and direct cloud providers with explicit project/provider opt-in. It does not claim Windows/WebView2 OS-wide network silence, require a cryptographic renderer-origin receipt, or demand a redundant second native picker. User-confirmed external publication relies on the selected project's held native export bytes, not GrepCut servers.
