# ModelTier MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship an npm-installable, server-only OpenCode v2 plugin that lets agents declare `modelTier`, picks a random pool model per session, keeps it sticky, and falls back within the same tier.

**Architecture:** A hidden per-tier marker model is assigned to tier-bearing agents by an agent overlay. A prompt hook resolves the marker to a random pool member, stores a binding (model + pool snapshot) in plugin storage, and calls `session.switchModel`. A retry hook picks untried snapshot members on qualifying failures. A wrapper on the native `subagent` tool selects per spawn. Pure policy code (selection, precedence, classification, reconciliation) is separated from OpenCode-facing hook code so it is unit-tested with injected dependencies.

**Tech Stack:** TypeScript (strict), bun (runtime, test, build), Biome (lint/format), `@opencode/plugin` ^2 (peer; dev-pinned 2.1.4), `yaml` and `jsonc-parser` (bundled), release-please + npm publish mirroring `/Users/miha/Projects/opencode/opencode-tokscope`.

**Spec:** `docs/superpowers/specs/2026-10-26-modeltier-mvp-design.md` (governs). Background: `REQUIREMENTS.md`, `FEASIBILITY.md`, `validation/VALIDATION-REPORT.md`, full-scope design `docs/superpowers/specs/2026-10-25-modeltier-design.md`.

**API reference:** the validated hook shapes live in `validation/fixtures/gate{2,3,4,6}/plugin/index.ts` (`ctx.session.hook("prompt"|"retry"|"context")`, `ctx.session.get/switchModel`, `ctx.agent.transform`, `ctx.model.transform/list/reload`, `ctx.tool.transform`, `ctx.event.subscribe`, `ctx.storage.get/set`). Port, do not rediscover. Those fixtures use test-only conveniences (env-var pools, token-correlated children, seeded RNG); do not copy those.

## Global Constraints

- Plugin-only. No core patches, private core imports, direct DB writes, pool caps, silent cross-tier fallback, or paid real-provider calls (tests use a fake loopback provider only).
- Server-only plugin (no TUI entrypoint). Package exports `./server`; `@opencode/plugin` is a `^2` peer dependency; no `engines` cap.
- bun for everything (install, test, build, scripts). TypeScript `strict`. Biome for lint and format.
- Tier files: global `$XDG_CONFIG_HOME/opencode/modeltier.jsonc` else `~/.config/opencode/modeltier.jsonc`; project `.opencode/modeltier.jsonc` (single file, no ancestor layering). `.json` accepted; both at one location → report ambiguity, use neither. Shape `{ "tiers": { "<name>": ["provider/model", ...] } }`.
- A project tier replaces the whole same-named global pool; an empty project pool stays empty; unmentioned global tiers remain.
- Precedence: invocation model > agent `modelTier` > agent `model`.
- `modelTier` is read from the agent definition (Markdown frontmatter and JSONC `agents.<id>`) by the plugin itself; never via `request.body`.
- Qualifying failures: 429, 5xx, model-not-found/unavailable (404 only when the error identifies the model), connection failures, auth errors. Not: malformed request, context overflow, user cancellation, tool errors.
- Fallback picks a random untried member of the session's pool snapshot; never repeats a failed model in one sequence; never leaves the tier.
- Warnings (including pools over 10 models and undefined/empty tiers) go to the log file only. A successful fallback is silent in the UI. Only exhaustion is user-facing.
- A marker model must never reach a provider; an unresolved marker fails closed.
- Undefined/empty referenced tier, or no tier: OpenCode's native model resolution; no marker assigned.
- Support claim: all OpenCode v2 TUI versions (assumption; only 2.1.4 tested; say so in docs).
- Before every commit run `bun run check` (Biome, `tsc --noEmit`, `bun test`). Conventional commit messages (release-please).

## Review Focus

Failure modes the spec implies but no requirement line pins; each has a test in the owning task:

