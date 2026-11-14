# ModelTier `/modeltier` Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A read-only native TUI page `/modeltier` showing per-tier, per-model Times selected / Failed calls / Completed calls from local append-only journals, without ever affecting routing.

**Architecture:** A server-side collector and enqueue-only `JournalWriter` record host facts and routing decisions into one JSONL file per plugin instance. A server RPC (`./rpc`) aggregates journals on demand; a TUI entrypoint (`./tui`) renders the page. Exact attempt/selection/request-kind identity comes from a single `CorrelationAdapter` whose contents are decided by Phase 1 STOP gates, not by this plan.

**Tech Stack:** Bun + TypeScript (ESM), `@opencode/plugin` 2.1.4 (`./tui`, `./rpc`, server hooks), Biome, `bun test`. Prefer host-provided TUI dependencies; E1 must verify resolution/build support before any dependency change is proposed.

**Spec:** `docs/superpowers/specs/2026-10-27-modeltier-dashboard-design.md` (status: Approved for planning, technical gates pending). Also `docs/superpowers/specs/2026-10-26-modeltier-mvp-design.md`.

**Plan status:** Planning only. No gate has been run; nothing here claims a runtime result. Tasks 1-5 are executable now (Phase 1). Tasks 6-10 are **CONTRACT-CONDITIONAL**: do not start them until Task 5 records gate evidence that the user has reviewed. Any contract revision found later requires plan review before proceeding.

## Global Constraints

- Runner: preserve the repo's existing `bun` / `bun run` scripts. No dependency installation or lockfile change is authorized by this planning document; request authorization if E1 needs either.
- Pinned host: `@opencode/plugin` and `@opencode/client` **2.1.4**; host `PINNED_HOST_VERSION = "2.1.4"` (`test/e2e/harness.ts`). Gate and e2e runs use the host installed by `bun scripts/install-host.ts <empty-dir>` (last stdout line = binary) exported as `MODELTIER_E2E_OPENCODE`; never the global `opencode`. Probe evidence from 2.2.0 proves nothing for 2.1.4 (R1).
- Loopback fake provider only (`test/e2e/fake-provider.ts`); no real provider calls, no credentials.
- Routing is untouched: no binding schema change, no `statsSeq`, no new routing-state writes. Statistics code never awaits I/O inside a hook, never throws into a hook, never alters `event.decision`.
- No heuristic matching: no pairing by time, recency, or `(sessionID, model)` guess. Unknown stays `unknown` and is excluded with a warning.
- No automatic downgrade: if the native TUI page cannot be delivered, STOP and return to the user (no flat dialog).
- Counters: Times selected / Failed calls / Completed calls, primary agent-loop requests only; cancel counts as neither; title and compaction excluded; zero rows shown.
- Privacy: journal directory `0700`, files `0600`; never store prompts, responses, tool data, error text, headers, URLs, credentials; error reduced to charset-limited `type` token + integer status; string fields length-limited; pre-existing group/world-writable directory disables the writer.
- Journal: `<state>/opencode/modeltier/stats/v1/*.jsonl` (state base as in `defaultLogPath` in `src/log.ts`), records versioned `v:1`, `at` informational only, one file per plugin instance, project identity on every record. No rotation, reset, retention or off switch.
- Reads: bounded streaming, per-file byte cutoff captured at that file's scan start (not a global atomic snapshot); dedupe memory unbounded and disclosed in footer.
- Existing `modeltier.log` is diagnostic; the journal is separate. Preserve the uncommitted `logSelection` calls in `src/hooks/prompt.ts` and all other uncommitted user changes; add stats enqueue beside them, never replace.
- RPC input is exactly `{ scope: "global" | "project"; sessionID?: string }`; no path or project input; project resolved host-side.
- Exports: add `./tui` and `./rpc` to `package.json` `exports`, `scripts/build.ts` entrypoints, `scripts/check-pack.ts` allowed/required files.
- Commits: never run `git add`/`git commit` without explicit user authorization. Each task ends with a review checkpoint only.
- Verification commands (from `package.json`): `bun test <file>`, `bun run typecheck`, `bun run lint`, `bun run build`, `bun run check:pack`, `bun run check`, `bun run test:e2e`. Format only files changed for this feature (`bunx --no-install biome format --write <explicit-files>`); do not run the repo-wide writing formatter over unrelated user changes.

## Review Focus

Inputs/conditions the spec implies that no single task's headline tests cover; each has a pinned test in the named task.

1. Journal directory exists but is a symlink or owned by another user: writer must disable, not follow (Task 6 test `refuses symlinked journal dir`).
2. Same `sid` in two projects/worktrees, and a session whose project identity cannot be resolved: records carry identity or `unknown` project; project scope excludes `unknown` with a warning (Task 4, Task 9 `project scope excludes unknown`).
3. Journal file larger than the scan cutoff because it grew during the scan: bytes past cutoff ignored, no torn-line warning (Task 7 `growth after cutoff is ignored`).
4. Clock skew / identical `at`: no ordering or dedupe depends on `at` (Task 7 `shuffled at values yield same counts`).
5. TUI opened with no session (home route) or a session id the host no longer knows: counts still render, with no highlight and an explicit note (Task 10 `no-session route renders without highlight`; Task 9 `unknown sessionID preserves counts with unavailable note`).

