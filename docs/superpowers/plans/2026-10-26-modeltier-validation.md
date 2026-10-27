# ModelTier Validation-First Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove or disprove the six plugin-only integration gates for ModelTier on OpenCode 2.1.4, and stop with a precise incompatibility report on any hard failure; do not build the product.

**Architecture:** A validation-only Python stdlib harness starts fake localhost providers, a private OpenCode server, and a pty-driven terminal UI on an isolated HOME/PWD/XDG/DB. Each gate is a standalone evidence script paired with a throwaway TypeScript plugin fixture. Passing all six gates is the only precondition for writing the product implementation plan; the validation harness is never product code.

**Tech Stack:** Python 3.14 stdlib (`http.server`, `pty`, `subprocess`, `json`, `unittest`), Node 26 + TypeScript fixtures loaded by installed OpenCode 2.1.4, fake OpenAI-compatible localhost provider, no dependency installation.

**Spec:** `/Users/miha/Projects/opencode/opencode-modeltier/docs/superpowers/specs/2026-10-25-modeltier-design.md` (with `REQUIREMENTS.md` and `FEASIBILITY.md` beside it)

**Planning assumption:** The five proposed defaults in design §3 are treated as approved for continued planning, per the user's instruction. The design document itself still says "proposed"; passing this plan does not approve the design, establish product feasibility, or authorize product code.

## Global Constraints

- Strictly plugin-only: no core patch, private core service import, direct database write, or rewrite of user agent/config files.
- Target only installed OpenCode **2.1.4** and inspected source tag `v2.1.4` (`68bc26b7da1990ce10ffecfbc1e09eb13aa5d824`); do not advertise another version.
- This plan creates validation infrastructure only. No product package, scaffolding, dependency, migration, or probe runs are part of writing this plan.
- All model traffic goes to a fake provider on `127.0.0.1`; `provider.use` denies every provider except `fake`. No paid calls and no real credentials.
- Each run isolates `HOME`, `PWD`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `OPENCODE_DB`, `OPENCODE_CONFIG_DIR`, and `OPENCODE_TEST_HOME` under one temporary root. The guard rejects escaping paths.
- Never touch the active service, TUI, configuration, credentials, sessions, database, or TTY. Always use a private server and bounded process cleanup. Existing probe roots and the FEASIBILITY source checkout are read-only references, not execution targets.
- No pool cap, no out-of-tier fallback, no marker reaching a provider, and no silent interactive default or parent inheritance.
- Gates 1-6 are all hard gates; there is no partial pass or "pass with a cap". Any failure means **STOP**: record the failing case, the exact supported API boundary, and the smallest user decision needed. Do not patch core, weaken a requirement, or continue to production planning.
- Passing gates does not justify the sentence "the product is feasible"; it only permits writing the next plan.
- The project is not a Git repository. Do not initialize one, commit, or create a worktree. Commit steps are conditional on user-authorized repository setup; otherwise record a checkpoint.
- Use controllable randomness. Assert exact provider/model IDs at the HTTP boundary; a small sample proves variability, not distribution quality.

## Review Focus

1. **Mixed clients on one server/session:** a terminal UI and `opencode run` using the same server must not consume each other's origin, wait on each other's recovery, or share a pending intent; the noninteractive request must never open a chooser.
2. **New-session real-model submissions:** a brand-new TUI session using a real concrete model (no marker) must carry exact origin and apply the chosen model after composer commit, without requiring a tier or leaking a tag.
3. **Concurrent same-agent siblings:** two foreground/background spawns must bind their own reservations before each child's first provider attempt; a first-attempt 429 or one cancellation must not misbind, duplicate, or block the sibling.
4. **Pools beyond ten and catalog loss:** a pool larger than the native ten-retry budget and a model disappearing before context load or between tool steps must either produce exhaustive same-tier attempts or a precise incompatibility report; never false exhaustion, a cap, a cross-tier fallback, or a removed-model dispatch.
5. **Pending recovery lifecycle:** disconnect, reload, or restart while a dialog is pending must not dispatch or resubmit later; the actual TUI chooser must cancel cleanly, and compact/title/auxiliary paths must not leak a marker.

## Active Validation Policy Addendum — 2026-10-26 (user-authorized)

