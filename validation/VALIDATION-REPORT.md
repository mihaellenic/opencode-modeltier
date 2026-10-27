# ModelTier validation report — completed with documented limitations

Date: 2026-10-26
Scope: OpenCode 2.1.4, strict plugin-only validation
Outcome: **validation completed with documented limitations.** Not an
`ALL GATES PASS`, not a product-feasibility claim, and not authorization for
product implementation.

## 1. Outcome

- Calibration passed. Gates 2, 3, 5, and 6 passed within the scopes below.
  Gate 1 is a retained historical FAIL accepted as a limitation. Gate 4 is a
  current FAIL for the tested fallback adapter, with five narrower case passes.
- All six hard gates were attempted. `validation/check_results.py` exits `1`,
  naming only historical Gate 1 and current Gate 4; no gate file is missing.
- The prior Gate 1 STOP report is preserved byte-for-byte at
  `validation/results/evidence/pre-resumption-VALIDATION-REPORT.md`
  (SHA-256 `bd379368…`). That archive path is new; nothing was overwritten.
- This report replaces the stale first-STOP narrative. Historical verdicts,
  result JSON, and existing evidence remain unchanged. Product implementation
  is still not authorized.

## 2. Environment and isolation

| Item | Value |
| --- | --- |
| Host / Python | Darwin 24.6.0, arm64, macOS 15.7.4 / Python 3.14.7 |
| Installed OpenCode | `opencode v2.1.4` |
| Inspected source | tag `v2.1.4`, commit `68bc26b7da1990ce10ffecfbc1e09eb13aa5d824` |
| Project | `/Users/miha/Projects/opencode/opencode-modeltier` (not a Git repository) |
| Runtime roots | Fresh roots only under `/private/var/folders/g4/1c3drxkd7099x31fjzffcjjw0000gn/T/opencode` |
| Provider policy | Fake loopback only; no real credentials or paid calls |
| Active state | No active service, TUI, config, DB, session, credential, or TTY touched |

Runs isolated `HOME`, `PWD`, all `XDG_*`, `OPENCODE_DB`, `OPENCODE_CONFIG_DIR`,
and `OPENCODE_TEST_HOME` under one fresh root. The guard rejects path escapes and
non-`fake` providers; final evidence reports `cleanup.root_removed: true` and
`cleanup.processes: []`.

## 3. Gate verdicts and reproduction

Retained exact commands; this report task did not rerun any gate.

| Gate | Command | Verdict | Scope / evidence |
| --- | --- | --- | --- |
| 0 calibration | `python3 validation/gates/gate0_controls.py --out validation/results/gate0.json` | **PASS 3/3** | Harness; `validation/results/evidence/20261026T144618Z-*` |
| 1 origin/preflight | `python3 validation/gates/gate1_origin.py --out validation/results/gate1.json` | **FAIL 2/8 — accepted historical** | Native-submit/public adapter; `…/20261026T153138Z-*` |
| 2 precedence/readiness | `python3 validation/gates/gate2_precedence.py --out validation/results/gate2.json` | **PASS 6/6** | After location activation/post-config readiness; `…/20261026T162719Z-*` |
| 3 child binding | `python3 validation/gates/gate3_children.py --out validation/results/gate3.json` | **PASS 6/6** | Fixture prompt-token + parent correlation; `…/20261026T173259Z-*` |
| 4 fallback/catalog | `python3 validation/gates/gate4_fallback.py --out validation/results/gate4.json` | **FAIL 1/6; 5 scoped PASS** | Tested retry-hook + `switchModel`; `…/20261026T174518Z-*` |
| 5 recovery lifecycle | `python3 validation/gates/gate5_recovery.py --out validation/results/gate5.json` | **PASS 11/11 functional** | Standalone broker/TUI, explicit chooser; `…/20261026T182120Z-*` |
| 6 session/auxiliary | `python3 validation/gates/gate6_session.py --out validation/results/gate6.json` | **PASS 10/10 fixture** | Public HTTP/RPC + plugin storage; `…/20261026T183527Z-*` |

Evidence prefixes are under `validation/results/evidence/`. Each case has
`summary.json`, `requests.json`, config snapshots, and logs/artifacts as needed.

## 4. Gate detail and honest scope

**Gate 1.** `new_session_real_model` blocked a concrete picker model with no
agent model/tier; under the active no-tier rule such runs follow native
selection, so the old result is retained, not relabelled. `mixed_origin_same_session`
lost per-submission origin/model identity across overlapping TUI/CLI admissions;
one-client-per-session puts that outside active scope but leaves an unresolved
integration. Six cases passed (child origin, explicit CLI model, native
invalid/empty/absent tier, picker tier-vs-concrete, preflight cancel, historical
missing-selection rejection). Picker provenance is unproven and not investigated.

**Gate 2.** Six cases passed: tier-over-agent-model, fixed agent model, invocation
override, picker marker precedence, reload survival, noninteractive/auxiliary
no-marker. Proven scope is after location activation, core agent config, and
post-config overlay registration — not blanket boot ordering. The overlay
re-registers on public `agent.updated`; a missed event fails visibly.

