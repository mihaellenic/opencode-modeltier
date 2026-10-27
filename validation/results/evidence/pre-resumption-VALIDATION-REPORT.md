# ModelTier validation report — Gate 1 STOP

Date: 2026-10-26
Scope: OpenCode 2.1.4, strict plugin-only validation
Verdict: **STOP — GATE 1 FAILED.** Gates 2–6 were **not run**. There is no
passing six-gate result and no product implementation plan.

## 1. Decision

- Calibration (Gate 0) passed and remains valid evidence for the harness.
- Gate 1 failed 2 of its 8 named cases (`new_session_real_model`,
  `mixed_origin_same_session`). Six cases passed.
- `validation/check_results.py validation/results` exits nonzero because Gate 1
  is `fail` and `gate2.json` … `gate6.json` are absent. It does not print its
  success sentinel.
- Gates 2–6 are marked **UNRUN**, not passed and not skipped. No synthetic gate
  result files were written into `validation/results/`.
- The failure is scoped to the evaluated native-submit/public-API adapter on
  OpenCode 2.1.4. It is **not** a universal proof that every conceivable
  plugin-only design is impossible.
- No core patch, private core import, direct database write, dependency
  installation, real-provider call, product code, or product plan was made.

## 2. Environment and isolation

| Item | Value |
| --- | --- |
| Host | Darwin 24.6.0, arm64, macOS 15.7.4 |
| Python | 3.14.7 |
| Installed OpenCode | `opencode v2.1.4` |
| Inspected source | tag `v2.1.4`, commit `68bc26b7da1990ce10ffecfbc1e09eb13aa5d824` |
| Project | `/Users/miha/Projects/opencode/opencode-modeltier` (not a Git repository) |
| Runtime root policy | Fresh roots only under `/private/var/folders/g4/1c3drxkd7099x31fjzffcjjw0000gn/T/opencode` |
| Provider policy | Fake loopback provider only; no real credentials or paid calls |
| Active service/TUI/config/DB/TTY | Not touched |

Every gate run isolated `HOME`, `PWD`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
`XDG_CACHE_HOME`, `XDG_STATE_HOME`, `OPENCODE_DB`, `OPENCODE_CONFIG_DIR`, and
`OPENCODE_TEST_HOME` beneath one fresh root. The guard rejects escaping paths
and any provider policy other than `fake`. Gate evidence records
`cleanup.root_removed: true` and `cleanup.processes: []`.

Task 8 itself ran no OpenCode server, fake provider, TUI, fixture, or gate
probe. Its unit tests use synthetic result directories under the approved
temporary root only.

## 3. Gate commands and verdicts

| Gate | Exact command | Execution | Verdict |
| --- | --- | --- | --- |
| 0 calibration | `python3 validation/gates/gate0_controls.py --out validation/results/gate0.json` | Run in Task 1; calibration recheck in Task 2 | **PASS** (3/3) |
| 1 origin/preflight | `python3 validation/gates/gate1_origin.py --out validation/results/gate1.json` | Run in Task 2; reviewed FAIL; not rerun in Task 8 | **FAIL** (2 failed / 6 passed, exit 2) |
| 2 precedence | `python3 validation/gates/gate2_precedence.py --out validation/results/gate2.json` | **UNRUN** | No verdict; `gate2.json` absent |
| 3 children | `python3 validation/gates/gate3_children.py --out validation/results/gate3.json` | **UNRUN** | No verdict; `gate3.json` absent |
| 4 fallback | `python3 validation/gates/gate4_fallback.py --out validation/results/gate4.json` | **UNRUN** | No verdict; `gate4.json` absent |
| 5 recovery | `python3 validation/gates/gate5_recovery.py --out validation/results/gate5.json` | **UNRUN** | No verdict; `gate5.json` absent |
| 6 session | `python3 validation/gates/gate6_session.py --out validation/results/gate6.json` | **UNRUN** | No verdict; `gate6.json` absent |

Gate 0 is calibration evidence, not a seventh hard gate. Its original
`validation/results/gate0.json` is unchanged (SHA-256
`3f95145c990bfea16721bc359ea5f0f8994bb8b204673df16d268a9ac1b05e4a`). The
separate Task 2 calibration recheck remains at
`validation/results/evidence/task-2-coverage-calibration/gate0.json`
(SHA-256 `61cea737a8298f74bece34787c5c79433948273926de9df4b589bb0409f2d97e`).