Status: **Active for the resumed validation of Tasks 3–7 (Gates 2–6).** The
original plan text is retained for provenance. Where the Goal, Global Constraints,
task steps, or Execution Handoff say a failure means STOP, this addendum is the
active policy. It does not authorize product implementation, core changes, private
imports, direct database writes, dependency installation, repository setup, or
paid model calls.

- **Failure handling:** on a failing case, record the case name, exact evidence
  path, practical impact, and a workaround or alternative. Then continue the other
  safe tests in the gate and later safe gates. Do not silently turn a failure into
  a pass, weaken a requirement, or manufacture evidence.
- **Stop only for safety:** stop only when isolation cannot be maintained, a paid
  or real-provider call is at risk, or cleanup/process containment cannot be
  bounded. The earlier hard-gate STOP wording is superseded for this resumed run.
- **No tier configured:** when an agent declares no `modelTier`, use OpenCode's
  native current/default model selection in interactive and noninteractive runs.
  The strict interactive missing-selection rejection is removed. A referenced but
  undefined/empty tier remains the recovery case.
- **One submitting client per session:** resumed validation assumes one submitting
  client at a time per session. Separate sessions and separately spawned children
  may be concurrent, but such concurrency is allowed, not claimed as tested.
- **Picker provenance:** do not investigate picker provenance further. Document
  that current model identity cannot distinguish a deliberate picker choice from
  a remembered/default/current model. The precedence target stays invocation
  model > agent tier > agent model; the exact provenance matrix remains unproven.
- **Gate 1 history:** the existing Gate 1 FAIL remains truthful historical evidence
  under the superseded contract. It is accepted as a limitation for continuation
  and is not rerolled, replaced, or called a pass. Append a superseded notice to
  `validation/VALIDATION-REPORT.md`; preserve its historical conclusions.
- **Later dependencies:** if a later dependency fails, use stand-alone fixtures
  where safe and label the integration unverified. Do not invent a pass and do not
  abandon all later gates merely because an integration dependency is unavailable.
- **Fixed surface:** keep the exact script targets, original case names, and
  original gate numbering. Changes to acceptance facts are dated in this addendum
  and in the requirements/spec addenda.
- **Checker honesty:** `validation/check_results.py` remains an all-pass gate and
  must stay truthful. It must not be weakened to print `ALL GATES PASS`. A new
  summary may say "validation attempted with limitations"; a fake all-pass result
  is prohibited.
- **Evidence:** preserve all existing result JSON, evidence directories, and the
  original report. Documentation amendments add sections; they do not rewrite
  historical verdicts.

## Evidence Ledger

Reuse proven primitives as harness calibration only. They do not prove the integration cases in the right column.

| Gate | Already proven in 2.1.4 probes | Required new evidence |
| --- | --- | --- |
| 1 Origin/preflight | Prompt hook before admission; `switchModel`; TUI keymap preflight confirm/cancel; marker variant tag on marker-only submissions in a separate private server | Same server/session TUI + `run`; new-session real model; actual picker marker vs concrete model; child propagation |
| 2 Agent precedence | Agent transform can install a marker; raw `modelTier` needs plugin-owned parsing | Overlay after core configuration; tier > agent model; reload survival; no marker leak to noninteractive/auxiliary |
| 3 First-child binding | Native `subagent` wrapper sees `model`/`sessionID`; wrapper cancellation can settle a `Tool.Error` | Concurrent siblings; binding before first provider retry; cancel/interrupt one without duplicating/misbinding |
| 4 Fallback completeness | Awaited retry hook switches model; same-turn 429 fallback; exhaustion stops | More than ten attempts; disappearance before context/between tool steps; no cap or cross-tier |
| 5 Recovery lifecycle | RPC admission/choose/cancel; single-option preflight dialog | Full tier/model chooser; long wait; missed event; disconnect/reload/restart cleanup; exact routing |
| 6 Session behavior | Continuation and restart stickiness; child continuation; marker resolved on first prompt | Snapshot/config isolation; adoption; manual override; queued/concurrent prompts; partial output; auxiliary no-marker |

**Later production, not gates:** tier-file parser/discovery/layering (global vs project whole-pool replacement, empty override), full notice copy, web/desktop behavior, packaging, migration, and all polished product UI.

