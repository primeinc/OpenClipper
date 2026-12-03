# Local release automation (legacy desktop packaging)

This directory prepares and verifies signed desktop release artifacts in a **local**
`r2_mirror/` folder. It does not upload anything by itself. The privacy edition
does not depend on the original GrepCut release service, admin panel or Sentry.

Use [`docs/RELEASE.md`](../docs/RELEASE.md) for the privacy edition's current
exact-source Windows build, artifact verification and distribution checks.

The default generated manifest origin is deliberately non-routable:
`https://updates.invalid`. For manually operated hosting, pass an explicit
`--base-url` pointing to infrastructure you control. Never assume local
promotion uploads or publishes anything.

Local helper examples:

```powershell
python release_automation/release_manager.py status
python release_automation/release_manager.py prepare
python release_automation/release_manager.py verify-build
```

Do not use historical GrepCut R2/Sentry administration instructions for
this fork. The app ships without automatic vendor update checks or uploads.