**Gate 3.** Six cases passed: concurrent siblings, foreground/background, cancel
one, interrupt pending spawn, explicit child model, existing-child stickiness.
Reservations attached before delegation/first request; cancellation settled as
one `Tool.Error` with no child, prompt, or request. No-misbind relies on fixture
prompt tokens + parent bookkeeping, distinct child sessions, and one child per
invocation; both siblings chose `model-b`, so equal HTTP IDs cannot alone exclude
cross-binding. Repeated `model-b` retries prove native retry/model persistence,
not untried-member fallback.

**Gate 4.** `pool_twelve_first_eleven_fail` made **11 provider attempts** and
**10 retry-hook calls**; `model-12` was never requested. Core stopped after its
ten-retry budget before offering another retry decision. That is precise for the
tested retry-hook + `ctx.session.switchModel` adapter, not proof that no other
plugin continuation exists. Five cases passed in tested shapes: duplicate
suppression (2 distinct/4 entries), three-member exhaustion, one-member exhaustion
plus decoy, catalog loss before context, and catalog loss between tool steps.
Catalog loss used public registry transform + reload; fake `/v1/models` mutation
did not propagate to the static registry. External discovery and core dispatch of
an already selected removed model remain unverified. No pool cap or cross-tier
fallback is approved.

**Gate 5.** Actual TUI processes, public RPC, and a fake provider exercised
notice, choose tier/model, child routing, session-local replacement, cancel, long
wait, missed-poll recovery, disconnect, reload, restart, and no late dispatch.
The real dialog opens via explicit public keymap `Ctrl+G`; direct poll-callback
mounting did not render reliably on 2.1.4, so automatic chooser mounting is
unproven. Disconnect cancellation was **5.11 s** inside a disclosed 7.5 s bound.
Reload cancellation used the stale-client watchdog at **4.99 s** after the new
generation appeared, disposer afterward with zero pending; restart cancellation
was 0.04 s via plugin-reload. These are evidence timings, not shipping policy.
Missed-event evidence is poll recovery after an ignored first poll
(`events: {}`), not real event loss; child routing is fixture-token based.

**Gate 6.** Ten cases covered snapshot across restart, config change without
reroll, new-session new-pool, adoption of a pre-plugin unbound session, manual
concrete override, queued prompts, partial-output fallback without replaying the
held tool side effect, auxiliary paths, variability, and no marker at the
provider. It uses public HTTP/RPC, plugin storage, and a private server — not
native TUI or subagents. Storage removal diagnoses a missing binding; arbitrary
DB corruption was not tested. Exactly-once is scoped to the fixture tool. The
auxiliary marker-throw branch is implemented but unexercised.

## 5. Accepted limitations

- Gate 1 FAIL is truthful history under the superseded contract, accepted for
  continuation and not reclassified as a pass.
- One submitting client per session is assumed; concurrency of separate sessions
  or spawned children is allowed but not claimed as tested.
- Picker provenance is unproven and not investigated. Precedence target remains
  invocation model > agent tier > agent model.
- No `modelTier` means native current/default selection; the older strict
  interactive missing-selection rejection is superseded.
- Gate 4's twelfth-member gap is accepted as a documented functional limitation,
  not an approved cap or contract change.
- Gates 2, 3, 5, and 6 passes are fixture-scoped, not integrated product proof.

## 6. Unresolved choices, alternatives, and unverified acceptance

| # | Unresolved engineering choice |
| --- | --- |
| 1 | **Pool size/exhaustion.** No cap approved. Only a maximum of **11 provider attempts** was observed; sizes ≤11 were not swept, and exact-11 hook-level exhaustion is unverified because no retry hook runs after attempt 11. Not a claim that every pool ≤11 is robust. |
| 2 | **Large-pool continuation.** A supported continuation beyond the tested retry path, or a documented limit, needs a separate user/design decision. |
| 3 | **Chooser UX.** Explicit notice + chooser action versus automatic mounting from a future supported API is not approved product UX. |
| 4 | **Reload cancellation.** Immediate cancellation needs settle-in-disposer before generation switch or a shared broker; the observed watchdog delay is not a product timing contract. |
| 5 | **External catalog propagation.** Live `/v1/models` discovery versus explicit registry/config refresh remains open. |
| 6 | **General parent/child association.** A supported association may exist via parent-message or tool-call metadata, but that is a later investigation topic, not a tested or claimed solution. |
| 7 | **Missing/corrupt binding UX.** Fail-closed diagnosis is proven for storage loss; product notice/recovery for arbitrary corruption is not. |

**Proposed alternatives (not approved)**

- Pools: **≤10** if hook-level exhaustion reporting is required, or **≤11** only
  if a non-zero CLI exhaustion error is acceptable. Design options, not caps.
- Larger pools: separately authorized bounded continuation preserving the
  original request without replaying completed side effects.
- Child association: document the fixture token contract, or later investigate
  supported parent-message/tool-call association; never present the token
  convention as a product API.
- Recovery: keep explicit chooser action; shared broker or settle-in-disposer for
  reload; adopt auto-mount only after a supported API is confirmed.