Gate 1 `validation/results/gate1.json` is unchanged (SHA-256
`01b5850a35f943eab87d20313be4a9934fa8dc649ed7a4fe9b41f75a79fa3d1c`),
`status: "fail"`, 8 cases, 2 failing. The earlier `20261026T151443Z` eight-label
pass is retained only as historical evidence and is superseded by this FAIL.

## 4. Gate 1 case evidence

| Case | Status | Retained evidence | Observation |
| --- | --- | --- | --- |
| `new_session_real_model` | **FAIL** | `validation/results/evidence/20261026T153138Z-new_session_real_model` | New TUI session, real picker selects `fake/model-a`, agent has neither `model` nor `modelTier`; preflight blocked it. No provider request. |
| `mixed_origin_same_session` | **FAIL** | `validation/results/evidence/20261026T153138Z-mixed_origin_same_session` | Barrier-controlled overlapping TUI/CLI admissions lost per-submission identity: TUI origin became `cli`, TUI intended `model-c` became `model-a`; provider received `["model-a","model-a"]`. |
| `noninteractive_invalid_tier_native` | pass | `validation/results/evidence/20261026T153138Z-noninteractive_invalid_tier_native` | Invalid, empty, and absent tier followed native `model-c`; valid tier control used `model-a`; no chooser or plugin default. |
| `picker_tier_vs_concrete` | pass | `validation/results/evidence/20261026T153138Z-picker_tier_vs_concrete` | Real `ctrl+x m` picker: tier marker selected a `standard` member; concrete `fake/model-c` stayed concrete; no marker reached a provider. |
| `explicit_cli_model` | pass | `validation/results/evidence/20261026T153138Z-explicit_cli_model` | `-m fake/model-c` preserved `model-c` over the agent tier. |
| `preflight_cancel` | pass | `validation/results/evidence/20261026T153138Z-preflight_cancel` | Actual TUI preflight cancel produced no hook admission, pending intent, or provider request. |
| `child_origin_propagation` | pass | `validation/results/evidence/20261026T153138Z-child_origin_propagation` | **Actual native `subagent` child succeeded:** parent `tui` message association carried to the child via `parentMessageID`/`parentOrigin: "tui"`; headless sibling child reported `cli`; provider received `["model-b","model-a","model-b","model-b","model-a","model-b"]`; no marker. |
| `missing_selection_rejected` | pass | `validation/results/evidence/20261026T153138Z-missing_selection_rejected` | Automatic default with no model/tier was blocked; no provider request. |

### 4.1 Explicit concrete picker selection was blocked because provenance is missing

The failure is not that the picker is unavailable. The real picker selected
`fake/model-a`, but with no configured agent model or tier the public surface
exposes only the current model identity and variant. It has no supported event
or field saying “this model came from an explicit picker commitment” before
session creation. The fixture therefore failed closed and blocked the selection
with:

```text
Select an explicit model or configure a nonempty tier before submitting.
```

The block is fixture policy, not proof. The underlying boundary is the absence
of picker provenance. The `model.list` command can be wrapped, but a wrap only
observes that the picker key was pressed; it has no selection/cancel completion
event, cannot set a model programmatically, and cannot distinguish selecting the
same model from cancelling. Treating that as “the next prompt is explicit” is
the forbidden location-wide next-prompt flag. It is an inexact plan-excluded
heuristic, not a tested success.

### 4.2 Mixed-client failure is a barrier-controlled race reproduction

The `mixed_origin_same_session` failure is reproducible under a test-only file
barrier (`validation/gates/gate1_origin.py:571-639` and
`validation/fixtures/gate1/plugin/index.ts:83-94`). Both prompt hooks pause
after their client commits its selection. The TUI commits
`model-c#modeltier-terminal-origin`; the CLI commits `model-a`; both hooks then
read the shared durable session model and see `model-a`, origin `cli`. The
provider receives two `model-a` requests instead of the intended TUI `model-c`
and CLI `model-a`.