## File Map

| Path | Responsibility |
| --- | --- |
| `validation/README.md` | Scope, exact commands, hard-stop rules, cleanup |
| `validation/harness/guard.py` | Isolation/deny-list assertions; refuses active-service paths |
| `validation/harness/fake_provider.py` | OpenAI-compatible localhost server; exact request log, catalog mutation, failure modes |
| `validation/harness/workspace.py` | One temp root, isolated env/config/DB, private server lifecycle, `run` helper |
| `validation/harness/tui.py` | Pty-driven TUI: wait, type, keys, capture, bounded close |
| `validation/fixtures/gate0..6/` | Throwaway server/TUI plugin fixtures, one directory per gate |
| `validation/gates/gate0_controls.py` | Re-proves known primitives; invalid harness stops the phase |
| `validation/gates/gate1_origin.py` ... `gate6_session.py` | Executable gate evidence with case-level JSON |
| `validation/tests/test_guard.py` | Guard/cleanup unit checks |
| `validation/check_results.py` | Refuses missing, skipped, or non-passing gate results |
| `validation/results/` | `gate0.json` ... `gate6.json`; generated evidence only |
| `validation/VALIDATION-REPORT.md` | Gate verdicts, exact commands, proven/open boundaries, STOP decision if any |

## Requirement Coverage Map

| Requirement | Validation coverage | Later production deliverable |
| --- | --- | --- |
| Strictly plugin-only | Every gate; no core/private/database use | Packaging and support policy |
| Named tiers and model pools | Gate 2/6 routing fixtures | JSONC/JSON parsing, locations, ambiguity and schema diagnostics |
| Tier entries are model-only; no credentials or per-tier settings | Gate 2/4 fixtures use bare IDs only | Reject variants/settings, prevent credential storage, never overwrite invalid files |
| Agent/subagent `modelTier` authoring | Gate 2 raw-file fixture; Gate 3/5 children | Native discovery order, nested IDs, disabled agents, V1 exclusion |
| Activation follows intentional package loading; first-load adoption | Gate 6 `adopt_unbound_fixed` | Location-wide activation matrix; unmanaged locations remain untouched |
| Global/project tiers, whole-pool replacement, empty override | Gate 6 snapshot/config-change cases only | Dedicated layering/ambiguity test suite |
| Main-agent and subagent selection; randomness | Gate 1/2/3/6; variability sample | Statistical quality explicitly not promised |
| Explicit invocation > agent tier > agent model | Gate 1 picker/CLI + Gate 2 post-config | Full matrix across all clients |
| Sticky selection, continuation, snapshot | Gate 6 | Polished persistence/diagnostics |
| Rate-limit/unavailable fallback, random untried, no repeat, same tier | Gate 4 | Provider error taxonomy and notices |
| Exhaustion error, no cross-tier | Gate 4 | User-facing reporting |
| Interactive chooser for undefined/empty main + subagent | Gate 5 main; Gate 3/5 child | Full dialog polish and all client capability rules |
| Pending request preserved; replacement session-local; sticky | Gate 5 | Recovery UX details |
| Cancel cancels request without dispatch | Gate 5 main; Gate 3 child | Presentation polish |
| Noninteractive native resolution | Gate 1 mixed server/session; Gate 5 disconnect | Full headless matrix |
| Top-level missing selection rejected interactively | Gate 1 TUI preflight rejection | Exact error copy for all clients |
| Notices with concrete IDs; quiet continuations | Gate 5 evidence capture | Copy review and localization |
| Web/desktop no required chooser | Gate 1 noninteractive control | Explicit non-promise documentation |

## Tasks

### Task 1: Isolated Harness and Calibration Controls

**Files:**
- Create: `validation/README.md`, `validation/__init__.py`
- Create: `validation/harness/__init__.py`, `validation/harness/guard.py`, `validation/harness/fake_provider.py`, `validation/harness/workspace.py`, `validation/harness/tui.py`
- Create: `validation/tests/test_guard.py`, `validation/fixtures/gate0/plugin/index.ts`, `validation/fixtures/gate0/plugin/tui.ts`, `validation/gates/gate0_controls.py`

