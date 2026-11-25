# Strategy: ModelTier `/modeltier` dashboard MVP

## Metadata

- Feature ID: modeltier-dashboard-mvp
- Artifact version: 1
- Status: complete
- Source revision: 728d08c (worktree dirty: benchmarks/delegation/{host,measurement,run}.ts, unrelated; `.sdlc/` untracked)
- Approval: explicit user acceptance: 2026-11-21, chat message "proceed. ... don't stop until the implementation is completed" (host install for C7 NOT authorized)
- Dependencies: definition.md v1; assessment.md v1
- Deliberate skips: none
- Model tier: frontier (modeltier/premium), complex planning per the router (strategize is `frontier` in the task map; risk medium, no override needed); requested modeltier/premium; applied by the spawning session (claude-agent/sonnet reported as running this phase, so the identity of the actual model is not evidenced here; treat as not verified)

Tier names used below follow the user's request: `modeltier/premium` = frontier, `modeltier/standard` = standard, `modeltier/low-cost` = low-cost. Chunk tiers are recommendations; "applied" is decided at execution from observed model identity, so every chunk below is recorded `not applied` until then.

## Design decisions (technical, overrule by saying so)

- D1: New files instead of editing the sidebar reader. `src/route-counts.ts`, `src/route-counts-rpc.ts` and the existing `modeltier-routes` RPC are not edited, so sidebar behavior is unchanged by construction. The streaming loop is copied, not extracted | why: extraction would put the sidebar reader inside this change's blast radius (R6) | cost: ~60 duplicated lines.
- D2: New RPC definition `ModelCountsRpc` (id `modeltier-dashboard`, method `counts`), registered next to the existing one in `src/server.ts` with the same non-awaited, dispose-safe pattern | why: a separate id keeps the old definition and its tests byte-identical.
- D3: Handler logic lives in `src/dashboard-handler.ts` as a factory with injected dependencies, so it is unit-testable without the host; `src/server.ts` only wires it | why: `test/server.test.ts` harness is heavy; pure injection is cheaper to check.
- D4: Pure view-model in `src/dashboard-view.ts` (no solid/opentui imports) | why: all text, sanitization and state rules are testable under `bun test` without a TUI.
- D5: No cursor cache for the dashboard reader. One whole-log streamed pass per open/refresh, one read at a time per plugin instance, caller abort honored | why: open/refresh is user-driven, not polled; a cache would add invalidation risk for no MVP gain.
- D6: Project scope = two passes. Pass 1 collects distinct logged sessionIDs (cap 1024). The handler resolves each through `ctx.session.get` (concurrency 8, same signal) and keeps those whose `location.directory` equals `ctx.location.directory` (the same equality the sidebar uses). Pass 2 counts only kept IDs. Unresolvable or foreign sessions are excluded; the count of unresolvable ones is returned as `excludedSessions` and shown as a note | why: definition decision, A1/A5 settled by the PTY run.
- D7: Caps: `MAX_LOGGED_SESSIONS = 1024`, `MAX_PAIRS = 1024`, tier name and model name length 256 each, record size 1 MiB (as the sidebar). Exceeding a cap makes the whole read `unavailable`, never a partial number.
- D8: Configured rows come from the server (`loadTierConfig`, tiers and order), returned in the RPC output as `configured`, so the TUI never reads config files.
- D9: Page close target is `ctx.ui.router.current()` captured at open (fallback `{ type: "home" }`); `Route`/`Page`/`Destination` shapes per `@opencode/plugin` 2.1.4 `dist/tui/context.d.ts:112-131`. Keys are a keymap layer enabled only while the current route is `{type:"plugin", name:"modeltier"}`.

## Interfaces fixed by this strategy

