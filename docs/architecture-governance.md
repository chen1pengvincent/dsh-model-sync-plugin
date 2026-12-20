# Architecture governance

This file is the living progress log, architecture decision record and optimization pool for behavior-preserving governance. It does not replace the architecture and upgrade guides.

## Fixed constraints

- Preserve DSH 0.3.x / RC4 compatibility and every published package contract.
- Preserve browser interaction, display copy, data formats and network behavior.
- Prefer deletion and migration of callers over parallel implementations.
- Do not split large modules merely to reduce line counts, and do not merge same-named helpers whose semantics differ.
- Every completed batch must pass the full Node test suite before commit.

## Baseline and architecture map

Baseline: `c5b9789` (`4.0.0`). The pre-change suite reported 605 tests: 589 passed, 16 conditionally skipped, none failed.

```text
lib/index.js (composition and activation failure policy)
  ├─ controller.js (application workflows and scheduling)
  │   ├─ state.js + visibility.js (durable choices)
  │   ├─ targets.js + host/settings-adapter.js (host configuration)
  │   ├─ discovery.js + catalog/* (upstream and installed catalogs)
  │   ├─ egress/* + proxy.js + bili.js (request egress)
  │   └─ gateway/* + plan.js (protocol gateway and reversible edits)
  ├─ catalog-visibility.js (fail-open host catalog projection)
  ├─ egress/chat.js (scoped transport interception)
  ├─ catalog/models-dev.js (upstream models.dev catalog loader)
  └─ api.js (exact HTTP API; dispatches to the controller)
lib/client.js (standalone browser bundle; no host-module imports)
```

The production module graph (static imports and literal dynamic imports) has no cycles and no unresolved relative imports. `gateway/protocol.js` is intentionally I/O-free and imports only protocol vocabulary; `client.js` has no module imports and reaches React only through its injected `require`. The controller is large because it coordinates several transactional workflows; extracting shallow wrappers around its methods would reduce locality rather than improve it.

## State ownership

| State or rule | Authoritative owner | Consumers |
| --- | --- | --- |
| Ledger schema, defaults, normalization, snapshots | `lib/state.js` | Controller, verification |
| Hidden model pairs and visibility edits | `lib/visibility.js` | Controller (passes hidden pairs into the catalog projection) |
| Catalog filtering and fail-open diagnostics | `lib/catalog-visibility.js` | Composition root, controller diagnostics |
| Host validation/error taxonomy | `lib/host/errors.js` | Controller and HTTP boundary |
| Protocol names accepted by the gateway | `lib/gateway/protocols.js` | Gateway and server |
| Browser-local ephemeral UI state | `lib/client.js` | Browser only; never persisted as host authority |

## Decisions

### ADR-001: schedule defaults belong to the ledger schema

`DEFAULT_SCHEDULE` was declared in `host/ledger.js` while `state.js` independently repeated its literal value. The constant now lives beside the schema in `state.js`; `emptyState()` clones it so separate ledgers never share mutable schedule state. The controller imports that same constant for legacy/sparse-view fallbacks. The browser's defensive rendering fallback remains local to the standalone browser bundle and is not a second host-side authority.

### ADR-002: same spelling is not sufficient evidence for merging

The two `PROTOCOLS` lists have different jobs and ordering: one defines gateway support, the other defines discovery ladder priority. `positiveInteger` is a predicate in catalog preflight but a value normalizer in the controller. These implementations intentionally remain separate. Large modules and the duplicated Anthropic wire-version literal are not grounds for introducing a new shallow shared module without a clearer owner.

### ADR-003: temporary adoptions are explicit, provenance-owned, and self-retiring

The management tab owns model writes. Selection writes visibility only. Manual checks refresh evidence. The bulk action and daily scheduler update eligible fields from a fresh, complete upstream listing after checking ownership, route identity and capacity limits. The scheduler persists a separate cursor for missed runs. `lib/catalog/review-edits.js` validates the exact preview and field changes. `lib/adoption.js` resolves same-origin candidate routes. `lib/adoption-settings.js` validates ownership, snapshots and rolls back failed writes. A separate `probe` action in `lib/adoption-probe.js` is the only entry point for an inference test. An explicit adoption can create a new provider. Retiring it verifies ownership and configuration references.

## Progress

- **Batch 1 — schedule SSOT:** moved the canonical default into `state.js`, migrated the controller and removed the parallel declaration. Full suite: 605 tests, 589 passed, 16 conditionally skipped, none failed (the baseline count; no tests changed in this batch).
- **Batch 3 — temporary adoption & provenance:** added explicit custom-provider adoption with live probe, leaf `modelOverrides` fixes, official-catalog supersession/retirement, and UI/API actions. Full suite: 631 tests, 615 passed, 16 conditionally skipped, 0 failed; real rc.4 shadow-host adoption E2E 23/23.
- **Batch 2 — enforceable boundaries and schedule isolation:** added mutation-isolation coverage for `emptyState()`/`DEFAULT_SCHEDULE`, dependency-graph checks for resolved and acyclic static and literal dynamic imports, and fixed dependency contracts for the pure protocol translator and standalone browser bundle. Full suite: 608 tests, 592 passed, 16 conditionally skipped, none failed.

## Optimization pool

| Priority | Candidate | Disposition |
| --- | --- | --- |
| Done | Keep the production import graph acyclic and the protocol translator I/O-free | `test/architecture.test.mjs` enforces resolved/acyclic static and literal dynamic imports plus the protocol/client boundaries |
| Medium | Split controller workflows | Only after a workflow with independent state ownership can be extracted without forwarding the whole controller |
| Low | Share the Anthropic API version literal | Defer; a one-constant dependency between discovery and gateway would worsen coupling |
| Rejected | Merge same-named helpers or protocol lists | Different semantics; merging would hide real domain distinctions |
