# Open Clipper Privacy

This is an independent desktop edition of Open Clipper, split at the `privacy-split-base-26.11.7` tag. The regular upstream edition and its data are not modified. Local editing, clips, captioning, local exports and the installed local speech models remain the primary workflow.

## Consent controls

| Optional access | Default | UI | Data/destination |
| --- | --- | --- | --- |
| Local diagnostics | Off at every launch | Settings > Privacy: Local diagnostics | Bounded local report and native stderr; no remote transport. View/copy/clear explicitly. |
| Local model downloads | Off at every launch | First-run setup / transcription settings | Explicit download from models.openclipper.grepcut.com; IP and requested public model path, no project payload. Bundled SHA-256/size manifest; no automatic fetch or remote manifest. |
| Groq | Off for each project | Project privacy | Selected audio, model choice, session API key, ordinary request metadata to api.groq.com. |
| OpenRouter | Off for each project | Project privacy | Selected audio, model choice, session API key, ordinary request metadata to openrouter.ai. |
| YouTube import | Off for each project | Project privacy | Requested video ID and network metadata to YouTube/Google video services. Imported source stays in project storage. |
| Local MCP access | Off for each project | Project privacy | Approved projects' transcripts, clip/exports metadata and permitted writes via local stdio. External MCP client may independently transmit data. No HTTP listener. |

Groq and OpenRouter permission is independent of credentials, provider choice, and other projects. Each new cloud operation displays a native reminder by default; suppress it explicitly for that provider in that project. Enabling access or suppressing reminders requires native confirmation. Revocation invalidates grants and active operation permits; data already transmitted cannot be recalled. Changing a provider key cancels active cloud operations. Keys exist only in native session memory. No persistent key getter. Local provider selection never falls back to a cloud provider. YouTube imports also have a per-project reminder.

Production renderer connections are restricted to local Tauri and media protocols. Remote cloud HTTP uses native fixed endpoints and native permits. Remote navigation, Studio transfer, accounts, publishing, Sentry/replay/analytics and upstream automatic updates are not included. Install verified releases manually.

## Local storage and limitations

Windows uses the privacy edition's own application identity (`com.openclipper.privacy`) and local application-data directory. No automatic migration of the original profile, credentials, permissions, or projects. Files you intentionally open or export may reside in locations synced by the OS or other software. This edition does not claim to sandbox other processes, encrypt the entire project store, control Windows or WebView2 platform services, or control an external provider's retention.

Project privacy grants are persisted in the native local database. Session API keys and diagnostics are not persisted. The original app's localStorage keys cannot authorize native egress. Delete/revoke a project to remove its grants. Review any local diagnostic report before sharing it.

## Verification

`npm ci --strict-allow-scripts`, `npx tsc --noEmit`, `npm test`, `npm run build:tauri`, and `node scripts/verify-privacy-boundaries.mjs` exercise the frontend and production bundle. The native Windows workflow compiles the actual executable and launches it in an isolated runner with a recording deny proxy. It tests fresh native defaults, malformed and forged IPC, model download gating, real MCP stdio and visible project privacy controls. Native smoke is not a comprehensive packet capture; platform-generated and direct OS traffic are outside its proxy observations.

Native implementation references: reqwest 0.13.4, commit `11489b34eda6d32b15ad4033e62beba2ee401350`, multipart and request APIs; tauri-plugin-dialog 2.7.1, commit `5c7668b6bb7c9a509f394d584568b3a922161e50`, native message builder and blocking_show; ffmpeg-next 8.1.0, commit `686fda20882c930b6092cf970c68e66cc94cdd8b`, `src/format/mod.rs` input_with_dictionary. Runtime acceptance requires a successful exact-revision native build and smoke, not just a passing frontend run.