```ts
// src/model-counts.ts
export type ModelCount = { tier: string; model: string; count: number }
export type ModelCounts = { counts: ModelCount[] }          // sorted by tier then model, code-point order
export const MAX_LOGGED_SESSIONS = 1024
export const MAX_PAIRS = 1024
export const MAX_NAME = 256
export async function readModelCounts(
  path: string,
  scope: "all" | ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<ModelCounts | undefined>                       // undefined = file missing (ENOENT); throws on unreadable/cap/oversize/abort
export async function listLoggedSessions(
  path: string,
  signal?: AbortSignal,
): Promise<ReadonlySet<string> | undefined>               // undefined = missing; throws on cap/oversize/abort
// attribution: info `selection` -> (tier, model); info `fallback` -> (tier, to); only string tier+model; other events ignored

// src/dashboard-rpc.ts  (type-only SDK import, same style as route-counts-rpc.ts)
export type DashboardScope = "global" | "project"
export type DashboardOutput = {
  scope: DashboardScope
  recorded: boolean                                       // false = log file missing
  counts: ModelCount[]
  configured: { tier: string; models: string[] }[]        // merged config order
  excludedSessions: number                                // project scope only, else 0
}
export const ModelCountsRpc                               // id "modeltier-dashboard"; method counts({scope}); error counts_unavailable
export function parseDashboard(output: unknown): DashboardOutput | undefined   // undefined on any schema violation

// src/dashboard-handler.ts
export type DashboardDeps = {
  logPath: string
  directory: string
  getSession(sessionID: string, signal?: AbortSignal): Promise<{ location?: { directory?: string } } | undefined>
  loadConfig(): Promise<{ tiers: Record<string, string[]>; order: string[] }>
}
export function createDashboardHandler(deps: DashboardDeps):
  (input: unknown, signal: AbortSignal) => Promise<DashboardOutput | undefined>   // undefined = unavailable

// src/dashboard-view.ts
export const DISCLAIMER: string                           // contains "selection counts" and "not usage"
export function sanitizeLabel(name: string, fallback: string): string
export type DashboardState =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "ready"; output: DashboardOutput }
export type DashboardRow = { label: string; count: number }
export type DashboardView =
  | { kind: "loading" | "unavailable" | "empty"; message: string; scopeLabel: string; disclaimer: string }
  | { kind: "ready"; scopeLabel: string; note?: string; disclaimer: string;
      tiers: { tier: string; rows: DashboardRow[] }[]; unconfigured: DashboardRow[] }
export function buildDashboardView(state: DashboardState, scope: DashboardScope): DashboardView
export function nextScope(scope: DashboardScope): DashboardScope
```

## Execution order

Single-agent order: C0, C1, C2, C3, C4, C5, C6, C7, C8. Optional parallel candidates: C1 and C3 (independent files and tests, both depend only on the interfaces above); C5 and C6 after C4. The plan does not require delegation. C7 and the host-dependent half of C8 stay `unverified` until the user authorizes the pinned-host install.

## Chunks

### C0: Baseline

- Scope: run checks on the untouched worktree and record results, including failures, in `execution.md`. No source edits. Unrelated dirty files under `benchmarks/delegation/` are preserved and listed as dirty-worktree context. Any failure is a baseline failure: reported, not fixed, not counted as passing evidence.
- Requirement IDs: R6 (baseline for non-interference), AC8
- Model tier: modeltier/standard (running commands and recording; simple orchestration), not applied
- Depends on: none
- Acceptance evidence: exit status and output summary of `bun run check`, `bun run build`, `bun run check:pack`, each with revision 728d08c and dirty file list.
- Check: `bun run check`; `bun run build`; `bun run check:pack` | availability: runnable
- Gate: all three results recorded, pass or fail, before C1 starts. A failing baseline does not stop the feature but each later gate compares against it.
- Risk-specific review: none
- Limitation: `bun run build` writes `dist/`; if `dist/` is tracked or newly dirty, record it. Does not run `test:e2e` (needs the host).

### C1: Model-dimension counting reader