1. `modelTier` value with quotes/whitespace (`modelTier: " standard "`) — trimmed, matched exactly otherwise (Task 5).
2. Tier entries that are malformed (no `provider/` prefix, non-strings, duplicates) — diagnostic, skipped/deduped, plugin keeps loading (Task 4).
3. One-member pool whose only model fails — exhaustion error, no retry loop (Task 9).
4. Agent references a tier but no tier file exists at all (fresh install) — native resolution plus log warning; `setup` never throws (Tasks 7, 11).
5. Pool members missing from the catalog at initial selection — skipped; all missing → clear error, never a marker dispatch (Task 8).

---

### Task 1: Scaffold, tooling, CI

**Files:**
- Create: `package.json`, `tsconfig.json`, `biome.json`, `.gitignore`, `scripts/build.ts`, `server.js`, `release-please-config.json`, `.release-please-manifest.json`, `.github/workflows/{ci,release}.yml`, `LICENSE` (MIT), `src/server.ts` (stub), `test/package.test.ts`

**Interfaces:**
- Produces: scripts `build`, `test`, `typecheck`, `lint`, `format`, `check` (= lint + typecheck + test); `dist/server.js` default-exports the plugin object; `server.js` re-exports it.

- [ ] **Step 1:** `git init` in the project root; `.gitignore` ignores `node_modules`, `dist`, `.superpowers`, `validation/results/*/tmp`. Leave existing docs and `validation/` tracked.
- [ ] **Step 2: Write failing `test/package.test.ts`** (mirror `opencode-tokscope/test/package.test.ts`): asserts `package.json` has `name: "opencode-modeltier"`, `exports["./server"] === "./dist/server.js"`, `files` includes `dist/` and `server.js`, `peerDependencies["@opencode/plugin"] === "^2"`, no `engines` key, `publishConfig.access === "public"`, and that `bun run build` produces `dist/server.js`.
- [ ] **Step 3: Run** `bun test test/package.test.ts` — Expected: FAIL (no package.json).
- [ ] **Step 4: Create the files.** Copy structure from tokscope (`package.json`, `tsconfig.json` without JSX settings, release-please config, workflows). `scripts/build.ts` uses `Bun.build({ entrypoints: ["src/server.ts"], outdir: "dist", target: "node", format: "esm", external: ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"] })`, bundling `yaml` and `jsonc-parser`. `src/server.ts` stub: `export default { id: "modeltier", async setup() {} }`. Biome config: 2-space indent, no semicolons, double quotes (match tokscope style); lint + format both on `src`, `test`, `scripts`. Dev dependencies: `@opencode/plugin@2.1.4`, `@opencode/client@2.1.4`, `typescript@5.7.3`, `@types/bun`, `@biomejs/biome`.
- [ ] **Step 5: Run** `bun install && bun run check` — Expected: all pass.
- [ ] **Step 6: Commit** `chore: scaffold bun typescript plugin`.

---

### Task 2: Marker and selection policy

> Marker ref format is superseded by [2026-11-21-modeltier-provider.md](2026-11-21-modeltier-provider.md): markers are now `modeltier/<tier>`.

**Files:**
- Create: `src/marker.ts`, `src/policy/select.ts`, `test/marker.test.ts`, `test/select.test.ts`

**Interfaces:**
- Produces (`src/marker.ts`):
  ```ts
  export type ModelRef = { providerID: string; id: string }
  export const MARKER_PROVIDER = "modeltier"
  export function markerRef(tier: string): ModelRef            // { providerID: "modeltier", id: tier }
  export function parseMarker(model: ModelRef | undefined): string | undefined  // tier name or undefined
  export function parseModelString(value: string): ModelRef | undefined        // "a/b/c" -> {providerID:"a", id:"b/c"}; no "/" -> undefined
  export function modelString(ref: ModelRef): string                           // inverse
  ```
- Produces (`src/policy/select.ts`):
  ```ts
  export type Rng = () => number   // [0,1)
  export function pickRandom<T>(items: readonly T[], rng: Rng): T          // throws on empty
  export function dedupe(pool: readonly string[]): string[]                // order-preserving
  export function nextUntried(pool: readonly string[], tried: ReadonlySet<string>,
    available: (model: string) => boolean, rng: Rng): { next: string | undefined; skipped: string[] }
  export type Routing =
    | { source: "invocation"; model: string }
    | { source: "tier"; tier: string }
    | { source: "agent-model"; model: string }
    | { source: "native" }
  export function resolvePrecedence(i: { invocationModel?: string; agentTier?: string; agentModel?: string }): Routing
  ```