---

## File Map

| File | Responsibility |
| --- | --- |
| `test/e2e/gates/support.ts` (create) | Pinned-host workspace factory for gates, evidence writer, `assertPinnedHost` |
| `test/e2e/gates/gate-plugin.js` (create) | Throwaway server+recording plugin copied into gate workspaces (records hook input shapes and host events; values redacted) |
| `test/e2e/gates/e1-tui-rpc.e2e.ts`, `e2-kind.e2e.ts`, `e3-identity.e2e.ts`, `e4-project.e2e.ts` (create) | STOP-gate tests |
| `src/stats/correlation.ts` (create, Task 5) | `CorrelationAdapter`, opaque key types, validators; body filled only from gate evidence |
| `src/stats/records.ts` (create) | Record types, `v:1` validators, sanitizers (error token, length limits) |
| `src/stats/journal.ts` (create) | `JournalWriter`: bounded async queue, 0700/0600, safety checks, `gap` records |
| `src/stats/reader.ts` (create) | Streaming scan, per-file cutoff, dedupe, health warnings |
| `src/stats/aggregate.ts` (create) | Pure counter state machine: records -> per `(tier, model)` counts |
| `src/stats/collector.ts` (create) | Host-event subscription, producers for `sel`/`base`/`fix`/`exh`, non-interference wrapper |
| `src/rpc.ts` (create) | `./rpc` entry: registers `snapshot`, validates input, resolves project/session host-side |
| `src/tui.tsx` or `src/tui.ts` (create) | `./tui` entry: `/modeltier` slash command, page, keys, states |
| `src/hooks/prompt.ts`, `src/hooks/retry.ts`, `src/server.ts` (modify) | Enqueue calls beside existing `logSelection`/`fallback`/`exhausted` logs; wire collector |
| `scripts/build.ts`, `package.json`, `scripts/check-pack.ts` (modify) | Multi-entry build, exports, pack allow-list |
| `test/stats/*.test.ts`, `test/e2e/dashboard.e2e.ts` (create) | Unit and acceptance tests |

---

# Phase 1: STOP gates (executable now)

Every gate task produces evidence under the run root and a committed-later summary in the "Gate Evidence" section at the bottom of this plan (filled by the executor). A gate test that cannot pass is a **STOP**: report evidence to the user; do not weaken the assertion, add a heuristic, or continue to Task 6.

### Task 1: Pinned host bootstrap and E1 TUI/RPC packaging gate

**Files:**
- Create: `test/e2e/gates/support.ts`, `test/e2e/gates/gate-plugin.js`, `test/e2e/gates/e1-tui-rpc.e2e.ts`, `src/rpc.ts` (gate stub), `src/tui.tsx` (gate stub)
- Modify: `scripts/build.ts` (entrypoints `src/server.ts`, `src/rpc.ts`, `src/tui.tsx` -> `dist/server.js`, `dist/rpc.js`, `dist/tui.js`), `package.json` (`./tui`, `./rpc` exports; no new dependencies, `@opentui/*` and `solid-js` stay externals provided by the host), `scripts/check-pack.ts` (allow/require `dist/rpc.js`, `dist/tui.js`), `test/package.test.ts` (expect new exports)
- Test: `test/e2e/gates/e1-tui-rpc.e2e.ts`, `test/package.test.ts`

**Interfaces:**
- Consumes: `createWorkspace`, `resolveHost`, `Workspace` (`test/e2e/harness.ts`); `Host.resolve({directory,name}): Entrypoints{server?,tui?,rpc?}` and `Plugin.define({id,setup(ctx)})` from `@opencode/plugin/tui` (declared); `ctx.rpc.register(definition, handlers)` (declared in `promise/plugin.d.ts`); `ctx.ui.router.register(page)`, `commands` with `slash: {name}` (declared in `tui/context.d.ts`).
- Produces: `assertPinnedHost(ws: Workspace): void` (throws unless `host.version === "2.1.4"` and `host.bin === process.env.MODELTIER_E2E_OPENCODE`); `openGateWorkspace(name: string, o?: {tarball?: boolean}): Promise<Workspace>`; `writeEvidence(gate: "E1"|"E2"|"E3"|"E4", name: string, data: unknown): void` writing `<run root>/gate-evidence/<gate>-<name>.json` (raw values redacted: keep keys, types, ids only); `export const SNAPSHOT_PROBE_NAME = "modeltier.probe"` used only by the E1 stub RPC.