**Interfaces:**
- `Workspace.create(label: str, models: list[str], published: list[str] | None = None, config: dict | None = None) -> Workspace`
- `Workspace.root/project/plugin_dir/db: Path`; `Workspace.env: dict[str, str]`; `start_server() -> str`; `stop_server() -> None`; `run(args: list[str], timeout: int = 45) -> subprocess.CompletedProcess`; `api(method: str, path: str, body: dict | None = None) -> dict`; `cleanup() -> None`
- `FakeProvider(models: list[str], published: list[str] | None = None)`; `.start() -> None`; `.url: str`; `.requests: list[dict]` (each has `sequence`, `model`, `messages`, `headers`); `.published: set[str]`; `.behaviors: dict[str, str]`; `.shutdown() -> None`
- `TuiSession(workspace: Workspace, args: Sequence[str] = ())`; `.wait_for(predicate: Callable[[], bool], timeout: float = 30) -> None`; `.send(text: str) -> None`; `.key(name: str) -> None`; `.capture() -> str`; `.close() -> None`
- `assert_isolated(env: dict[str, str], root: Path) -> None` raises `AssertionError` on any path escape or non-`fake` provider policy.
- Gate result contract: `{"gate": int, "status": "pass"|"fail", "cases": [{"name": str, "status": "pass"|"fail", "evidence": str, "stop_reason": str | null}]}`.

- [ ] **Step 1: Write the failing guard tests**

`validation/tests/test_guard.py` must assert: an env with `HOME` outside the root is rejected; `OPENCODE_DB` outside the root is rejected; a config allowing a second provider is rejected; a cleanup timeout leaves no child process with the workspace root in its command/environment. Use `unittest`.

- [ ] **Step 2: Run the guard tests to verify failure**

Run: `python3 -m unittest discover -s validation/tests -p 'test_*.py' -v`
Expected: FAIL/ERROR because `validation.harness.guard` does not exist.

- [ ] **Step 3: Implement the harness**

Use only Python stdlib. The fake provider serves `GET /v1/models` from `published` and `POST /v1/chat/completions`, logs the exact `body["model"]`, and supports behaviors `ok`, `rate_limit`, `not_found`, `slow`, `partial_then_rate_limit`. `Workspace` creates `<root>/home`, `<root>/config`, `<root>/data`, `<root>/cache`, `<root>/state`, `<root>/project`, `<root>/opencode.db`, and writes a config whose provider policy denies `*` then allows `fake`. `start_server()` reserves a free localhost port with `socket.bind(("127.0.0.1", 0))`, starts `opencode serve --hostname 127.0.0.1 --port <port>`, waits for `/openapi.json`, and returns the URL. `TuiSession` uses `pty.openpty()` with a 40x160 window and always terminates/kills within 5 seconds.

- [ ] **Step 4: Run the guard tests to verify they pass**

Run: `python3 -m unittest discover -s validation/tests -p 'test_*.py' -v`
Expected: `OK` with 4 tests.

- [ ] **Step 5: Write `gate0_controls.py`**

Cases: (a) a prompt hook switches a configured default to `fake/model-b` before the first request; (b) a 429 on `model-a` triggers a retry-hook switch to `model-b` in the same turn; (c) a TUI preflight dialog confirms once or cancels with no server prompt/provider request. Reuse only mechanisms documented in `FEASIBILITY.md`; do not import probe code as production.

- [ ] **Step 6: Run calibration**

Run: `python3 validation/gates/gate0_controls.py --out validation/results/gate0.json`
Expected: exit 0 and `GATE 0 CONTROLS PASS`; if any case fails, the harness is invalid: STOP and report, do not run gates 1-6.

- [ ] **Step 7: Checkpoint**

Record `validation/results/gate0.json`. Commit only if the user has separately authorized repository setup; otherwise leave it uncommitted and continue.

### Task 2: Gate 1 — Exact Origin and Preflight Handoff

**Files:**
- Create: `validation/gates/gate1_origin.py`
- Create: `validation/fixtures/gate1/plugin/index.ts`, `validation/fixtures/gate1/plugin/tui.ts`