- Catalog loss: explicit registry/config removal plus reload or inventory
  discovery; treat `/v1/models`-only mutation as simulated.
- Partial output: idempotency keys or a durable tool-result journal for
  non-idempotent tools.

**Unverified or not integrated:** general plugin-only continuation; every pool
≤11 and exact-11 exhaustion; external `/v1/models` discovery and core removed-model
dispatch; tool-invocation-to-child association; cross-client same-session races;
automatic chooser mounting and browser/desktop choosers; Gate 6 native TUI/subagent
integration; arbitrary DB corruption; general exactly-once side effects;
configuration layering, packaging, migration, distribution quality, UI polish.

## 7. Checker, tests, and integrity

The checker remains the unchanged all-pass contract. Observed on the current tree:

```text
$ python3 validation/check_results.py validation/results
FAIL gate 1: status is 'fail', expected 'pass'
FAIL gate 1: case 'new_session_real_model' status is 'fail', expected 'pass'
FAIL gate 1: case 'mixed_origin_same_session' status is 'fail', expected 'pass'
FAIL gate 4: status is 'fail', expected 'pass'
FAIL gate 4: case 'pool_twelve_first_eleven_fail' status is 'fail', expected 'pass'
exit status 1
```

Exit `1` is correct: only retained Gate 1 history and current Gate 4 fail. No
gate file is missing and no `ALL GATES PASS` output exists.

Fresh unit-suite verification for this report task (no gate rerun):

```text
$ python3 -B -m unittest discover -s validation/tests -p 'test_*.py' -v
Ran 26 tests in 1.077s
OK
```

Gate result hashes (unchanged by this task):

| File | SHA-256 |
| --- | --- |
| `validation/results/gate0.json` | `3f95145c990bfea16721bc359ea5f0f8994bb8b204673df16d268a9ac1b05e4a` |
| `validation/results/gate1.json` | `01b5850a35f943eab87d20313be4a9934fa8dc649ed7a4fe9b41f75a79fa3d1c` |
| `validation/results/gate2.json` | `de882e4edcf99f40b90f08e7d3744e60fd38afefd01ffdd604e863c6b3d83a90` |
| `validation/results/gate3.json` | `9e4d79d2c338562a289a7d71d534cac2fd79d7e7588b38d10adc882c0e8f6c16` |
| `validation/results/gate4.json` | `1658085d62937aa8d907eeca4d48d24ffb0ee8d7b1ed7e122ca8126a2765e2d6` |
| `validation/results/gate5.json` | `f1cbc956a20a6a959e73bff0b5534be6f0be29dcbbced48aee91cb8612213e0b` |
| `validation/results/gate6.json` | `242d0dc7a1755fb94c064cc8c6d725a2cc1990d002345fde8bee8d1023c263b8` |
| `validation/check_results.py` | `bac011d31192aeb69f9d5eacd542292c4453641f6cda2026ee68c937f79319c8` |
| archived prior report | `bd379368305e5403e6fff1e489dcad3cb643ea1ba31a716af2dad897fb204696` |

Reproducible artifacts: exact commands, retained gate JSON, per-case
`summary.json`/`requests.json`/hook and TUI logs, and plan-workspace baselines and
manifests. Runtime roots were removed after evidence copy. Safety aggregate:
fake loopback only, deny-all-except-`fake`, sanitized environment, private
servers/TUIs, bounded teardown, and no active-state/credential/DB-write/install/
Git/paid-call action. One transient Gate 3 process/root stall was disclosed,
isolated, terminated, removed, and not used as evidence. One Gate 6 development
rerun logged a harmless fake-provider broken pipe; the final clean run passed.

## 8. Artifacts

- Current report: `validation/VALIDATION-REPORT.md`
- Archived prior report: `validation/results/evidence/pre-resumption-VALIDATION-REPORT.md`
- Task report: `.superpowers/sdd/2026-10-26-modeltier-validation/resumed-final-report.md`
- Review package: `.superpowers/sdd/2026-10-26-modeltier-validation/resumed-final-report-review-package.md`
- Baseline: `.superpowers/sdd/2026-10-26-modeltier-validation/resumed-final-report-baseline.json`
- Gate reports/reviews: `task-3-*` … `task-7-*` plus Task 4/5 docfix notes and
  reviews in the plan workspace. Source/result/evidence: `validation/`.

## 9. Decision and status

Validation is complete for the authorized scope with the limitations above. The
revised user intent is not blocked by the Gate 4 functional failure: document and
propose alternatives rather than halt the whole effort.

There is no active `STOP: product implementation planning is not authorized`
demand, and no false `ALL GATES PASS`. Accurate statements: calibration and four
gates passed within stated fixture scopes; Gate 1 is accepted historical failure;
Gate 4 is a current tested-adapter failure with five narrower passes; overall
result is **validation completed with documented limitations**; product
implementation is **not authorized** by this validation-only work. Any product
plan, cap, automatic chooser UX, general child-association mechanism, or broader
continuation design needs a separate explicit user decision and, where relevant,
new authorized research or validation.
