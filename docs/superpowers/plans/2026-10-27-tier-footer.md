# Tier Footer Implementation Plan

> **Status:** Unexecuted proposal for independent footer validation (fake provider only). The production plugin is now on main; this plan makes no product-code changes, and any follow-up integration depends on its results. Historical paths below (including the MVP docs in Task 3) are kept as originally written.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove a tier-only footer before submission transitions to a concrete-model-only footer after assignment, using the marker-first approach.

**Architecture:** An independent server-plugin fixture registers tier markers with readable names and resolves them before provider dispatch. A real isolated PTY probe observes the native footer using current-screen snapshots, independently cross-checking hook and fake-provider evidence. No product package or TUI companion is added.

**Tech Stack:** Python stdlib harness, TypeScript public OpenCode plugin APIs, fake HTTP provider, OpenCode 2.1.4 validation target.

**Spec:** `docs/superpowers/specs/2026-10-27-tier-footer-design.md`

## Global Constraints

- Use public plugin APIs only; no core patches or direct database writes.
- Fake-provider-only execution with isolated HOME/XDG/project/state beneath the approved temp root.
- Gate 0 calibration must pass before integration probes; record actual runtime version.
- Preserve historical evidence and existing gate verdicts; do not modify user global configuration.
- No product MVP implementation, TUI companion, commits, or pushes in this scope.

## Review Focus

- Incremental terminal redraws must erase the old tier rather than leave it in a cumulative transcript.
- A fresh draft after a bound session must show its tier, not the last assigned model.
- Explicit concrete selection and agents without tiers must not acquire marker presentation.
- A failed resolution must not falsely display an assigned model or dispatch a marker.
- Second submission and session reopening must not reroll or restore stale marker presentation.

---

### Task 1: Observe current rendered PTY state

**Files:**
- Create: `validation/harness/screen.py`
- Modify: `validation/harness/tui.py`
- Create: `validation/tests/test_tui_screen.py`

**Interfaces:**
- Consumes: byte chunks already read by `TuiSession._read()`.
- Produces: `TerminalScreen(rows: int, columns: int)`, `feed(data: bytes) -> None`, `snapshot() -> str`; `TuiSession.screen() -> str` drains pending output and returns the current visible screen. Existing `capture()` stays cumulative.

- [ ] Write tests for cursor-positioned tier-to-model replacement, line/display erasure, cursor moves, split UTF-8/escape chunks, carriage return, style/OSC controls, and alternate-screen initialization. Assert old tier text disappears from snapshots while remaining in cumulative capture.
- [ ] Run `python3 -m unittest discover -s validation/tests -p 'test_tui_screen.py' -v`; confirm tests fail before implementation.
- [ ] Implement the minimal terminal-state observer and connect it to PTY reads, retaining raw output. Cover screen-affecting sequences emitted by the target runtime; surface unsupported screen-affecting sequences rather than silently accepting unreliable evidence.
- [ ] Re-run the focused tests and `python3 -m unittest discover -s validation/tests -v`; require no regressions.

### Task 2: Implement the marker fixture and rendered transition probe

**Files:**
- Create: `validation/fixtures/tier_footer/plugin/index.ts`
- Create: `validation/fixtures/tier_footer/plugin/package.json`
- Create: `validation/gates/tier_footer.py`
- Create: `validation/tests/test_tier_footer.py`

**Interfaces:**
- Consumes: Task 1 `TuiSession.screen()`, existing `Workspace` and `FakeProvider` APIs.
- Produces: `python3 validation/gates/tier_footer.py --output PATH`, exiting nonzero on failed assertions and retaining per-phase current screens, raw PTY output, hook logs, request evidence, runtime version, and case verdicts at PATH and an adjacent evidence directory.

- [ ] Read the existing Gate 2 marker overlay and Gate 6 binding fixtures, workspace/fake-provider APIs, and installed public plugin contracts. Keep the new fixture independent; do not import another gate's fixture or script. If runtime/source access is denied, stop and report the exact blocker.
- [ ] Add failing unit tests for phase assertions: unresolved footer contains tier and no concrete model; assigned footer contains concrete model and no tier; unrelated tier mentions outside the footer must not affect the verdict. Tests must reject stale cumulative-transcript evidence.
- [ ] Run `python3 -m unittest discover -s validation/tests -p 'test_tier_footer.py' -v` and record the initial failure.
- [ ] Implement the server-only fixture: readable tier marker, deterministic pool choice, binding persisted before concrete model switch, sticky subsequent resolution, and fail-closed marker handling. Preserve native behavior for non-tier/concrete inputs. Use the public model catalog display-name field verified from the runtime contract, not an invented footer API.
- [ ] Implement the isolated runner and explicit footer-region assertions. Exercise initial draft, first submission, second submission, reopened session, fresh tier draft, explicit concrete selection, non-tier agent, and failed resolution. Assert no pre-submit provider calls and no marker dispatch in every case. Use bounded waits rather than fixed sleeps.
- [ ] Run Gate 0 using its existing CLI and save new calibration evidence without overwriting historical results. If calibration fails, stop before the new integration run.
- [ ] Run the focused unit tests, then `python3 validation/gates/tier_footer.py --output validation/results/tier-footer.json`. Require actual current-screen and provider-boundary evidence for each PASS. If native display fails, retain failure evidence and report the companion-plugin decision rather than implementing it.
- [ ] Run the full Python unit suite again and inspect process cleanup and all changed files.

### Task 3: Carry verified behavior into MVP documentation

**Files:**
- Modify: `docs/superpowers/specs/2026-10-26-modeltier-mvp-design.md`
- Modify: `docs/superpowers/plans/2026-10-26-modeltier-mvp.md`
- Modify: `validation/README.md`

**Interfaces:**
- Consumes: Task 2 evidence and verdicts.
- Produces: documented footer contract, precise evidence links, and future MVP implementation/acceptance requirements.

- [ ] Add the tier-before-assignment/concrete-after-assignment contract and regression acceptance to the MVP design and plan; distinguish validated fixture behavior from unimplemented product behavior.
- [ ] Document the probe command, actual tested version, evidence paths, and remaining limitations in the validation README. Preserve prior Gate 1/Gate 4 failures and product implementation restriction.
- [ ] Independently review the diff and saved screens against the spec; run `git diff --check` and the Python unit suite. Report every unrun/failed integration case explicitly. Do not commit without authorization.

## Plan self-review

All accepted behavior is covered by Tasks 1–3. Current-screen semantics are separated from cumulative capture to protect existing tests. Each review-focus item is pinned by a screen-unit test or a Task 2 integration case. Fixture evidence is not treated as shipped product support. A native rendering failure stops this scope rather than silently changing architecture.