- Scope: create `src/model-counts.ts` and `test/model-counts.test.ts` only, implementing `readModelCounts` and `listLoggedSessions` exactly as in "Interfaces". Streamed 64 KiB chunks, UTF-8 safe, partial trailing line ignored, malformed lines skipped, abort checked per chunk, file identity re-stat at the end as in `src/route-counts.ts:113-117`. Must not edit `src/route-counts.ts` or `test/route-counts.test.ts`.
- Requirement IDs: R2, R4, R5 (reader half)
- Model tier: modeltier/low-cost; atomic (two functions, one file), interface stated above, gate named below; recommended low-cost, not applied. Escalates per the contract after 3 failed attempts.
- Depends on: C0
- Acceptance evidence: tests pass for: `selection` counts `(tier, model)`; `fallback` counts `(tier, to)`; level other than `info`, other events (`restore`, `reroute_failed`, `retry`), non-string tier/model ignored (AC3); `"all"` vs `ReadonlySet` filter with exact-ID match (`s1` vs `s10`); `__proto__` tier/model names handled as data; missing file -> `undefined`; empty file -> `{counts: []}`; partial trailing line and malformed line skipped; UTF-8 split across a chunk boundary; pair cap and name-length cap and oversized record throw; aborted signal throws `AbortError`; `listLoggedSessions` cap throws; sorted output.
- Check: `bun test test/model-counts.test.ts`; `bun run lint`; `bun run typecheck` | availability: runnable
- Gate: the three commands above pass, and `bun test test/route-counts.test.ts` still passes unchanged.
- Risk-specific review: none
- Limitation: fixtures only; no real log volume measured (assessment risk "whole-log scan" is bounded by caps and timeout, not measured).

### C2: RPC definition, handler, project-scope resolution

- Scope: create `src/dashboard-rpc.ts`, `src/dashboard-handler.ts`, `test/dashboard-handler.test.ts`; edit `src/server.ts` to register `ModelCountsRpc` beside the existing registration (same non-awaited IIFE, `rpcClosed` guard, `disposers` entry, failure logged as `dashboard_rpc_failed` warn) and wire `createDashboardHandler` with `ctx.session.get`, `loadTierConfig({globalDir, projectDir})` and `defaultLogPath(env, home)`; extend `test/server.test.ts` with new tests only (no edits to existing tests). Must not change the `modeltier-routes` registration or handler, routing hooks, or log format.
- Requirement IDs: R2, R3, R5, R6
- Model tier: modeltier/standard; async scope resolution, abort and failure isolation touch `server.ts` setup, not a micro-task; not applied
- Depends on: C1
- Acceptance evidence: handler tests: global returns all pairs; project keeps only sessions whose `location.directory` equals `deps.directory`; sessions whose `getSession` returns undefined or throws are excluded and counted in `excludedSessions`; session cap/pair cap -> `undefined`; missing log -> `{recorded:false, counts:[]}`; unreadable log (path is a directory) -> `undefined`; aborted signal -> `undefined`; invalid input scope -> `undefined`; `configured` follows `order`; handler never throws. `parseDashboard` rejects bad shapes. Server tests: new RPC id registered and disposed (including late registration after dispose, mirroring `test/server.test.ts:312-319,495`); handler failure surfaces as `counts_unavailable` error and does not reject routing; existing `modeltier-routes` tests pass unmodified.
- Check: `bun test test/dashboard-handler.test.ts test/server.test.ts`; `bun run lint`; `bun run typecheck` | availability: runnable
- Gate: those commands pass; `bun test test/route-counts.test.ts` passes unchanged; `git diff -- src/route-counts.ts src/route-counts-rpc.ts test/route-counts.test.ts` is empty.
- Risk-specific review: handler-failure isolation and read-only behavior (assessment risks "read-only/non-interference" and "project scope correctness"): the executing agent re-reads `server.ts` diff after the chunk to confirm registration is not awaited, no write APIs are used, and nothing in the handler touches routing state.
- Limitation: `ctx.session.get` and `location.directory` semantics on the real host are mocked (definition A1/A5 stay unresolved until C7); real session lookup of old or ended sessions is not shown.