**Interfaces:**
- Consumes: all Task 1 harness interfaces and the gate result contract.
- Produces: `validation/results/gate1.json`; case names `new_session_real_model`, `mixed_origin_same_session`, `noninteractive_invalid_tier_native`, `picker_tier_vs_concrete`, `explicit_cli_model`, `preflight_cancel`, `child_origin_propagation`, `missing_selection_rejected`.

- [ ] **Step 1: Write failing Gate 1 cases**

Start one private server and one attached TUI. Assert:
- `new_session_real_model`: new TUI session, concrete `fake/model-a`, no marker; preflight records TUI origin; after native submit the hook sees the same prepared model; provider receives exactly `model-a`; prompt text is unchanged once.
- `mixed_origin_same_session`: TUI submits on session S while `opencode run --server <url> --session S ...` submits concurrently; each hook records its own origin/model; the `run` request never opens a dialog, never waits for recovery, and never consumes the TUI tag; provider requests match each intended model.
- `noninteractive_invalid_tier_native`: a `run` request on the same server with an undefined or empty tier, and one with neither model nor tier, follows native resolution without a chooser, plugin default, marker dispatch, or blocked wait.
- `picker_tier_vs_concrete`: `ctrl+x m` opens the real model picker; choose a `tier-standard` marker while the agent declares `tier-lowCost`; provider receives a member of `standard` only. Repeat with concrete `fake/model-c`; provider receives `model-c` only and no tier pool activates.
- `explicit_cli_model`: `run -m fake/model-c` bypasses tiers and dispatches only `model-c`.
- `preflight_cancel`: cancel the actual TUI preflight; no hook admission, no provider request, no live pending intent; an editable draft may remain.
- `child_origin_propagation`: the TUI-origin main prompt spawns one child; the child uses its own valid tier or explicit model, and no marker reaches either provider.
- `missing_selection_rejected`: new top-level TUI request with neither explicit model nor referenced tier is blocked with a clear message and no provider request.

- [ ] **Step 2: Run to verify the cases fail**

Run: `python3 validation/gates/gate1_origin.py --out validation/results/gate1.json`
Expected: exit 2 with `GATE 1 FAIL`; the fixture does not yet carry origin/preflight state.

- [ ] **Step 3: Implement only the validation fixture**

Use real TUI keymap/model-picker paths, not a location-wide "next prompt" flag, shared-server TTY check, timing guess, or prompt-body metadata. Record origin in an explicit per-submission token or equivalent public-API association proven by the run; fail closed on any unresolved marker. Log hook observations as JSONL under the temp root.

- [ ] **Step 4: Run all Gate 1 cases**

Run: `python3 validation/gates/gate1_origin.py --out validation/results/gate1.json`
Expected: exit 0 and `GATE 1 PASS`; otherwise STOP with the exact failing case. Do not proceed on "some terminal exists" evidence.

### Task 3: Gate 2 — Post-Configuration Precedence and Readiness

**Files:**
- Create: `validation/gates/gate2_precedence.py`
- Create: `validation/fixtures/gate2/plugin/index.ts`, `validation/fixtures/gate2/agents/worker.md`, `validation/fixtures/gate2/agents/fixed.md`

**Interfaces:**
- Consumes: Task 1 harness; Gate 1 origin fixture conventions.
- Produces: `validation/results/gate2.json`; cases `post_config_tier_beats_model`, `agent_model_without_tier_is_fixed`, `invocation_beats_tier`, `picker_marker_beats_agent_tier`, `reload_preserves_precedence`, `noninteractive_aux_no_marker`.

- [ ] **Step 1: Write failing Gate 2 cases**

Use raw agent Markdown with top-level `modelTier: standard` plus `model: fake/model-c`, and a second agent with only `model: fake/model-c`. Assert:
- The post-core effective agent marker/override is `standard`, not `model-c`; provider receives a `standard` member.
- The agent with only `model` is treated as explicit fixed; provider receives `model-c`.
- Invocation `-m fake/model-a` beats both.
- A picker tier marker beats the agent's declared tier.
- After `opencode reload` (and a plugin reload), the same precedence still holds for a new session.
- A noninteractive invocation and an auxiliary path see no marker, no tier resolution, and native/native-configured model behavior.

- [ ] **Step 2: Run to verify failure**

Run: `python3 validation/gates/gate2_precedence.py --out validation/results/gate2.json`
Expected: exit 2 because no post-config overlay exists.