- [ ] **Step 1: Write failing tests.** `marker.test.ts`: `parseMarker(markerRef("standard")) === "standard"`; a real model `{providerID:"openai", id:"gpt"}` → `undefined`; `parseModelString("a/b/c")` → `{providerID:"a", id:"b/c"}`; `parseModelString("nope")` → `undefined`; round-trip via `modelString`. `select.test.ts`: `pickRandom` with `rng=()=>0` → first, `()=>0.999` → last; `dedupe(["a","b","a"])` → `["a","b"]`; `nextUntried` never returns a tried or unavailable member, puts unavailable untried members in `skipped`, returns `next: undefined` when none left, and over 1000 seeded draws from a 3-member pool returns each member at least once; `resolvePrecedence`: invocation beats tier beats agent model; tier + model → `tier`; only model → `agent-model`; nothing → `native`.
- [ ] **Step 2: Run** `bun test test/marker.test.ts test/select.test.ts` — Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the signatures above. `nextUntried` filters candidates first, then `pickRandom`.
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `feat: marker refs and selection policy`.

---

### Task 3: Failure classifier

**Files:**
- Create: `src/policy/classify.ts`, `test/classify.test.ts`

**Interfaces:**
- Produces: `export function isQualifyingFailure(error: unknown): boolean`

- [ ] **Step 1: Find the real error shapes.** Read `validation/results/evidence/*gate4*/` hook logs (`retry_observed` entries) and `validation/fixtures/gate4/plugin/index.ts`; also grep the installed `@opencode/plugin` types for the retry event's `error` type. Record shapes in a comment at the top of the test file. The classifier must read status from whichever fields exist (e.g. `status`/`statusCode`/`response.status`), plus a message/name fallback.
- [ ] **Step 2: Write failing tests** with those shapes: 429 → true; 500/502/503/529 → true; 404 whose message identifies a model ("model_not_found", "model … not found") → true; plain 404 with no model mention → false; 401/403 → true; 400 → false; context-length-exceeded → false; abort/cancel (`AbortError`, `name==="AbortError"`) → false; `ECONNREFUSED`/`ECONNRESET`/fetch failed → true; `undefined`/non-error → false; tool error → false.
- [ ] **Step 3: Run** `bun test test/classify.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement** `isQualifyingFailure`. Check cancellation and context overflow before status rules.
- [ ] **Step 5: Run** — Expected: PASS.
- [ ] **Step 6: Commit** `feat: classify qualifying fallback failures`.

---

### Task 4: Logger and tier files

**Files:**
- Create: `src/log.ts`, `src/config/tiers.ts`, `test/log.test.ts`, `test/tiers.test.ts`

**Interfaces:**
- Produces (`src/log.ts`):
  ```ts
  export type LogLevel = "info" | "warn" | "error"
  export type Logger = (level: LogLevel, event: string, data?: Record<string, unknown>) => void
  export function defaultLogPath(env: NodeJS.ProcessEnv, home: string): string  // $XDG_STATE_HOME/opencode/modeltier.log else ~/.local/state/opencode/modeltier.log
  export function createLogger(path: string | undefined): Logger  // JSONL append {at, level, event, ...data}; never throws
  export const noopLogger: Logger
  ```
- Produces (`src/config/tiers.ts`):
  ```ts
  export type TierMap = Record<string, string[]>
  export type Diagnostic = { file: string; level: "warn" | "error"; message: string }
  export function globalTierFile(env: NodeJS.ProcessEnv, home: string): string
  export function projectTierFile(directory: string): string
  export function parseTierFile(text: string, file: string): { tiers: TierMap; diagnostics: Diagnostic[] }
  export function mergeTiers(global: TierMap, project: TierMap): TierMap
  export async function loadTiers(o: { globalDir: string; projectDir: string; logger: Logger }): Promise<TierMap>  // reads fresh each call
  export const LARGE_POOL_THRESHOLD = 10
  ```

- [ ] **Step 1: Write failing tests.** `log.test.ts`: appends one JSON line per call with `level`/`event`; unwritable path does not throw; `defaultLogPath` honors `XDG_STATE_HOME`. `tiers.test.ts`: JSONC with comments and trailing commas parses; entries without `provider/` prefix and non-strings are dropped with a `warn` diagnostic naming the file; duplicates deduped; invalid JSON → `{}` plus `error` diagnostic naming the file; `mergeTiers({standard:[a,b], low:[c]}, {standard:[d]})` → `{standard:[d], low:[c]}`; project `{standard: []}` over global nonempty → `standard: []`; both `modeltier.json` and `.jsonc` present at one location → neither used, `error` diagnostic about ambiguity; missing files → `{}` without error; a pool of 11 logs `warn` event `large_pool` and loading still returns all 11.
- [ ] **Step 2: Run** `bun test test/log.test.ts test/tiers.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** with `jsonc-parser` (`parse` with `allowTrailingComma`). `loadTiers` takes the two directories (global config dir, project `.opencode` dir), logs every diagnostic and the large-pool warning, never throws.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: tier files, layering and log file`.

---

### Task 5: Agent tier reader

**Files:**
- Create: `src/config/agents.ts`, `test/agents.test.ts`, `test/fixtures/agents/**`

**Interfaces:**
- Consumes: `Logger` (Task 4).
- Produces:
  ```ts
  export type AgentDecl = { tier?: string; model?: string }
  export async function readAgentDecl(o: { agentID: string; projectDir: string; globalDir: string; logger: Logger }): Promise<AgentDecl | undefined>
  ```
  Lookup order, project before global: `<dir>/{agent,agents}/<agentID>.md` frontmatter (`modelTier`, `model`), then `<dir>/../opencode.json(c)` `agents.<agentID>` (`modelTier`, `model`) per OpenCode 2.1.4 native discovery; nested IDs map to subdirectories. First step: confirm those locations against the 2.1.4 behavior (read the `packages/core/src/config/plugin/agent.ts` references in `FEASIBILITY.md`, or run the installed binary against a fixture) and fix the list if wrong.

- [ ] **Step 1: Write failing tests** with fixture files: markdown with `modelTier: standard` → `{tier:"standard"}`; `modelTier: " standard "` and quoted `"standard"` → `"standard"` (Review Focus 1); `modelTier` and `model` both present → both returned; project file wins over global; JSONC `agents.review.modelTier`; nested id `team/reviewer`; agent without `modelTier` → `{model}` only; no file → `undefined`; malformed YAML → `undefined` plus `warn` log, no throw.
- [ ] **Step 2: Run** `bun test test/agents.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** with the `yaml` package for frontmatter and `jsonc-parser` for JSONC.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: read modelTier from agent definitions`.

---

### Task 6: Binding store and reconciliation

**Files:**
- Create: `src/binding.ts`, `test/binding.test.ts`

**Interfaces:**
- Consumes: `ModelRef`, `modelString` (Task 2).
- Produces:
  ```ts
  export type Binding =
    | { sessionID: string; mode: "tier"; tier: string; pool: string[]; current: string; tried: string[]; createdAt: number; updatedAt: number }
    | { sessionID: string; mode: "fixed"; model: string; reason: "adopted-unbound" | "explicit" | "manual-override"; createdAt: number; updatedAt: number }
  export interface BindingStore {
    get(sessionID: string): Promise<Binding | undefined>
    put(binding: Binding): Promise<void>
    isManaged(sessionID: string): Promise<boolean>
    markManaged(sessionID: string): Promise<void>
  }
  export function createBindingStore(storage: { get(key: string): Promise<unknown>; set(key: string, v: never): Promise<void> }): BindingStore
  // keys: `binding:<id>` and `managed:<id>` (managed key survives loss of the binding so loss is diagnosed)
  export type PromptDecision =
    | { action: "resolve-marker"; tier: string }
    | { action: "keep" }                                  // native/unmanaged or tier continuation: leave model alone
    | { action: "restore"; model: string }                // session model was reset; reapply stored current model
    | { action: "fix"; model: string; reason: "manual-override" | "explicit" }
    | { action: "adopt"; model: string }
    | { action: "fail-closed"; message: string }
  export function decidePrompt(i: { binding?: Binding; managed: boolean; sessionModel?: ModelRef; sessionHasParent: boolean }): PromptDecision
  ```
  Rules (Gate 6): marker model in session → `resolve-marker` unless a tier binding exists (then `restore` its `current`); no binding + not managed + concrete model → `adopt`; managed + no binding → `fail-closed` ("start a new session or choose a concrete model explicitly"); tier binding and session model ≠ `current` and not a marker → `fix` `manual-override`; fixed binding and session model differs → `fix` `manual-override`; otherwise `keep`.

- [ ] **Step 1: Write failing tests** as a table for `decidePrompt` covering every rule above, plus store round-trip with an in-memory storage fake and `isManaged` surviving `put`-less loss.
- [ ] **Step 2: Run** `bun test test/binding.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the signatures.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: session bindings and prompt reconciliation`.

---

### Task 7: Agent overlay and marker registration

> Marker registration is superseded by [2026-11-21-modeltier-provider.md](2026-11-21-modeltier-provider.md): markers are now models of a plugin-owned `modeltier` provider registered via `ctx.provider.transform`.

**Files:**
- Create: `src/overlay.ts`, `test/overlay.test.ts`

**Interfaces:**
- Consumes: `markerRef`, `MARKER_PROVIDER` (Task 2); `readAgentDecl` (Task 5); `loadTiers`, `TierMap` (Task 4); `Logger`.
- Produces:
  ```ts
  export async function applyAgentOverlay(editor: { list(): any[] }, o: { readDecl: (agentID: string) => Promise<AgentDecl | undefined>; tiers: TierMap; logger: Logger }): Promise<void>
    // for each agent whose decl.tier is a defined, nonempty tier: item.model = markerRef(tier); otherwise leave item untouched and log warn `undefined_tier` once per (agent,tier)
  export async function registerMarkers(ctx: any, tierNames: string[]): Promise<{ dispose(): Promise<void> }>
  ```
  Note `ctx.agent.transform` editors are synchronous in the fixtures: read declarations before registering (pre-resolve all agent decls into a map) and keep the transform callback synchronous.

- [ ] **Step 1: Verify marker registration (spike, then decide).** Following `validation/fixtures/gate4/plugin/index.ts` (`ctx.model.transform` → `editor.update`), test in a scratch plugin whether a model can be registered under a plugin-owned provider `modeltier` and appears in `ctx.model.list()`. Outcome A (works): use the `modeltier` provider. Outcome B (only existing providers accept registration): register each marker under the provider of the tier's first pool entry and rely on the fail-closed `context` guard (Task 8). Record the outcome and chosen branch in the top comment of `src/overlay.ts` and in the plan task notes; if B, update `MARKER_PROVIDER` use in Task 2's `markerRef` accordingly.
- [ ] **Step 2: Write failing tests** with fake editor/ctx: tier agent → model becomes the marker; no-tier agent untouched; undefined tier → untouched plus one `warn` log (second call logs nothing new); empty-pool tier → untouched plus warn; no tier files at all (`tiers = {}`) with a tier-bearing agent → untouched, no throw (Review Focus 4); `registerMarkers` registers one model per tier and `dispose` removes them.
- [ ] **Step 3: Run** `bun test test/overlay.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement** per the chosen branch.
- [ ] **Step 5: Run** — Expected: PASS.
- [ ] **Step 6: Commit** `feat: agent overlay and tier markers`.

---

### Task 8: Prompt hook and context guard

**Files:**
- Create: `src/hooks/prompt.ts`, `test/prompt-hook.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 4, 6, and the reservation lookup from Task 10 (`takeReservation`).
- Produces:
  ```ts
  export type PromptDeps = {
    session: { get(a: { sessionID: string }): Promise<any>; switchModel(a: { sessionID: string; model: ModelRef }): Promise<void> }
    store: BindingStore
    tiers: () => Promise<TierMap>                 // fresh each call (new sessions see current pool)
    available: (model: string) => Promise<boolean> // from ctx.model.list()
    takeReservation: (k: { parentSessionID: string; agentID: string; promptText: string }) => ChildReservation | undefined
    rng: Rng
    logger: Logger
  }
  export function createPromptHook(d: PromptDeps): (event: { sessionID: string; prompt: { text: string } }) => Promise<void>
  export function createContextGuard(): (event: { sessionID: string; model?: ModelRef }) => void  // throws if event.model is a marker
  ```
  Behavior: `decidePrompt` drives it. `resolve-marker`: load tiers, filter pool by `available` (skipped members logged), `pickRandom`, **write binding and `markManaged` before** `switchModel`; all members unavailable → throw `ModelTier: no available model in tier "<t>"` (never switch to a marker). `restore`: reapply stored `current`. `fix`/`adopt`: write fixed binding, no switch. `tried` is cleared on every `keep`/continuation prompt (a new turn starts a new fallback sequence). Child sessions (`session.parentID`) with a matching reservation create a tier binding from the reservation's tier and pool with `current = session model`.

- [ ] **Step 1: Write failing tests** with fake deps: marker → one `switchModel` to a pool member and binding stored before the switch (assert call order); second prompt on same session → no `switchModel`, same model (sticky, no reroll); tier file edited between prompts → existing binding keeps its snapshot, a new session uses the new pool; unavailable members skipped; all unavailable → throws, no `switchModel` (Review Focus 5); manual concrete switch → fixed binding with reason `manual-override`; unbound concrete session → adopted, no switch; managed session with deleted binding → throws the fail-closed message; no-tier session → untouched; child with reservation → tier binding with `current` equal to the child's session model; `createContextGuard` throws for `modeltier/standard`, passes for real models.
- [ ] **Step 2: Run** `bun test test/prompt-hook.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Stub `takeReservation` types here; Task 10 supplies the real implementation.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: prompt hook resolves tier markers`.

---

### Task 9: Retry hook (fallback)

**Files:**
- Create: `src/hooks/retry.ts`, `test/retry-hook.test.ts`

**Interfaces:**
- Consumes: `isQualifyingFailure` (3), `nextUntried` (2), `BindingStore` (6).
- Produces:
  ```ts
  export type RetryDeps = {
    session: { switchModel(a: { sessionID: string; model: ModelRef }): Promise<void> }
    store: BindingStore
    available: (model: string) => Promise<boolean>
    rng: Rng
    logger: Logger
  }
  export function createRetryHook(d: RetryDeps): (event: { sessionID: string; model: unknown; error: unknown; attempt: number; decision: unknown }) => Promise<void>
  ```
  Behavior: no binding or fixed binding → return untouched (native retry). Tier binding with non-qualifying error → untouched. Qualifying: add failed model to `tried`, `nextUntried` over `pool`; unavailable members counted as tried and recorded; persist `{current: next, tried}` before awaiting `switchModel`, then `event.decision = { retry: true, delay: 0 }`. No candidate → `event.decision = { retry: false }`, log `exhausted` (tier, tried, unavailable, last error). Make the exhaustion user-visible: first check whether the event type has a message field; otherwise throw `Error("ModelTier: all models in tier \"<t>\" failed (<tried>); last error: <msg>")` and verify in Task 12 that the turn fails with that message and does not retry.

- [ ] **Step 1: Write failing tests:** qualifying 429 → switches to an untried member, `retry:true`; second failure never returns the first model; duplicates in pool never retried; exhaustion after all members → `retry:false` and the exhaustion message (3-member pool); one-member pool failing → exhaustion immediately, no switch (Review Focus 3); non-qualifying 400 → no change; fixed/adopted/no binding → no change; catalog-missing member skipped and listed in the message; `switchModel` called after the intent is persisted (call order).
- [ ] **Step 2: Run** `bun test test/retry-hook.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: same-tier fallback via retry hook`.

---

### Task 10: Subagent wrapper

**Files:**
- Create: `src/hooks/subagent.ts`, `test/subagent.test.ts`

**Interfaces:**
- Consumes: `resolvePrecedence`, `pickRandom` (2), `readAgentDecl` (5), tiers (4).
- Produces:
  ```ts
  export type ChildReservation = { tier: string; pool: string[]; agentID: string }
  export function createReservations(): {
    add(k: { parentSessionID: string; agentID: string; promptText: string }, r: ChildReservation): void
    take(k: { parentSessionID: string; agentID: string; promptText: string }): ChildReservation | undefined  // FIFO per key
  }
  export function wrapSubagent(tool: { execute: (input: any, context: any) => Promise<any> }, d: {
    readDecl: (agentID: string) => Promise<AgentDecl | undefined>
    tiers: () => Promise<TierMap>
    available: (model: string) => Promise<boolean>
    reservations: ReturnType<typeof createReservations>
    rng: Rng
    logger: Logger
  }): void   // mutates tool.execute
  ```
  Behavior: invocation `model` present, or existing `sessionID` present → delegate unchanged. Valid nonempty tier → pick an available member, add a reservation keyed `(context.sessionID, agentID, prompt text)`, delegate with `{ ...input, model: "<provider>/<id>" }`. Undefined/empty/no tier → delegate unchanged (the overlay assigned no marker, so native resolution applies). **Child association is by key, not by tool-call id** (no supported id link exists): the child's first prompt hook calls `take` with `(session.parentID, session.agent, prompt text)`; reservations for identical keys are interchangeable (same agent, same tier, same prompt), and the binding records the child's actual session model as `current`, so a swap cannot mis-state the model. Document this in a code comment and in the README limitations.

- [ ] **Step 1: Write failing tests:** explicit `input.model` untouched; `input.sessionID` (existing child) untouched; tier agent → delegated model is a pool member and a reservation exists; two concurrent spawns of different tiers each get their own pool; undefined tier → input untouched and nothing reserved; empty pool → same; all pool members unavailable → throws a clear error before delegating; `take` is FIFO and returns `undefined` when empty.
- [ ] **Step 2: Run** `bun test test/subagent.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: per-spawn tier selection for subagents`.

---

### Task 11: Server entry wiring

**Files:**
- Modify: `src/server.ts`
- Create: `test/server.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `export default { id: "modeltier", async setup(ctx): Promise<() => Promise<void>> }`.

- [ ] **Step 1: Write failing test** with a recording fake `ctx` (hooks, transforms, storage, `event.subscribe`): `setup` registers `session.hook` for `prompt`, `retry`, `context`; `agent.transform` and `model.transform` once at setup; a second `agent.transform` registration after an `agent.updated` event with the first disposed (mirror gate4 fixture); `tool.transform` wraps `subagent`; the returned disposer removes registrations and aborts the subscription; with no tier files and a tier-bearing agent, `setup` resolves without throwing and logs a warning (Review Focus 4); logger path derives from `defaultLogPath`.
- [ ] **Step 2: Run** `bun test test/server.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement the wiring.** Build deps (`available` from `ctx.model.list()`; `tiers` from `loadTiers`; `rng: Math.random`), pre-resolve agent declarations before the synchronous transform callback, and re-register the overlay on `agent.updated` as in the gate4 fixture.
- [ ] **Step 4: Run** `bun run check` — Expected: all pass.
- [ ] **Step 5: Commit** `feat: wire server plugin`.

---

### Task 12: End-to-end acceptance with a fake provider

**Files:**
- Create: `test/e2e/fake-provider.ts`, `test/e2e/harness.ts`, `test/e2e/acceptance.e2e.ts`; add script `test:e2e` (`bun test test/e2e/*.e2e.ts`) — excluded from `bun test` by default, run in CI.

**Interfaces:**
- Produces: `startFakeProvider(): Promise<{ url: string; requests: {model: string}[]; behavior: Record<string, "ok"|"429"|"404"|"500"> ; stop(): Promise<void> }>` (OpenAI-compatible chat completions on loopback, records model IDs); `runOpencode(o: { args: string[]; prompt: string; agent?: string; home: string }): Promise<{ code: number; stdout: string; stderr: string }>`.

- [ ] **Step 1: Port isolation rules** from `validation/harness` (isolated `HOME`, `PWD`, all `XDG_*`, `OPENCODE_DB`, `OPENCODE_CONFIG_DIR`, `OPENCODE_TEST_HOME` under a fresh temp root; only the loopback fake provider; clean up processes and root).
- [ ] **Step 2: Write failing acceptance tests** against the built plugin (`bun run build` first) with a seeded random source (env override read only under `NODE_ENV=test`): (a) main agent with `modelTier: standard` → provider sees only pool members and never `modeltier/*`; (b) subagent spawn → pool member; (c) second prompt in same session → same model; (d) explicit `-m` → that model; (e) agent with both `modelTier` and `model` → tier; (f) member 1 returns 429 → provider then sees another untried member in the same turn; (g) all members fail → CLI exit non-zero, error text names the tier and models tried, no request to a model outside the tier; (h) restart the server, continue the session → same model; (i) undefined tier → native model used, warning in the log file; (j) project tier replaces global; empty project tier does not fall back to global; (k) config edit between sessions → old session keeps snapshot.
- [ ] **Step 3: Run** `bun run build && bun run test:e2e` — Expected: FAIL first, then fix wiring bugs found. Treat each e2e failure as a bug in the owning task's code, with a unit test added there.
- [ ] **Step 4: Run** `bun run build && bun run test:e2e` — Expected: PASS; `bun run check` passes.
- [ ] **Step 5: Commit** `test: end-to-end acceptance with fake provider`.

---

### Task 13: Docs and release readiness

**Files:**
- Create: `README.md`, `CONTRIBUTING.md` (brief), `CHANGELOG.md` (release-please managed)
- Modify: `package.json` (description, keywords, repository, `files`), CI workflow (add e2e job)

- [ ] **Step 1:** README: what it is; install (`plugin` entry in OpenCode config); tier file examples (global and project); `modelTier` in Markdown and JSONC agent definitions; precedence; fallback behavior and triggers; log file location. A **Known limitations** section copied from spec §7, including the key-based child association from Task 10 and the marker-model outcome (A/B) from Task 7.
- [ ] **Step 2: Write failing test** in `test/package.test.ts`: README contains headings `Known limitations`, `Tier files`, `modelTier`; `files` lists `server.js` and `dist/`; `npm pack --dry-run` file list contains only `dist/`, `server.js`, `README.md`, `LICENSE`, `package.json`.
- [ ] **Step 3: Run** `bun test test/package.test.ts` — Expected: FAIL, then PASS after the docs exist.
- [ ] **Step 4: Run** `bun run check && bun run build && bun run test:e2e` — Expected: all pass.
- [ ] **Step 5: Commit** `docs: readme, limitations and release config`.

---

## Self-review notes

- **Spec coverage:** §3 in-scope rows map to Tasks 2–11; §4 behaviors (undefined tier → native + log, fallback triggers, partial output via native continuation, pool warning, silent fallback, exhaustion error) → Tasks 3, 4, 7, 9; §5 approach → Tasks 7–11; §6 config → Tasks 4–5; §7 limitations → Task 13; §8 acceptance → Task 12; §11 resolutions → Tasks 6, 9, 10, 11.
- **Open verification inside tasks (not decisions deferred):** marker provider namespace (Task 7 step 1, two branches defined), real retry-error shape (Task 3 step 1), exhaustion message channel (Task 9, resolved in Task 12), agent-file discovery paths (Task 5).
- **Type consistency:** `ModelRef`, `Binding`, `BindingStore`, `TierMap`, `Logger`, `Rng`, `ChildReservation` are each defined once (Tasks 2, 6, 4, 4, 2, 10) and consumed by name.