### C3: View-model and formatting

- Scope: create `src/dashboard-view.ts` and `test/dashboard-view.test.ts` only. Rules: configured tiers in `configured` order, each with its models in pool order and counts from `output.counts` (zero when absent; pairs with count 0 are shown); pairs present in `counts` but absent from `configured` (tier missing, or tier present but model missing) go to `unconfigured`, sorted by tier then model; `loading` -> message "Loading…"; `unavailable` -> message "Dashboard unavailable"; `ready` with `recorded === false` -> kind `empty`, message "Nothing recorded yet", no rows; `scopeLabel` is "Scope: all projects" for global and "Scope: current project" for project; `note` set only in project scope when `excludedSessions > 0`, text names the number and says sessions the host no longer knows are excluded; `disclaimer = DISCLAIMER`; `sanitizeLabel` applies the same stripping as `formatTierLabel` in `src/tui.ts:11-17` (strip VT control sequences, `\p{Cc}`, `\p{Bidi_Control}`, `\p{Zl}`, `\p{Zp}`, trim) with a supplied fallback ("(unnamed tier)", "(unnamed model)") and is applied to every tier AND model name. `nextScope` toggles. Must not import `solid-js`, `@opentui/*` or `src/tui.ts`; must not edit `formatTierLabel`.
- Requirement IDs: R1, R3, R4, R5, R7
- Model tier: modeltier/low-cost; atomic (pure functions, one file), interface and exact message strings stated above, named gate; recommended low-cost, not applied
- Depends on: C2 (types from `src/dashboard-rpc.ts`)
- Acceptance evidence: tests for: zero rows shown; configured order respected; unconfigured section for unknown tier and unknown model; empty vs unavailable vs loading carry no rows (no fake zeros, AC5); scope label per scope and `nextScope`; project-scope note present only when `excludedSessions > 0`; `DISCLAIMER` includes "selection counts" and "not usage" (AC7); terminal-control injection in tier names and model names (`\x1b[31m`, `\n`, `‮`, ` `) cannot reach any output string; empty-after-strip names get the fallback label.
- Check: `bun test test/dashboard-view.test.ts`; `bun run lint`; `bun run typecheck` | availability: runnable
- Gate: the three commands pass.
- Risk-specific review: none
- Limitation: string content only; how it renders in the TUI is not shown.

### C4: TUI page, `/modeltier` command, keys

- Scope: edit `src/tui.ts` only (plus new tests in `test/tui.test.ts`, existing tests untouched). Inside `setup`: register the page with `ctx.ui.router.register({ name: "modeltier", render })`; register one keymap layer with a command `{ id: "modeltier.dashboard", title: "ModelTier dashboard", palette: true, slash: { name: "modeltier" }, run }` whose `run` stores `ctx.ui.router.current()` and calls `ctx.ui.router.navigate({ type: "plugin", name: "modeltier" })`; a second layer enabled only while the current route is the plugin route `modeltier`, with `g` (toggle via `nextScope`, refetch), `r` (refetch), `q` and `escape` (navigate back to the stored route, else `{ type: "home" }`). Page render fetches through `ctx.client.rpc(ModelCountsRpc).counts({ scope }, { location, signal })` with an `AbortController` and a timeout constant `DASHBOARD_RPC_TIMEOUT_MS = 8_000`; any thrown error, timeout, abort or `parseDashboard` failure becomes the `unavailable` state; render uses `buildDashboardView` only, no ad-hoc strings. Aborts the in-flight request on refetch and on page cleanup. `setup` must return one disposer that releases the existing slot result and every new registration. The existing sidebar slot code, `formatTierLabel` and constants stay as they are.
- Requirement IDs: R1, R3, R5, R6, R7, R8
- Model tier: modeltier/standard; touches an unproven host surface (router pages, slash commands and key capture on 2.1.4 have never run; design gate E1), so no low-cost; if two gate attempts fail on host behavior the contract escalates to modeltier/premium; not applied
- Depends on: C3
- Acceptance evidence: unit tests that need no host: the module still default-exports a `Plugin.define` object; `formatTierLabel` tests unchanged and passing; any pure helper extracted for the key map (for example a `dashboardKeys` table of key -> action) is tested. Page behavior on the host is NOT shown by these tests.
- Check: `bun test test/tui.test.ts`; `bun run lint`; `bun run typecheck`; `bun run build` | availability: runnable
- Gate: those pass and the build output `dist/tui.js` contains the string `modeltier-dashboard` (`grep -c modeltier-dashboard dist/tui.js` is not 0).
- Risk-specific review: host-surface risk (assessment first risk): record explicitly that the page opening is unproven until C7; no claim of AC1 from this chunk.
- Limitation: compile-time and unit evidence only. Whether `router.register`, `slash`, `palette` and key capture work as typed on 2.1.4 is settled only by C7. If C7 shows they do not, the feature is blocked and returns to the user (definition A2: no flat-dialog downgrade).

