# ModelTier provider migration

> **Status:** Proposal. Nothing here is implemented. Spike evidence: `validation/results/evidence/spike-provider.json`
> (`validation/gates/spike_provider.py`, fake provider only, host 2.3.2).

**Goal:** replace the marker-under-a-real-provider design (`anthropic/tier-standard`) with a plugin-owned
`modeltier` provider whose models are the tiers (`modeltier/standard`). The picker then shows a
**ModelTier** provider with tiers under it.

**Why it is possible:** `ctx.provider.transform` → `editor.add({ info, models })` registers a provider
(the earlier spike only tried `ctx.model.update`, which cannot create one). Verified: the model is listed in
`GET /api/model`, `run --model modeltier/standard` starts on it, and the `prompt` hook can `switchModel` to a
real pool model before dispatch (every request reached the fake provider as the real model).

**Non-goals:** a routing provider / per-request fallback (the `aisdk` hooks never fired), changing tier
files, bindings, retry or subagent behavior.

## Design decisions

1. **Keep the internal marker model.** `Markers` (tier → ref) and `MarkerIndex` (ref string → tier) stay.
   Only how markers are registered and what a ref looks like changes (`modeltier/<tier>`). This keeps
   `binding.ts`, `hooks/*` and `overlay.ts` agent logic almost untouched.
2. **Handwritten provider/model records**, not a cloned catalog template (the spike clone is fragile across
   host versions). Package is never exercised because a marker must never dispatch.
3. **Collision rule:** if a provider `modeltier` already exists and is not ours, log `marker_provider_collision`
   and register no markers (agents stay untouched, as with `marker_unavailable` today).
4. **Availability:** a tier gets a marker iff its pool is non-empty. The old "first active pool provider"
   logic and `marker_provider_inactive` / `marker_collision` go away.
5. **Policy:** users with a `provider.use` deny-by-default policy must allow `modeltier`. Document it.
6. **Guard:** a marker is any ref with `providerID === "modeltier"`. `looksReserved` becomes that check; the
   reserved-prefix heuristic and the registration-index-only rule are replaced by it.

## Gate 0: unverified assumptions (do first, stop if any fails)

- [ ] **0.1 TUI picker.** In the real-PTY harness, the model dialog lists a `ModelTier` provider with tiers,
  and selecting one works with the footer. *Owner: me (design-sensitive), PTY script by `coder`.*
  Stop condition: the picker hides providers without credentials, or hides the model.
- [ ] **0.2 Agent path.** An agent with `modelTier: standard` gets `modeltier/standard` through the existing
  overlay and resolves on first prompt. *Owner: me.*
- [ ] **0.3 Title / compaction / generate hooks** all reject a `modeltier/*` model reaching dispatch.
  *delegate: `tester`* (extend the spike plugin, report observed request models).
- [ ] **0.4 Reload behavior.** After `ctx.provider.reload()` the markers persist and `onChange` semantics hold
  (host 2.3.0 runs transforms only when the catalog is read). *Owner: me.*

If 0.1 fails the migration is off; keep the current design and document the limitation.

## Chunks

Each chunk ends with `bun run check` green.

### 1. Minimal valid records (me)
Derive the smallest `Provider.Info` / `Model.Info` the host accepts (the schema needs `capabilities`,
`variants`, `time`, `cost`, `status`, `enabled`, `limit` on models). Put them in `src/overlay.ts` or a new
`src/provider.ts`. Verify by typecheck and by the spike.
*Req:* spike still passes with handwritten records.

### 2. Marker refs (`delegate: coder`)
`src/marker.ts`: `markerRef(tier)` → `{ providerID: "modeltier", id: tier }`; remove `MARKER_PREFIX`;
`looksReserved(model)` → `model?.providerID === "modeltier"`. Update `test/marker.test.ts`.
Files: `src/marker.ts`, `test/marker.test.ts`. Report diff and test output.

### 3. Registration rewrite (me)
`src/overlay.ts` `registerMarkers`: use `ctx.provider.transform`; build `markers`/`index` from tiers;
keep `onChange` signature logic, `setTiers`, `refresh` (now `ctx.provider.reload()`), `dispose`;
drop `poolProviders` use for markers (keep if used elsewhere). Rewrite the header comment (Outcome B is
superseded). Depends on 1, 2.

### 4. Wiring and guard (`delegate: coder`, after 3)
`src/server.ts`: pass `ctx.provider`; `src/hooks/prompt.ts` lines ~326-328: simplify the guard to
index-or-`providerID === "modeltier"`. `src/binding.ts:167`: replace the `looksReserved` branch.
Files: `src/server.ts`, `src/hooks/prompt.ts`, `src/binding.ts`. Constraint: no behavior change outside
marker identity.

### 5. Unit tests (`delegate: coder`, per file, then `tester`)
Update: `test/overlay.test.ts`, `test/marker-registration-repro.test.ts`, `test/binding.test.ts`,
`test/prompt-hook.test.ts`, `test/server.test.ts`, fake host in `test/fixtures` (add `provider.transform`).
Remove tests for `marker_collision` / `marker_provider_inactive`; add tests for provider collision and
empty pool. Never weaken an assertion to get green; report each removed test and why.

### 6. e2e and validation harness (`delegate: coder`, then `gate-runner`)
`test/e2e/*` configs: allow `provider.use` for `modeltier`; expected model refs `modeltier/<tier>`.
Promote the spike into a real gate or delete it (decide in review). Use the opt-in
`extra_allowed_providers` harness argument; keep the default empty.
Run: `MODELTIER_E2E_HOST_VERSION=2.2.0 bun run test:e2e` (and the installed 2.3.x), fake provider only.

### 7. Docs (`delegate: doc-writer`)
README "How it works" and "Marker models" sections, policy note, supported hosts; CHANGELOG entry
(user-visible: tier models move to a `ModelTier` provider; existing sessions bound to `<provider>/tier-*`
markers). Mark the older specs' marker sections as superseded, do not rewrite history.

### 8. Review (`reviewer`, then me)
Adversarial pass on: stale `<provider>/tier-*` markers in persisted sessions, user-defined `modeltier`
provider, reload races, policy-denied `modeltier`, and the dispatch guard on every hook.

## Migration and compatibility

- **Persisted sessions** may hold `anthropic/tier-standard`. Keep resolving them as stale markers for one
  release: treat `^tier-` ids under any provider as "might be a marker" only for rebinding, never as the
  identity rule. Decide in chunk 3 whether this is worth the code; the alternative is a documented break.
- **Version:** minor bump under 0.x conventions; release-please via conventional commit
  (`feat!:` if stale markers are not supported).

## Risks

- Picker hides credential-less providers (Gate 0.1).
- The host changes provider-transform timing between 2.1.x, 2.2.x and 2.3.x. e2e covers the pinned host and the
  installed one; unpinned versions stay unsupported.
- A handwritten `Model.Info` may drift from the host schema. A typecheck against `@opencode/schema` catches
  this at build time, not at runtime on a newer host.

## Rollback

The change is confined to `src/marker.ts`, `src/overlay.ts`, three call sites, tests and docs. Revert the
commit range. No data migration.

## Delegation summary

| Work | Owner |
| --- | --- |
| Gate 0.1 PTY script, 0.3 hook checks | `coder` / `tester` |
| Gate 0.2, 0.4, chunks 1 and 3 (design) | me |
| Chunks 2, 4, 5, 6 mechanical edits | `coder`, each verified by diff and `tester` output |
| Chunk 7 | `doc-writer` |
| Chunk 8 | `reviewer` |
