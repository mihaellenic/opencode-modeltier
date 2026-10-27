# ModelTier validation

This tree contains the isolated validation harness for the ModelTier plugin
design. It is validation infrastructure, not product code.

- `harness/` — stdlib-only helpers for isolated workspaces, the local fake
  provider, process guard/cleanup, and the pseudo-terminal TUI driver.
- `fixtures/` — gate-local OpenCode plugins. Fixtures are independent; a gate
  must not import another gate's script or fixture.
- `gates/` — runnable gate/calibration scripts.
- `tests/` — unit tests for the harness.
- `results/` — copied gate JSON and per-run evidence retained for review.

Every run creates a fresh root beneath
`/private/var/folders/g4/1c3drxkd7099x31fjzffcjjw0000gn/T/opencode`. The guard
rejects any `HOME`, `PWD`, XDG, database, config, or test-home path outside that
root, denies every provider except `fake`, and requires the fake provider's
base URL to be loopback. Inherited credentials, proxy variables, and
`OPENCODE_*` state are stripped before anything is launched.

The target is OpenCode 2.1.4 / source tag `v2.1.4`
(`68bc26b7da1990ce10ffecfbc1e09eb13aa5d824`). Gate 0 is calibration evidence,
not one of the six hard gates. If calibration fails, stop: do not run gates
1–6.

## Current report — 2026-10-26

Current outcome: **validation completed with documented limitations.** Gates 2,
3, 5, and 6 passed within fixture scopes; Gate 1 is a retained historical FAIL
accepted as a limitation; Gate 4 is a current tested-adapter FAIL with five
scoped passes. `check_results.py` correctly exits 1 naming only Gate 1 and Gate 4.
Product implementation is not authorized.

See [VALIDATION-REPORT.md](VALIDATION-REPORT.md). The prior Gate 1 STOP report is
preserved at `results/evidence/pre-resumption-VALIDATION-REPORT.md`.