This is a deterministic reproduction of an inherent shared durable
`session.model` race, not an ungated true-simultaneous misbinding
demonstration. The ungated dialog-open subscenario passes as a weaker
coexistence check. The failure is scoped to the evaluated adapter: prompt
`metadata` exists in the client API, but the native TUI submit path does not set
it, and a plugin cannot inject it without replacing native submit. No public
per-submission origin/model token was established for the evaluated design.

### 4.3 Native child origin succeeded

`child_origin_propagation` uses the native `subagent` tool, not a
plugin-created child. The parent prompt hook records its public message ID and
TUI origin; the child reads the parent session context, resolves the exact
parent user message, and reports `parentMessageID` plus `parentOrigin: "tui"`.
A headless sibling control reports `parentOrigin: "cli"`. Both child sessions
resolve their own declared tiers; no `tier-*` model reaches a provider. This
closes the child-origin association question for the evaluated native path. It
does not cure the two Gate 1 failures, and Gate 3 still owns the full concurrent
reservation/cancel matrix.

## 5. Checker and observed real-result output

`validation/check_results.py` requires Gate 0 calibration plus exact expected
case names and gate numbers for Gates 1–6. It rejects a missing gate, duplicate
case name, missing or unexpected case name, empty case list, wrong gate number,
malformed/empty JSON, non-pass gate or case status, blank evidence, and
`stop_reason` on a passing case.

Command and observed output:

```text
$ python3 validation/check_results.py validation/results
FAIL gate 1: status is 'fail', expected 'pass'
FAIL gate 1: case 'new_session_real_model' status is 'fail', expected 'pass'
FAIL gate 1: case 'mixed_origin_same_session' status is 'fail', expected 'pass'
FAIL gate 2: missing result file gate2.json
FAIL gate 3: missing result file gate3.json
FAIL gate 4: missing result file gate4.json
FAIL gate 5: missing result file gate5.json
FAIL gate 6: missing result file gate6.json
exit status 1
```

This nonzero exit is the correct real-tree result. The Gate 2–6 lines report
absent files; they are not gate verdicts and do not create evidence.

Unit-test commands and outputs:

```text
$ python3 -m unittest validation.tests.test_check_results -v
Ran 11 tests in 0.438s
OK

$ python3 -m unittest discover -s validation/tests -p 'test_*.py' -v
Ran 16 tests in 1.249s
OK
```

The 11 checker tests cover the genuine complete Gate 0 + Gates 1–6 passing
contract, missing gate, missing calibration, duplicate case, wrong gate number,
empty case list, missing expected case, non-pass status, blank evidence,
`stop_reason` on a pass, and malformed JSON. All synthetic results stay under
the approved temporary root and are removed by the tests.

## 6. Evidence ledger: closed vs open

### Closed or narrowed by evidence

- Calibration primitives: prompt hook before admission, same-turn retry switch,
  and actual TUI preflight confirm/cancel (Gate 0, 3/3).
- Gate 1 concrete CLI model precedence (`explicit_cli_model`).
- Gate 1 noninteractive invalid/empty/absent tier native resolution
  (`noninteractive_invalid_tier_native`).
- Gate 1 real-picker tier marker vs concrete model for an agent that already has
  a tier/model (`picker_tier_vs_concrete`).
- Gate 1 preflight cancel with no admission/dispatch (`preflight_cancel`).
- Gate 1 top-level missing-selection rejection (`missing_selection_rejected`).
- Gate 1 native child origin association via the actual `subagent` path
  (`child_origin_propagation`).

### Still open

- **Gate 1:** explicit concrete picker selection with no agent model/tier is
  blocked; picker provenance is not available on the evaluated public surface.
- **Gate 1:** overlapping mixed-client same-session admissions do not preserve
  per-submission origin/model because the evaluated adapter depends on shared
  durable `session.model`.
- **Gates 2–6:** entirely unrun. Their precedence, sibling reservation,
  exhaustive fallback, recovery lifecycle, and session/snapshot behavior are
  unproven.
- **Later production items:** configuration parsing/layering, packaging,
  migration, polished UI, and client-matrix behavior were not evaluated.

## 7. Cleanup, integrity, and artifacts

- Gate 1 failure evidence records `cleanup.root_removed: true` and
  `cleanup.processes: []` for both failing cases; all eight retained evidence
  directories are preserved.