- [ ] **Step 3: Implement the validation overlay fixture**

Register a public transform/reload path that runs after core agent configuration, not only setup. Read `modelTier` from the raw Markdown fixture using a plugin-owned parser. Do not import core internals. Preserve the native preference for noninteractive recovery.

- [ ] **Step 4: Run Gate 2**

Run: `python3 validation/gates/gate2_precedence.py --out validation/results/gate2.json`
Expected: exit 0 and `GATE 2 PASS`; otherwise STOP before any fallback work.

### Task 4: Gate 3 — First-Child Binding and Concurrent Siblings

**Files:**
- Create: `validation/gates/gate3_children.py`
- Create: `validation/fixtures/gate3/plugin/index.ts`, `validation/fixtures/gate3/agents/worker.md`

**Interfaces:**
- Consumes: Task 1 harness; Task 2 origin conventions.
- Produces: `validation/results/gate3.json`; cases `concurrent_siblings_first_retry`, `foreground_and_background`, `cancel_one_sibling`, `interrupt_pending_spawn`, `explicit_child_model`, `existing_child_sticky`.

- [ ] **Step 1: Write failing Gate 3 cases**

Fake provider scripts two concurrent `subagent` invocations of the same `worker` agent, one foreground and one background, with prompt tokens `MT3-A` and `MT3-B`. Make the first model request for each child return 429, then succeed on the next. Assert each child's reservation is attached before its first provider request, each retry stays in its own tier, exactly one child per invocation exists, no duplicate prompt, and no marker reaches a provider. Separately cancel one pending spawn before delegation: exactly one `Tool.Error`, no child/job/prompt for it, sibling unaffected. Interrupt with `context.signal`: pending request removed, no duplicate. Assert explicit child `model` and existing child `sessionID` remain sticky.

- [ ] **Step 2: Run to verify failure**

Run: `python3 validation/gates/gate3_children.py --out validation/results/gate3.json`
Expected: exit 2; no correlation or cancellation fixture yet.

- [ ] **Step 3: Implement the validation wrapper**

Wrap the native `subagent` executor with `ctx.tool.transform`; capture a fresh original executor on each replay; key reservations by parent session + tool invocation + request ID; pass the concrete child model via `input.model`; settle cancellation as `Tool.Error`; honor `context.signal`. Never replace child context, permissions, jobs, or foreground/background handling.

- [ ] **Step 4: Run Gate 3**

Run: `python3 validation/gates/gate3_children.py --out validation/results/gate3.json`
Expected: exit 0 and `GATE 3 PASS`; any misbind/duplicate is STOP.

### Task 5: Gate 4 — Exhaustive Fallback and Catalog Loss

**Files:**
- Create: `validation/gates/gate4_fallback.py`
- Create: `validation/fixtures/gate4/plugin/index.ts`, `validation/fixtures/gate4/plugin/tool.ts`

**Interfaces:**
- Consumes: Task 1 harness.
- Produces: `validation/results/gate4.json`; cases `pool_twelve_first_eleven_fail`, `no_repeat_duplicate_entries`, `catalog_loss_before_context`, `catalog_loss_between_tool_steps`, `all_members_unavailable_is_exhaustion`, `no_cross_tier`.

- [ ] **Step 1: Write failing Gate 4 cases**

Configure a same-tier pool of 12 distinct models; make models 1-11 return 429 and model 12 succeed. Assert all 12 are attempted at most once each, in-tier, with no cap. Re-run with duplicate entries and assert a failed model is never retried in that sequence. Remove the next candidate from `/v1/models` before context load and, separately, after a tool call before the next step; assert the removed model is never dispatched, the saved pool is unchanged, and an unavailable member is skipped or reported as exhaustion—not as an undefined/empty-tier chooser. Remove every member and assert exhaustion with attempted IDs and no cross-tier request.

- [ ] **Step 2: Run to verify failure**

Run: `python3 validation/gates/gate4_fallback.py --out validation/results/gate4.json`
Expected: exit 2; the native ten-retry budget currently truncates the 12-model case.

- [ ] **Step 3: Evaluate only supported plugin paths**

