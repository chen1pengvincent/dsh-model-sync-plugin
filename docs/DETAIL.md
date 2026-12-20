# dsh-model-sync — details

**Model-catalog sync, metadata calibration and chat-selector visibility.** Starting with 4.0.0 this plugin requires **DSH 0.3.0 series (0.3.x)** (`engines.dsh: ^0.3.0-rc.1`, 0.3.0-rc.1 through <0.4.0). It is **not compatible with older kernels (DSH < 0.3.0)**; those users must stay on [v3.3.0](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/tag/v3.3.0).

## How it works

1. **Discovery** — asks each configured route's own upstream `GET /models` (OpenAI Chat/Responses, Anthropic Messages, Gemini, DeepSeek's directory). Parses `modalities.input`, `capabilities.reasoning.effort` and per-entry `api.<protocol>.base_url` evidence, filters non-chat rows by `type`/capabilities, and never treats the absence of a declared type as "not a chat model" (Anthropic reports `type: "model"`).
2. **Plan** — extra upstream ids appear as candidates; only a save appends the selected ids to the `models` array of a route you already configured. No provider key is ever created.
3. **Write** — a snapshot is taken before every write; a preflight mirroring pi-ai's `resolveEntry` uses `llm.resolveModelInfo`/`llm.listModels`, filters entries the host cannot resolve (reported in the existing message area), and maps known host validation failures to readable 409/400 instead of a generic 500.
4. **Calibrate** — official directory vs models.dev differences show in “Pending metadata”. Only the provider's own listing counts as official; values from the installed catalog are `host` and go stale when that catalog stops listing the id.
5. **Visibility** — hidden `[provider, model]` pairs are projected out of `ctx.modelController.catalog()` on the host, so the chat menu and `/model` popup update on save. If the projection is unavailable the panel says why inline and chat is unaffected; hiding every DeepSeek-account model is refused so the account card is not lost.

## Development

The release tarball ships only runtime files (`lib/`, `locale/`, icon, docs, manifest and patch); tests and development/acceptance scripts live in the source repository. In a source checkout:

- `node scripts/contract-preflight.mjs` validates `engines.dsh`, the `models/catalog → modelController` binding and the selector refresh event against the installed DSH.
- `node scripts/dev/verify-local.mjs --live` and `node scripts/verify.mjs` are read-only local checks; `node scripts/dev/pack.mjs` builds a local tarball.
- The undici 7/8 matrix is `node scripts/dev/matrix.mjs --undici 7.30.1,8.12.4` (run under the Electron runtime when the app.asar copy is needed).

## Boundaries

- Outside the explicitly enabled loopback gateway: no provider creation and no URL/auth-header/body rewriting; WebSocket, Bedrock and separate processes are not taken over.
- A caller-provided dispatcher is a delegated external transport (`delegated`).
- The loopback gateway is only for routes where protocol translation was explicitly enabled.