- Task 8 created only synthetic checker-test directories, removed in test
  teardown. A post-run check finds no `modeltier-checker-*` root and no
  Task 8-created process.
- Pre-existing probe/source checkouts under the approved temporary root and the
  active OpenCode `serve` processes were observed only; they were not modified,
  stopped, or used as execution targets.
- No active service, TUI, configuration, credentials, sessions, database, or
  TTY was touched. No repository was initialized and no commit was made.
- Existing Gate 0/Gate 1 results and all evidence files were left byte-identical;
  the Task 8 baseline manifest is
  `.superpowers/sdd/2026-10-26-modeltier-validation/task-8-baseline.json`.
- Artifacts added by Task 8: `validation/check_results.py`,
  `validation/tests/test_check_results.py`, `validation/VALIDATION-REPORT.md`,
  and the plan-workspace report/package/baseline files.

## 8. Discrepancies and limits

- The `20261026T151443Z` initial eight-label pass is historical evidence only;
  the reviewed final Gate 1 result is FAIL 2/8. Nothing here relabels the initial
  pass as the gate verdict.
- The failing case `evidence` strings in `gate1.json` say “see evidence
  directory”; the exact retained directories are enumerated in §4. Those
  pointers are non-empty but less specific than the case directory names. This
  is an evidence-pointer precision issue, not a passing claim.
- The picker block is fail-closed fixture policy. It demonstrates the missing
  provenance on the evaluated adapter; it does not prove that no possible
  plugin-only design could obtain equivalent information.
- The mixed-client race is test-barrier controlled. It demonstrates a
  deterministic structural race on the evaluated shared durable state; it does
  not claim an ungated simultaneous reproduction.
- The conclusion is limited to the evaluated native-submit/public-API adapter on
  OpenCode 2.1.4. It is not a universal impossibility proof, a statement that
  all plugin-only designs are impossible, or a claim that the product is
  feasible.

## 9. Smallest concrete user decision

Recommended: **keep the strict plugin-only requirements and exact-provenance
semantics, record Gate 1 as unachievable for this adapter on 2.1.4, and stop.**
Do not default to a core patch, private import, metadata injection, or any other
requirements change the user prohibited.

If the user wants to continue, the smallest explicit alternatives are:

1. Authorize a **separate future supported-API research effort or a newer
   OpenCode version** that may expose picker provenance and per-submission
   origin/model association. That is new authorized work, not a repair of this
   run.
2. Explicitly **choose to weaken or amend the requirements** (for example, an
   inexact picker-wrap heuristic or core/metadata support). Only the user can
   make that requirements decision; it must not be assumed.

Neither alternative is authorized here. Gates 2–6 remain unrun, and this report
does not authorize product implementation planning.

STOP: product implementation planning is not authorized.

---

## Superseded notice — 2026-10-26 (user-authorized scope amendment)

**This report remains the truthful historical record of the Gate 1 STOP under
the superseded contract. It is not the active validation conclusion as of the
dated user authorization below.** No gate verdict, evidence pointer, hash, or
checker output above has been rewritten.

The user authorized resuming validation with these revised acceptance facts:

- No `modelTier` configured means OpenCode's native current/default selection;
  the strict interactive missing-selection rejection is removed.
- One submitting client at a time per session is assumed. Separate sessions and
  separately spawned children may be concurrent, but that concurrency is not
  claimed as tested.
- Picker provenance is not investigated further. Current model identity cannot
  distinguish a deliberate picker choice from a remembered/default/current model;
  the precedence target is unchanged, but the exact provenance matrix remains
  unproven.
- Gate 1's FAIL is accepted as a limitation for continuing Gates 2–6. It is not
  rerolled and is not reclassified as a pass.
- A gate failure is documented with case, evidence, practical impact, and
  workaround/alternative, then other safe tests continue. Only unsafe isolation,
  paid-call risk, or unbounded cleanup hazards stop execution.
- `validation/check_results.py` remains an all-pass gate and stays truthful. A new
  summary may state "validation attempted with limitations"; it must not print a
  fake `ALL GATES PASS`.

See `.superpowers/sdd/2026-10-26-modeltier-validation/scope-amendment-report.md`
for the document diffs, decisions, and links. The historical STOP line above
remains the conclusion for this report's original scope.