- [ ] **Step 1: Write failing package/build tests.** In `test/package.test.ts` add `exports contains ./server, ./tui and ./rpc` asserting `pkg.exports["./tui"] === "./dist/tui.js"` and `pkg.exports["./rpc"] === "./dist/rpc.js"`; in `test/e2e-build.test.ts` neighbor (or `test/package.test.ts`) add `build emits server.js, rpc.js, tui.js` with `MODELTIER_BUILD_OUTDIR` set to a temp dir.
- [ ] **Bootstrap prerequisite:** reuse an already verified pinned binary when available. Otherwise request permission for the registry download, create an empty directory under the approved temp root, run `bun scripts/install-host.ts <that-directory>`, capture its last stdout line as `MODELTIER_E2E_OPENCODE`, and verify `"$MODELTIER_E2E_OPENCODE" --version` is `2.1.4` before Step 5. Do not use the global host. Manual TUI evidence must launch this exact binary with the isolated workspace HOME/XDG/config environment from the gate factory.
- [ ] **Step 2: Run** `bun test test/package.test.ts test/e2e-build.test.ts`. Expected: FAIL (missing exports / files).
- [ ] **Step 3: Implement** the build/exports/pack-list changes and the two stubs (`src/rpc.ts` registers one method `modeltier.probe` returning `{ ok: true, projectDirectory?: string }`; `src/tui.tsx` registers one page and one command `{ name: "modeltier.open", slash: { name: "modeltier" }, palette }` that navigates to it and renders the route's session id and an RPC reply). Keep the bundle externals list plus `@opencode/plugin/*`, `@opentui/*`, `solid-js`.
- [ ] **Step 4: Run** the same command plus `bun run build && bun run check:pack`. Expected: PASS; pack list contains the three dist files.
- [ ] **Step 5: Write the E1 gate test** `e1-tui-rpc.e2e.ts` (skipped with a clear message unless `MODELTIER_E2E_OPENCODE` is set). Assertions, each in its own `test`:
  - `host is the pinned 2.1.4 binary from install-host` -> `assertPinnedHost(ws)`.
  - `packed tarball resolves server, tui and rpc entrypoints` -> `npm pack` output extracted to an empty dir, then `Host.resolve` (run inside the workspace's host runtime or via the host's plugin-loading log) reports all three non-undefined.
  - `rpc probe is reachable from the packed plugin` -> call `modeltier.probe` through the host API (`ws.api`) and expect `{ ok: true }`.
  - `tui page opens from /modeltier and shows the route session id` -> launch the pinned host TUI in a pty inside the isolated workspace (fake provider, no credentials), create a session, send `/modeltier`, expect the screen text to contain the expanded page title and the session id read from the route; expect `q`/`esc` to return to the session. If the pinned TUI cannot be driven by `bun test`, record the exact launch command and run it by hand with the screen captured as evidence; the assertion set is unchanged.
  - `project is resolved host-side` -> the RPC reply reports the workspace project directory without it being sent as input.
- [ ] **Step 6: Run** `bun run build && MODELTIER_E2E_OPENCODE=<binary from install-host> bun test --timeout 120000 ./test/e2e/gates/e1-tui-rpc.e2e.ts`. Expected: PASS = E1 passed. Any failure (entrypoints not discovered from an installed package, page not rendering, no route session id, RPC unreachable) = **STOP E1**; the evidence file states which.
- [ ] **Step 7: Checkpoint.** Review diff; commit only if the user authorizes.

### Task 2: E2 exact request-kind classification gate

**Files:**
- Create: `test/e2e/gates/e2-kind.e2e.ts`; extend `gate-plugin.js` (record, per hook invocation: hook name, ordinal, runtime key paths and types of the input, `kind` where present)
- Test: `test/e2e/gates/e2-kind.e2e.ts`

**Interfaces:**
- Consumes: Task 1 `openGateWorkspace`, `writeEvidence`; fake provider failure scripting (`test/e2e/fake-provider.ts`; inspect its API before use).
- Produces: `type RequestKind = "primary" | "auxiliary" | "unknown"`; candidate contract text in evidence naming the exact field(s) shared by the retry hook input and `model.request`/`http.*` input (or the proof of unambiguity), consumed by Task 5 as `CorrelationAdapter.requestKindForRetry`.

- [ ] **Step 1: Discovery test** `retry hook runtime input shape is recorded` -> run a single primary 429; write the recursive key/type shape of `session.retry`, `model.request`, `http.request`, `http.response` inputs to evidence. Expected FAIL/skip until the plugin records shapes; then PASS (it only records).
- [ ] **Step 2: Write the classification tests** (candidate rule is whatever the discovery shows; if no shared field exists, the only allowed rule is "exactly one request of any kind outstanding for this session and model", proven by hook ordering):
  - `single primary failure classifies primary`
  - `compaction failure classifies auxiliary` (and the plugin's fallback pick is the one the adapter would exclude; routing behavior unchanged, compare chosen models with a run where the recording is off)
  - `title failure is excluded` (record its auxiliary kind at the request hooks; if no retry hook occurs, assert no fallback or failed-call record is invented)
  - `primary failure with title in flight classifies exactly` (concurrent title and primary on the same model; both orders)
  - `auxiliary fallback does not change routing` -> sequence of `switchModel` targets identical with and without the recorder
  - `ambiguous situation yields unknown, never a guess` (two outstanding same-model requests without a discriminating exact key must yield `unknown`; an evidenced exact key may disambiguate them)
- [ ] **Step 3: Run** `MODELTIER_E2E_OPENCODE=<bin> bun test --timeout 120000 ./test/e2e/gates/e2-kind.e2e.ts`. Expected: PASS = E2 passed with a stated contract. If the declared types are right (no shared id) and the unambiguity rule cannot classify the ordinary supported scenarios exactly = **STOP E2**.
- [ ] **Step 4: Checkpoint.** Review diff; commit only if authorized.

### Task 3: E3 exact attempt and selection identity gate

**Files:**
- Create: `test/e2e/gates/e3-identity.e2e.ts`; extend `gate-plugin.js` to log raw ids/ordinals (not content) seen by `session.retry`, `session.prompt`, and every host event (`durable.seq`, `assistantMessageID`, execution/step ids)
- Test: `test/e2e/gates/e3-identity.e2e.ts`

**Interfaces:**
- Consumes: Task 1 support; `Binding` (`src/binding.ts`, read-only); host events `session.step.started|ended|failed`, `session.retry.scheduled`, `session.execution.failed`, `session.model.selected`.
- Produces: candidate functions, exact signatures fixed only by this task's evidence, shaped as in Task 5: `attemptKeyFromRetryHook(e): AttemptKey | undefined` and `attemptKeyFromHostEvent(ev): AttemptKey | undefined`, plus `selectionKeyForFallback(...)`. The test file contains the candidate implementations inline until Task 5 promotes them.

- [ ] **Step 1: Discovery test** `list hook-side and event-side identifiers` -> for one normal run, one retry run and one exhaustion run, write to evidence every identifier-like field available on each side with its runtime values (ids/ordinals only).
- [ ] **Step 2: Write the identity tests** against a candidate key built only from those fields (no time, no recency, no global `retry.attempt`):
  - `retry attempt key equal on hook and event side` (hook keys for non-exhausted attempts equal host failure/retry keys in a 3-model fallback; the final hook-only exhausted attempt is asserted separately)
  - `exhausted final attempt has a hook-side key and no event-side key` and is distinct from every earlier attempt key
  - `keys differ for same model across two prompts` (guard against the `tried`-reset collision: prompt 1 `m-c` fails then restore; prompt 2 `m-c` fails again; `sid+createdAt+tried.length` would collide, new keys must not)
  - `repeated failure and fallback across three prompts yields distinct selection keys`
  - `duplicate observation shares a key` (two plugin copies; pending-switch replay on the retry hook after `switchModel` failed once)
  - `selection key is stable across reordered event delivery` (`session.model.selected` before `step.started`)
- [ ] **Step 3: Run** `MODELTIER_E2E_OPENCODE=<bin> bun test --timeout 120000 ./test/e2e/gates/e3-identity.e2e.ts`. Expected: PASS = E3 passed. Any case needing time/recency/guessing, or no execution/message anchor on the hook side = **STOP E3** and revisit design §5.2/§5.5 with the user. Do not invent an id format; the passing candidate's field list is the format.
- [ ] **Step 4: Checkpoint.** Review diff; commit only if authorized.

### Task 4: E4 project identity gate

**Files:**
- Create: `test/e2e/gates/e4-project.e2e.ts`
- Test: same

**Interfaces:**
- Consumes: Task 1 support; server `ctx.location` and `ctx.project`-like fields (read the runtime shape; record only canonical path and `Project.ID`); git worktree creation inside the gate run root.
- Produces: `projectIdentityOf(ctx): { key: string; id?: string } | "unknown"` candidate (finalized in Task 5 as part of the adapter); evidence for plugin-instance-to-project cardinality.

- [ ] **Step 1: Write tests:** `two projects get different identities`; `worktree pair resolves to documented identity (same project vs distinct worktree) and the choice is recorded`; `one plugin instance serves how many projects is recorded`; `rpc snapshot call from project A never returns project B scope` (use the Task 1 probe RPC returning the host-side identity).
- [ ] **Step 2: Run** `MODELTIER_E2E_OPENCODE=<bin> bun test --timeout 120000 ./test/e2e/gates/e4-project.e2e.ts`. Expected: PASS = E4 passed. If identity is unavailable, ambiguous between worktrees, or RPC reaches the wrong project = **STOP E4**.
- [ ] **Step 3: Checkpoint.** Review diff; commit only if authorized.

### Task 5: Gate review and correlation adapter contract (STOP point)

**Files:**
- Create: `src/stats/correlation.ts`, `test/stats/correlation.test.ts`
- Modify: this plan, "Gate Evidence" section at the bottom

**Interfaces:**
- Produces (types fixed now; bodies from gate evidence only):

```ts
export type AttemptKey = string & { readonly __brand: "AttemptKey" }
export type SelectionKey = string & { readonly __brand: "SelectionKey" }
export type RequestKind = "primary" | "auxiliary" | "unknown"
// Use the installed schema types for RetryHookInput and HostEvent; name their exact
// import paths in the reviewed E3 evidence. Do not invent extra host fields.
export type SessionAnchor = { seq: number } // exact fixed-transition boundary proved by E3
export const KEY_PATTERN: RegExp // /^[A-Za-z0-9:._-]{1,200}$/ validated, opaque to every consumer
export function asAttemptKey(raw: string): AttemptKey | undefined
export function asSelectionKey(raw: string): SelectionKey | undefined
export interface CorrelationAdapter {
  requestKindForRetry(e: RetryHookInput): RequestKind
  attemptKeyFromRetryHook(e: RetryHookInput): AttemptKey | undefined
  attemptKeyFromHostEvent(ev: HostEvent): AttemptKey | undefined
  selectionKeyInitial(a: { sessionID: string; binding: Binding }): SelectionKey | undefined
  selectionKeyFallback(a: { retry: RetryHookInput; from: string; to: string }): SelectionKey | undefined
  project(ctx: unknown): ProjectIdentity | "unknown"
}
export type ProjectIdentity = { key: string; id?: string }
```

- [ ] **Step 1: Present Task 1-4 evidence to the user** (field names, shapes, scenario results, pass/STOP per gate). **Wait for explicit review.** If any gate is STOP: stop here and return to the user; Tasks 6-10 do not run.
- [ ] **Step 2: Write failing tests** `test/stats/correlation.test.ts`: `asAttemptKey rejects empty, >200 chars, whitespace, non-charset`; `adapter returns undefined (never throws) on missing fields`; `fallback keys differ for same model in two prompts`; `hook and event keys equal for a recorded fixture` (fixtures are the redacted gate evidence).
- [ ] **Step 3: Run** `bun test test/stats/correlation.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement** `src/stats/correlation.ts` by promoting the Task 2-4 gate candidates, exactly as the evidence validated them. If any `CorrelationAdapter` member cannot be filled from evidence, STOP.
- [ ] **Step 5: Run** the same test plus `bun run typecheck`. Expected: PASS.
- [ ] **Step 6: Update this plan**: write the validated key field lists and exact host type imports into "Gate Evidence"; prove the manual-override sequence anchor too. Specify state observation/subscription inputs required by the adapter (including request hooks); its methods cannot infer context from a retry payload lacking it. Mark Tasks 6-10 `CONTRACT CONFIRMED` only once every record has its required evidence-backed attribution/ordering fields; otherwise list required revisions for plan review. Checkpoint: review diff; commit only if authorized.

---

# Phase 2: CONTRACT-CONDITIONAL tasks

Start only after Task 5 shows all gates passed and the user reviewed. Each uses `AttemptKey`, `SelectionKey`, `CorrelationAdapter` as opaque; none assumes a key format. A revision to any signature below needs plan review first.

### Task 6: Records and `JournalWriter`

**Files:**
- Create: `src/stats/records.ts`, `src/stats/journal.ts`; Test: `test/stats/records.test.ts`, `test/stats/journal.test.ts`

**Interfaces:**
- Consumes: `AttemptKey`, `SelectionKey`, `ProjectIdentity` (Task 5); `Logger` (`src/log.ts`).
- Produces:

```ts
export type StatRecord =
  | { v: 1; t: "hdr"; instance: string; host: string; plugin: string; at: number }
  | { v: 1; t: "sel"; id: SelectionKey; project: ProjectIdentity | "unknown"; sid: string; src: "marker" | "reservation" | "fallback"; tier: string; model: string; pool?: string[]; rk?: "primary" | "auxiliary" | "unknown"; at: number }
  | { v: 1; t: "base"; id: string; project: ProjectIdentity | "unknown"; sid: string; tier: string; pool: string[]; current: string; createdAt: number; at: number }
  | { v: 1; t: "fix"; id: string; project: ProjectIdentity | "unknown"; sid: string; anchor: SessionAnchor; model: string; at: number }
  | { v: 1; t: "exh"; key: AttemptKey; project: ProjectIdentity | "unknown"; sid: string; tier: string; model: string; rk: RequestKind; errType: string; status?: number; at: number }
  | { v: 1; t: "ev"; eid: string; project: ProjectIdentity | "unknown"; sid: string; seq: number; mid?: string; k: "started" | "ended" | "failed" | "retry"; model?: string; finish?: string; errType?: string; status?: number; key?: AttemptKey; at: number }
  | { v: 1; t: "gap"; dropped: number; at: number }
export function sanitizeErrorType(raw: unknown): string // [a-z0-9_.-]{1,40} else "unknown"
export function parseRecord(line: string): { ok: true; rec: StatRecord } | { ok: false; reason: "corrupt" | "newer-version" }
export interface JournalWriter {
  enqueue(rec: StatRecord): void // sync, never throws, no I/O awaited by caller
  readonly disabled: boolean
  close(): Promise<void>
}
export function createJournalWriter(o: { dir: string; instance: string; maxQueue: number; logger: Logger; fs?: JournalFs }): JournalWriter
```

`JournalFs` is an injectable `Pick<typeof import("node:fs/promises"), "mkdir" | "lstat" | "open">`; retain a single private file handle per writer and exercise append/close errors through that handle. Default queue bound: 1,024 records; line limit: 16 KiB; string limit: 256 characters. Oversized records are rejected with a warning, never silently truncated into different identities. Disposal closes with a bounded 1-second wait; queued loss on forced exit is disclosed, not claimed crash-proof.

(`sid/model/project` fields are length-limited in `parseRecord` and the writer. The `base`/`fix` ids are not gate-dependent because they embed no attempt identity; `sel.id` is a `SelectionKey` from the adapter.)

- [ ] **Step 1: Write failing tests** `test/stats/journal.test.ts`: `creates dir 0700 and file 0600`; `refuses symlinked journal dir`; `disables writer when dir is group/world-writable and warns`; `enqueue returns synchronously and never throws on fs failure`; `queue full drops, logs warn, next record is gap with dropped count`; `canary strings in error text, url, headers never reach the file`; `sanitizeErrorType maps "Bad Value!" to "unknown"`; `one file per instance, name contains instance id`. `records.test.ts`: `parseRecord classifies corrupt vs newer v`.
- [ ] **Step 2: Run** `bun test test/stats`. Expected: FAIL.
- [ ] **Step 3: Implement** both files. Approach: in-memory FIFO flushed by one scheduled `appendFile` chain; permissions via `mkdir(mode)` + `lstat` check; `JournalFs` injectable for failure tests.
- [ ] **Step 4: Run** `bun test test/stats && bun run typecheck && bun run lint`. Expected: PASS.
- [ ] **Step 5: Checkpoint.** Review diff; commit only if authorized.

### Task 7: Reader and counter aggregation (per-model matrix)

**Files:**
- Create: `src/stats/reader.ts`, `src/stats/aggregate.ts`; Test: `test/stats/aggregate.test.ts`, `test/stats/reader.test.ts`, fixtures built in-test

**Interfaces:**
- Consumes: `StatRecord`, `parseRecord` (Task 6).
- Produces:

```ts
export type RowKey = `${string}\u0000${string}` // tier, model
export type Counts = { selected: number; failed: number; completed: number }
export type Health = { complete: boolean; files: number; bytes: number; records: number; ms: number; tornTails: number; corruptLines: number; duplicates: number; orphans: number; unresolved: number; unclassified: number; warnings: string[] }
export type Aggregate = { rows: Map<RowKey, Counts>; sessions: Map<string, SessionCtx>; trackingSince?: number; health: Health }
export type SessionCtx = { tier: string; pool: string[]; fixed: boolean; project: ProjectIdentity | "unknown" }
export type StatsScope = { kind: "global" } | { kind: "project"; project: ProjectIdentity }
export function scanJournals(o: { dir: string; scope: StatsScope }): Promise<Aggregate>
export function foldRecords(recs: Iterable<StatRecord>, scope: StatsScope): Aggregate // pure, order-independent per session by seq
```

- [ ] **Step 1: Write failing tests** (all assert per-model counts, never totals; model names `m-a`..`m-e`, counts as `selected/failed/completed`):
  - `marker pick completes: m-c 1/0/1`
  - `fallback with reordered events: m-c 1/1/0, m-b 1/0/1` (scenario 2, events shuffled)
  - `pool exhausted counts each failure once: m-d,m-c,m-b 1/1/0 each; exh not double counted with ev`
  - `cancel: pick counted, failed 0 completed 0`
  - `tool turn then continuation on m-a: completed 2`
  - `failure after HTTP 200 (ev failed after started with status 200) counts failed, not completed`
  - `compaction/title pick (rk auxiliary) excluded; later primary completes on m-b`
  - `unknown rk excluded with unclassified warning`
  - `pending restore does not increment selected`
  - `subagent reservation counts under its own tier`
  - `repeated failure and fallback across three prompts keeps per-prompt counts`
  - `base record: existing session accrues completed +1, selected unchanged`
  - `manual override outside pool excluded; in-pool override after fix record excluded (ordering by key/seq, not at)`
  - `same model in two tiers gets separate rows`
  - `duplicate events across two instances counted once`; `conflicting content for one id warns`
  - `removed model with history and foreign-project model appear in rows but flagged historical` (flagging done in Task 9)
  - reader: `torn last line counted as tornTail, not warning`; `corrupt middle line marks incomplete with file+line`; `newer v marks incomplete`; `vanished file marks incomplete`; `missing dir returns empty aggregate with complete=true and no trackingSince`; `unreadable dir rejects`; `growth after cutoff is ignored`; `shuffled at values yield same counts`; `each file scanned only to its own captured size`.
- [ ] **Step 2: Run** `bun test test/stats/aggregate.test.ts test/stats/reader.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** State machine keyed per session on `seq` order and `mid`; attempt model from `started`; failure/exhaustion deduped via `AttemptKey`; line streaming with bounded buffer (read chunks up to cutoff).
- [ ] **Step 4: Run** same command + `bun run typecheck`. Expected: PASS.
- [ ] **Step 5: Checkpoint.** Review diff; commit only if authorized.

### Task 8: Collector and producers (non-interference)

**Files:**
- Create: `src/stats/collector.ts`; Modify: `src/hooks/prompt.ts` (beside existing `logSelection` call sites at marker and reservation paths; `base` on keep/restore; `fix` on manual override), `src/hooks/retry.ts` (beside `fallback` and `exhausted` logs), `src/server.ts` (construct writer + collector, subscribe host events, pass `stats` into hook deps); Test: `test/stats/collector.test.ts`, extend `test/prompt-hook.test.ts`, `test/retry-hook.test.ts`

**Interfaces:**
- Consumes: `JournalWriter`, `CorrelationAdapter`, `BindingStore`, `Logger`.
- Produces:

```ts
export interface StatsSink {
  initialPick(a: { sessionID: string; src: "marker" | "reservation"; tier: string; model: string; pool: string[]; binding: Binding }): void
  fallbackPick(a: { retry: RetryHookInput; tier: string; from: string; to: string }): void
  exhausted(a: { retry: RetryHookInput; tier: string }): void
  baseSeen(a: { sessionID: string; binding: Binding }): void
  fixed(a: { sessionID: string; model: string; anchor: SessionAnchor }): void
  hostEvent(ev: HostEvent): void
}
export function createStatsSink(o: { writer: JournalWriter; adapter: CorrelationAdapter; logger: Logger; resolveProject(sessionID: string): ProjectIdentity | "unknown" }): StatsSink
export const noopStats: StatsSink
```

Every method is synchronous, wraps its body in try/catch, and never touches `event.decision`.

- [ ] **Step 1: Write failing tests:** `sink methods never throw when adapter throws`; `sink methods never throw when writer throws`; `routing outcome identical with noop, failing and queue-full sink` (run prompt and retry hooks over scripted scenarios; compare resulting bindings, switch calls, decisions); `marker pick records sel after switchModel, not on switch failure`; `reservation pick records after claim.commit`; `fallback pick recorded after switch acknowledged`; `exhaustion records exh once`; `unknown request kind sets rk unknown`; `collector ignores events for sessions with no sel/base/tier binding and caches that`; `existing logSelection calls still emit exactly once`.
- [ ] **Step 2: Run** `bun test test/stats/collector.test.ts test/prompt-hook.test.ts test/retry-hook.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the sink and wire it with optional deps (default `noopStats`) so existing tests keep passing unchanged.
- [ ] **Step 4: Run** `bun test && bun run typecheck && bun run lint`. Expected: PASS.
- [ ] **Step 5: Checkpoint.** Review diff; commit only if authorized.

### Task 9: RPC snapshot service

**Files:**
- Replace the gate stub: `src/rpc.ts`; Create: `src/stats/snapshot.ts`; Test: `test/stats/snapshot.test.ts`, `test/rpc.test.ts`

**Interfaces:**
- Consumes: `scanJournals`, `loadTiers` (`src/config/tiers.ts`), `BindingStore`, host session lookup (from Task 1 evidence), `CorrelationAdapter.project`.
- Produces:

```ts
export type SnapshotInput = { scope: "global" | "project"; sessionID?: string }
export type Snapshot = {
  scope: "global" | "project"
  tiers: { name: string; rows: { model: string; counts: Counts }[] }[]
  historical: { tier: string; model: string; counts: Counts }[]
   current?: { tier: string; model: string; switchPending: boolean } | { note: "fixed" | "unmanaged" | "unavailable" }
  trackingSince?: number
  health: Health
  tierConfigWarning?: string
}
export function buildSnapshot(o: { input: SnapshotInput; agg: Aggregate; tiers: TierMap | { error: string }; session?: { model: string; binding?: Binding } }): Snapshot
export function validateSnapshotInput(raw: unknown): SnapshotInput // throws typed RPC error on extra keys, bad scope, non-string sessionID
```

- [ ] **Step 1: Write failing tests:** `all configured tiers and zero rows present in config order`; `same model in two tiers separate rows`; `removed model and foreign-project model land in historical`; `invalid tier file yields warning plus historical only`; `current highlights actual session model, not binding.current`; `binding ahead of host sets switchPending`; `duplicate model in two tiers: binding tier decides`; `fixed and unmanaged sessions give a note, no highlight`; `validateSnapshotInput rejects path/project/extra keys`; `unknown sessionID preserves counts with unavailable note`; `project scope excludes unknown with warning`; `directory unreadable is an RPC error, not empty`; `empty dir yields trackingSince undefined`.
- [ ] **Step 2: Run** `bun test test/stats/snapshot.test.ts test/rpc.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `buildSnapshot` (pure), `validateSnapshotInput`, and register `snapshot` in `src/rpc.ts` via `ctx.rpc.register`, resolving project and session host-side; read-only (no binding writes).
- [ ] **Step 4: Run** same + `bun run typecheck && bun run build`. Expected: PASS.
- [ ] **Step 5: Checkpoint.** Review diff; commit only if authorized.

### Task 10: TUI page, packaging and full acceptance

**Files:**
- Replace the gate stub: `src/tui.tsx`; Create: `test/tui-model.test.ts` (pure view-model), `test/e2e/dashboard.e2e.ts`; Modify: `scripts/check-pack.ts`, `README.md` (tracking policy, privacy, cost caveats; no verification claim beyond what ran), `CHANGELOG.md`

**Interfaces:**
- Consumes: `Snapshot`, `SnapshotInput` (Task 9); `ctx.rpc` client call, `ctx.ui.router`, `ctx.keymap` (declared).
- Produces: `export function viewModel(s: Snapshot | { loading: true } | { error: string }, ui: { scope: "global" | "project"; width: number }): PageLines` (pure; arrow plus inverse marker on current row; dim zero rows; legend, keys `g r q esc`, banner, footer files/bytes/records/ms); `PageLines = { text: string; style: "normal" | "dim" | "inverse" | "warn" }[]`.

- [ ] **Step 1: Write failing view-model tests:** `current row has arrow marker and inverse style (not color alone)`; `zero rows are dim but present`; `loading, empty-no-data and rpc-error states never render zeros`; `empty state says tracking starts at install`; `incomplete health shows warning banner and may-under-count text`; `footer shows files bytes records ms`; `no-session route renders without highlight`; `scope label global vs current project`.
- [ ] **Step 2: Run** `bun test test/tui-model.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `viewModel` and the page: command `{ name: "modeltier", slash: { name: "modeltier" }, palette }` captures the current route session id at invocation, refresh resends it; keys `g` toggles scope, `r` refreshes, `q`/`esc` close, scrolling; never touches prompt submit.
- [ ] **Step 4: Write acceptance e2e** `test/e2e/dashboard.e2e.ts` on the pinned host, fake provider; scenarios 1-15 of the design §10 as separate tests with per-model expectations, plus: `abort`, `tool turn`, `failure after 200`, `pending restore`, `subagent reservation`, `repeat failure across multiple prompts`, `existing session accrues via base record`, `manual override in pool excluded`, `two plugin copies count once`, `stats write failure leaves routing identical`, `world-writable journal dir disables writer`, `tarball install exposes ./tui and ./rpc`.
- [ ] **Step 5: Run** the formatter only on this feature's explicit changed files, then `bun run check && bun run build && bun run check:pack`. Run `MODELTIER_E2E_OPENCODE=<bin> bun run test:e2e` **and** `MODELTIER_E2E_OPENCODE=<bin> bun test --timeout 120000 ./test/e2e/dashboard.e2e.ts` (the existing script targets only `acceptance.e2e.ts`). Run that dashboard file again with the packed artifact and `MODELTIER_E2E_TARBALL`/`MODELTIER_E2E_TARBALL_SHA256` per `.github/actions/e2e-host`. Expected: all PASS; record R1-R9 honestly, with measured scan-cost and crash-tail results. No cap or skipped gate may manufacture green results.
- [ ] **Step 6: Checkpoint.** Review diff; commit only if authorized.

---

## Dependencies

Task 1 -> Tasks 2, 3, 4 (independent of each other) -> Task 5 (STOP point) -> Task 6 -> Task 7 (uses Task 6 records) -> Task 8 (uses 5, 6) -> Task 9 (uses 5, 7) -> Task 10 (uses 8, 9). Tasks 7 and 8 may run in parallel after Task 6.

## Gate Evidence (filled during execution)

| Gate | Result | Evidence summary | Validated fields |
| --- | --- | --- | --- |
| E1 | not run | | |
| E2 | not run | | |
| E3 | not run | | |
| E4 | not run | | |

## Execution Handoff

Execution method already chosen (agent delegation, Sonnet). Plan complete and saved to `docs/superpowers/plans/2026-10-27-modeltier-dashboard.md`. Please review the plan. Does it capture what you want?