### C5: README section

- Scope: edit `README.md` only: a short `/modeltier` section with what it shows, the scope toggle and keys (`g`, `r`, `q`/`esc`), the "selection counts from the log, not usage" caveat, the unconfigured section, project-scope exclusion of sessions the host no longer knows, and that retained log history is all there is. No claims about behavior not yet verified on the host: wording stays conditional on C7 evidence or is edited in C8.
- Requirement IDs: R3, R5, R7
- Model tier: modeltier/standard; prose, no machine check names its content, so it does not qualify as a low-cost micro-task; not applied
- Depends on: C4
- Acceptance evidence: section present; every key and label in it matches `src/dashboard-view.ts` and `src/tui.ts` strings.
- Check: `grep -n "/modeltier" README.md`; `bun run check` | availability: runnable
- Gate: `bun run check` passes (not worse than baseline).
- Risk-specific review: none
- Limitation: documentation accuracy beyond string matching is a reading judgment, not a test.

### C6: PTY validation gate script

- Scope: create `validation/gates/dashboard_page.py` only, modeled on `validation/gates/sidebar_counts.py` (same harness imports `validation.harness.{fake_provider,guard,workspace}`, tmux private socket, `EXPECTED_VERSION = "opencode v2.1.4"`, `MODELTIER_E2E_OPENCODE` required, evidence file inside `APPROVED_TEMP_ROOT`, exit 0/1/2, not part of CI). Scenarios: (1) project P1 session with real selection on fake/model-a and real fallback to fake/model-b; (2) second project directory P2 with a session; (3) `/modeltier` via slash opens the page, global scope label shows both projects' counts equal to an oracle computed from the log (`selection` -> `(tier, model)`, `fallback` -> `(tier, to)`, info only), unconfigured models show 0 (AC2); (4) disclaimer text on screen (AC7); (5) `g` switches the scope label and counts to project-only (AC4); (6) append labelled foreign fixture records of kind `restore` and a reroute failure and confirm counts do not change (AC3); (7) `q` returns to the prior view, reopen and `escape` returns (AC1); (8) log line count unchanged between before opening and after closing the page (AC6); (9) log missing -> empty state with no zero rows and a log path that is a directory -> unavailable (AC5, one PTY case each if the harness can relocate the state dir, otherwise recorded as not covered); (10) evidence records the host version string from `--version` (AC9). Must not install anything or run without the env var; script writes only under the approved temp root.
- Requirement IDs: R1, R2, R3, R5, R6, R7, R8 (script only; results come from C7)
- Model tier: modeltier/standard; large script against an unproven host surface and harness quirks, no single-function interface; not applied
- Depends on: C4
- Acceptance evidence: script exists, parses, and with no env var exits 2 with the preflight message.
- Check: `python3 -I -c "import ast,sys; ast.parse(open('validation/gates/dashboard_page.py').read())"`; `python3 -I validation/gates/dashboard_page.py` with `MODELTIER_E2E_OPENCODE` unset (expect exit 2, message `preflight: set MODELTIER_E2E_OPENCODE`) | availability: runnable
- Gate: both commands behave as stated. This shows only that the script is well-formed, not that the feature works.
- Risk-specific review: none
- Limitation: the product check itself is C7. `python3 -I` on the gate file runs repository code the user wrote for this task, with an empty env var path only, so no host is launched.