Record the observed retry count and exact missing-model boundary. Try a public retry-hook/continuation path only if it preserves the original request and does not replay completed side effects. Do **not** cap the pool, silently weaken exhaustiveness, invent out-of-tier recovery, or patch core.

- [ ] **Step 4: Run Gate 4 and record the verdict**

Run: `python3 validation/gates/gate4_fallback.py --out validation/results/gate4.json`
Expected: `GATE 4 PASS` only for exhaustive supported behavior. A precise incompatibility such as "core stops after ten retries; no plugin-only continuation reaches member 12" is `GATE 4 FAIL`; STOP and report it.

### Task 6: Gate 5 — Actual Recovery Lifecycle

**Files:**
- Create: `validation/gates/gate5_recovery.py`
- Create: `validation/fixtures/gate5/plugin/index.ts`, `validation/fixtures/gate5/plugin/tui.ts`

**Interfaces:**
- Consumes: Task 1 harness; Task 2 TUI/real-model origin; Task 3 child wrapper.
- Produces: `validation/results/gate5.json`; cases `main_choose_tier`, `main_choose_model`, `child_choose_model`, `replacement_is_session_local`, `cancel_no_dispatch`, `long_wait_then_choose`, `missed_event_still_pending`, `disconnect_cancels`, `reload_cancels`, `server_restart_cancels`, `no_late_dispatch`.

- [ ] **Step 1: Write failing Gate 5 cases**

Use the actual TUI select dialog with nonempty tier names and currently selectable concrete models. Assert: invalid/empty main tier shows agent + tier notice and keeps the original request pending; choosing a tier or model applies it and admits the unchanged prompt exactly once; a child invalid tier routes to the originating terminal session, not the focused one; a replacement leaves the configuration files byte-identical and does not change a second session's choice; `Escape` cancels with no provider/child request and no pending intent; a 90-second wait still resolves once; ignoring an ephemeral RPC event still allows `pending` retrieval; after TUI disconnect, `opencode reload`, or private-server restart, the affected execution is cancelled and never dispatches later, while an editable draft may remain. Observe disconnect cancellation with a bounded 5-second window and record the actual time; this is evidence, not a shipping policy.

- [ ] **Step 2: Run to verify failure**

Run: `python3 validation/gates/gate5_recovery.py --out validation/results/gate5.json`
Expected: exit 2; no full chooser/lifecycle fixture exists.

- [ ] **Step 3: Implement the validation RPC and TUI fixture**

Register private versioned RPC with explicit input/output schemas and `events: {}` for 2.1.4: `prepare`, `pending`, `choose`, `cancel`. Keep one broker instance and stable request IDs. The TUI must poll `pending` on mount/reconnect. Cancel on detected disconnect/reload/restart rather than holding indefinitely, defaulting, or resubmitting.

- [ ] **Step 4: Run Gate 5**

Run: `python3 validation/gates/gate5_recovery.py --out validation/results/gate5.json`
Expected: exit 0 and `GATE 5 PASS`; otherwise STOP with the missing lifecycle behavior and the smallest user decision.

### Task 7: Gate 6 — Session, Snapshot, and Auxiliary Behavior

**Files:**
- Create: `validation/gates/gate6_session.py`
- Create: `validation/fixtures/gate6/plugin/index.ts`, `validation/fixtures/gate6/plugin/tool.ts`, `validation/fixtures/gate6/agents/worker.md`

**Interfaces:**
- Consumes: Task 1 harness; Gate 2 precedence fixture; Gate 4 fallback fixture; Gate 5 RPC fixture.
- Produces: `validation/results/gate6.json`; cases `snapshot_survives_restart`, `config_change_does_not_reroll`, `new_session_uses_new_pool`, `adopt_unbound_fixed`, `manual_concrete_override_ends_tier`, `queued_prompts_same_choice`, `partial_output_no_side_effect_replay`, `auxiliary_no_marker`, `variability_sample`, `no_marker_at_provider`.

- [ ] **Step 1: Write failing Gate 6 cases**

