# dsh-model-sync — details

**Model-catalog sync, metadata calibration and chat-selector visibility.** Starting with 5.0.0 this plugin supports **DSH 0.3.0 series (0.3.x) and DSH 0.4.0 series (0.4.x)** (`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`, 0.3.0-rc.1 through <0.5.0). It is **not compatible with older kernels (DSH < 0.3.0)**; those users must stay on [v3.3.0](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/tag/v3.3.0). The npm package is **`dsh-model-sync-plugin`** (`dsh-model-sync` on npm belongs to an unrelated maintainer); installs from npm can use the Update action on the DSH plugin page.

## How it works

1. **Model selection** controls visibility for installed models. At least one model must remain visible on a DeepSeek account. Hiding filters only the chat menu's `groups` and `routableProviders`; `default`, `failures`, `auxiliarySlots` and `auxiliaryAutomatic` are preserved verbatim. A hidden model remains available and can still be chosen as the default or by auxiliary Automatic, which resolves against the unfiltered adapter listing. Proxy controls and connection diagnostics live on this tab.
2. **Model management** edits individual fields, compares upstream, DSH and exact models.dev evidence and shows manual locks separately. Choose at least one input type from text and image.
3. **Temporary adoption** requires confirmation and uses a dedicated route with a same-origin URL and a reference to existing credentials. New models start hidden. Saving never calls a model. An optional test can spend quota.
4. **History** tracks checks, adoptions, edits, reversions and visibility. Filter by provider to see the outcome of each bulk update. Locked fields can be kept, updated once or switched back to automatic updates.
5. **Upstream updates** are available in Model management. Check upstream refreshes evidence only. Apply all checks every provider again and updates eligible fields on installed models. It preserves manual and external changes. Scheduled updates are opt-in and run daily at a local hour, with a single catch-up on launch after a missed run.
6. **Identity** uses provider and exact model ID. A display-name change preserves the chat route and session references. Stale previews require a fresh review.

## Development

The release tarball ships only runtime files (`lib/`, `locale/`, icon, docs, manifest and patch); tests and development/acceptance scripts live in the source repository. In a source checkout:

- `node scripts/contract-preflight.mjs` validates `engines.dsh`, the `models/catalog → modelController` binding and the selector refresh event against the installed DSH.
- `node scripts/dev/verify-local.mjs --live` and `node scripts/verify.mjs` are read-only local checks; `node scripts/dev/pack.mjs` builds a local tarball.
- The undici 7/8 matrix is `node scripts/dev/matrix.mjs --undici 7.30.1,8.12.4` (run under the Electron runtime when the app.asar copy is needed).

## Boundaries

- Only an explicitly confirmed adoption creates a dedicated provider. WebSocket, Bedrock and separate processes remain outside the proxy boundary.
- A caller-provided dispatcher is a delegated external transport (`delegated`).
- The loopback gateway is only for routes where protocol translation was explicitly enabled.