### C7: Run the PTY gate on the pinned host 2.1.4

- Scope: no source edits. Only runs after the user explicitly authorizes the host install (`bun scripts/install-host.ts <new empty dir>` downloads from the registry) and names the install directory. Then `MODELTIER_E2E_OPENCODE=<installed binary> python3 validation/gates/dashboard_page.py [evidence.json]`. Do not use the global `opencode`. Record the evidence path and host version.
- Requirement IDs: R1, R2, R3, R4, R5, R6, R7, R8; AC1-AC7, AC9
- Model tier: modeltier/standard; run, interpret, record; not applied
- Depends on: C4, C6, and user authorization for the host install
- Acceptance evidence: gate exit code and check map, evidence JSON, host version `opencode v2.1.4`, screen captures for AC1/AC2/AC4/AC7, log line counts for AC6.
- Check: `bun scripts/install-host.ts <empty-dir>` then `MODELTIER_E2E_OPENCODE=<binary> python3 validation/gates/dashboard_page.py` | availability: unavailable until the install is authorized, so unverified
- Gate: gate exits 0 with every check true. Exit 2 is a preflight failure, not a product pass. A failing run is diagnosed and fixed forward in a new attempt of the owning chunk (C2, C3, C4 or C6); a page that does not open at all on 2.1.4 is a blocker returned to the user (A2).
- Risk-specific review: settles assessment unknowns: router/slash behavior, `ctx.session.get` for old sessions (A1), project vs directory (A5); record each answer in `execution.md`.
- Limitation: pinned host and loopback fake provider only; no real provider, no other host versions, one terminal size, no log rotation, no large-log timing.

### C8: Integration and final checks

- Scope: no new features. Re-run the full command set on the final tree, check scope, and reconcile the README with the C7 results. May only fix README wording; any code fix goes back to its owning chunk.
- Requirement IDs: R1-R8; AC8 (and AC6 sidebar half)
- Model tier: modeltier/standard; final integration, complexity moderate so no bump; not applied
- Depends on: C0-C6 (C7 when authorized)
- Acceptance evidence: `bun run check`, `bun run build`, `bun run check:pack` all pass and `check:pack` shows `dist/server.js` and `dist/tui.js` only, with the new RPC id present in `dist/server.js` and `dist/tui.js`; `git diff --stat` touches only: `src/model-counts.ts`, `src/dashboard-rpc.ts`, `src/dashboard-handler.ts`, `src/dashboard-view.ts`, `src/server.ts`, `src/tui.ts`, their tests, `test/server.test.ts`, `README.md`, `validation/gates/dashboard_page.py`; unrelated `benchmarks/delegation/*` files untouched by this change; existing sidebar and routing tests unmodified. With host authorized: `bun run test:e2e` with `MODELTIER_E2E_OPENCODE` set.
- Check: `bun run check`; `bun run build`; `bun run check:pack`; `grep -c modeltier-dashboard dist/server.js dist/tui.js`; `git diff --stat`; `bun run test:e2e` | availability: all runnable except `test:e2e`, which is unavailable until the host install is authorized, so unverified
- Gate: first three pass and are not worse than C0; diff scope matches the list above; any baseline failure is reported as baseline, not as a pass.
- Risk-specific review: read-only/non-interference (assessment risk): confirm no new log writers, no routing code touched, `git diff -- src/hooks src/route-counts.ts src/route-counts-rpc.ts` empty.
- Limitation: standard review applies (medium risk). `test:e2e` and C7 stay `unverified` without host authorization, which blocks the `verified` state for AC1-AC7 and AC9.

