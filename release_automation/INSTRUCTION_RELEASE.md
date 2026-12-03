# Release instructions: privacy edition

1. Confirm the target branch and immutable source SHA.
2. Follow [`docs/RELEASE.md`](../docs/RELEASE.md) for pinned Windows
   dependencies, frontend checks, packaged native tests and artifact hashes.
3. Build the unsigned local desktop package with `npm run release:desktop`
   only after tests pass. No vendor account or original SaaS deployment is required.
4. If you intentionally operate your **own** signed update distribution, use
   `release_automation/release_manager.py` only for local preparation and
   verification. Supply your own `--base-url` for manifest promotion.
5. Publish releases only through an explicitly authorized destination.

The helper's default manifest URL `https://updates.invalid` is intentionally
unusable. There is no automatic upload to GrepCut R2, Sentry or any other
original vendor service in this workflow. Preserve local model and media tools.