Assert: a selected pool/choice survives server restart and continuation; changing tier files or agent declarations affects only new sessions; a never-managed pre-existing session with a concrete core model is adopted fixed without reroll, while a managed session with missing/corrupt binding is diagnosed rather than reconstructed; an explicit concrete model change ends tier management; recovery model becomes fixed and recovery tier snapshots at choice time; two queued/concurrent prompts in one session share the selection; a partial-output 429 switches within the pool without replaying a completed tool side effect; `/compact`, title generation, and another auxiliary request never dispatch a marker and either use the binding or fail closed clearly; repeated new sessions/spawns show more than one pool member (variability only); no fake provider request contains a marker model.

- [ ] **Step 2: Run to verify failure**

Run: `python3 validation/gates/gate6_session.py --out validation/results/gate6.json`
Expected: exit 2; snapshot/adoption/auxiliary fixture is absent.

- [ ] **Step 3: Implement the validation session fixture**

Persist intended selection before `switchModel`, reconcile after restart without reroll, key bindings by session ID, keep failed sets per fallback sequence, and retain the saved pool across configuration changes. Do not persist prompt text or credentials. Use plugin storage, never direct DB writes.

- [ ] **Step 4: Run Gate 6**

Run: `python3 validation/gates/gate6_session.py --out validation/results/gate6.json`
Expected: exit 0 and `GATE 6 PASS`; otherwise STOP.

### Task 8: Gate Decision and Validation Report

**Files:**
- Create: `validation/check_results.py`, `validation/VALIDATION-REPORT.md`

**Interfaces:**
- Consumes: `validation/results/gate1.json` ... `gate6.json`.
- Produces: a pass/fail decision, exact reproduction commands, and a list of proven vs open boundaries. It does not produce a product implementation plan.

- [ ] **Step 1: Write the result checker**

`check_results.py` must reject a missing gate, duplicate case, `status != "pass"`, empty `evidence`, or any `stop_reason` on a pass. It prints `ALL GATES PASS` only when gates 1-6 all pass.

- [ ] **Step 2: Run the checker**

Run: `python3 validation/check_results.py validation/results`
Expected: `ALL GATES PASS` only after six passing files. If any gate failed, expect a nonzero exit naming that gate.

- [ ] **Step 3: Write the report**

Include: environment/version, isolated-root policy, exact gate commands, each gate verdict, case evidence, the evidence ledger's now-closed vs still-open items, cleanup result, and any discrepancy. If any gate failed, include the smallest concrete user decision and end with `STOP: product implementation planning is not authorized.` Do not label the product feasible.

- [ ] **Step 4: Verify the final artifact and checkpoint**

Run: `python3 validation/check_results.py validation/results && rg -n "STOP:|ALL GATES PASS" validation/VALIDATION-REPORT.md`
Expected: `ALL GATES PASS` and a report that permits only a separate product-planning step, not implementation. Cleanup every fake server, OpenCode server, TUI, and temp root. Commit only if repository setup was separately authorized; otherwise leave artifacts for review.

## Execution Handoff

Subagent-driven execution has already been requested. After this plan is approved, use `superpowers:subagent-driven-development` task by task. The plan itself is not execution authorization: confirm the plan before running Task 1. If any gate fails, STOP and report. Only after all six gates pass and the report is reviewed may a separate product implementation plan be completed; this plan does not write or authorize that plan.

## Self-Review

- **Spec coverage:** Every `REQUIREMENTS.md` acceptance area maps to a gate or an explicit later-production deliverable in the coverage table. Gates 1-6 map to Tasks 2-7; the design's "not proven" claims remain labeled as such in the evidence ledger.
- **Step scan:** Each step has a checkable deliverable. Gate tasks write a failing evidence script, run it, implement only the validation fixture, then pass or STOP. No "handle edge cases" or unspecified production mechanism remains.
- **Type consistency:** `Workspace`, `FakeProvider`, `TuiSession`, and the gate JSON contract are defined once in Task 1 and consumed by exact names in later tasks. All model assertions are at the fake HTTP boundary.
- **Review Focus:** Each of the five review lines is pinned to a named case in Tasks 2, 4, 5, 6, or 7, including mixed clients, new-session real models, concurrent siblings, >10/catalog loss, disconnect lifecycle, and auxiliary marker leakage.
- **Proportion:** This is a bounded validation plan, not a production transcript. Product configuration layering, packaging, UI copy, and client matrices are explicitly deferred. Passing does not claim product feasibility.