## Requirement coverage

- R1: chunks C3, C4, C6, C7 | checks `bun test test/dashboard-view.test.ts`, build grep, PTY gate (AC1) | review: host-surface (C4, C7)
- R2: chunks C1, C2, C7 | checks `bun test test/model-counts.test.ts test/dashboard-handler.test.ts`, PTY gate (AC2, AC3) | review: none
- R3: chunks C2, C3, C4, C6, C7 | checks handler project-filter tests, view scope-label tests, PTY `g` toggle with two projects (AC4) | review: project-scope correctness (C2, C7)
- R4: chunks C1, C3, C7 | checks zero-row view tests, PTY (AC2) | review: none
- R5: chunks C1, C2, C3, C6, C7 | checks missing/unreadable/abort tests, empty and unavailable view tests, one PTY case (AC5) | review: none
- R6: chunks C0, C2, C8 (C7 for the log line count) | checks existing sidebar/routing tests unchanged, empty diff on routing and sidebar files, `bun run test:e2e`, PTY log line count (AC6) | review: handler isolation (C2), non-interference (C8)
- R7: chunks C3, C4, C5, C7 | checks disclaimer view test, PTY screen capture (AC7) | review: none
- R8: chunks C4, C6, C7 | checks PTY `q` and `esc` (AC1) | review: host-surface
- AC1: C4, C6, C7 | AC2: C1, C3, C7 | AC3: C1, C7 | AC4: C2, C7 | AC5: C1, C2, C3, C7 | AC6: C8, C7 | AC7: C3, C7 | AC8: C0, C8 | AC9: C6, C7 (host version recorded from `--version`)
- AC1-AC7 and AC9 need C7; without host authorization they are `unverified`.

## Recovery

- On a failed gate: stop, diagnose, fix forward or ask the user. No destructive step (reset, revert, discard, forced overwrite) without user authorization.
- Unrelated or overlapping edits: preserve them; ask before touching. `benchmarks/delegation/{host,measurement,run}.ts` are unrelated and must not be staged, formatted or edited. Do not run `bun run format` (it rewrites files under `src test scripts`); use `bun run lint` and fix only files this feature owns.
- Resume: continue from the last chunk with recorded evidence in `execution.md`; re-check chunks whose inputs changed (a change to `src/dashboard-rpc.ts` re-opens C2 to C4; a change to `src/dashboard-view.ts` re-opens C3, C4, C5 and C7).
- Escalation: modeltier/low-cost 3 failed attempts -> modeltier/standard; modeltier/standard 2 -> modeltier/premium; modeltier/premium 1 -> stop and ask. Tests are never weakened to pass.
- A page that cannot open on 2.1.4 is a blocker for the user (definition A2), not a reason to switch to a dialog.

## Unknowns

- Whether `ui.router.register`, `Page.render`, `keymap` slash/palette commands and layer keys work as typed on 2.1.4 | would be settled by: C7 PTY run (first host contact; no earlier chunk can show it)
- Whether `ctx.session.get` resolves ended or old sessions, and whether `location.directory` equals the host "project" for worktree pairs (A1, A5) | would be settled by: C7 with an old session and a second project directory
- Whether a whole-log pass finishes inside `DASHBOARD_RPC_TIMEOUT_MS` (8 s) on a large real log | would be settled by: timing a run on a real `~/.local/state/opencode/modeltier.log` (read-only), not planned in this strategy; record as a limitation unless the user asks
- Whether the PTY harness can relocate the state dir to cover the missing-log and unreadable-log cases | would be settled by: writing C6; unmet cases are recorded as not covered
- Whether the pinned host install is authorized and into which directory | would be settled by: the user's answer before C7
- Whether the current `bun run check`, `build` and `check:pack` pass on the dirty worktree | would be settled by: C0

## Next phase

- Execute, once the user approves this strategy (approval is none yet) and chooses the execution mode; the host install for C7 needs a separate explicit authorization.
