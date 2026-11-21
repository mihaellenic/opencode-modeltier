# Delegation benchmark

One bounded, opt-in comparison: the same tiny task run twice with the same primary agent
and model — once with native `subagent` delegation available, once solo (denied at tool
level). Reports whom the primary agent delegated to, how often, and the token delta only
when both arms pass grading and telemetry is complete. One pair is an observation, not
statistical evidence.

Not a task suite, CI gate, dashboard or cost accounting.

```sh
bun run benchmarks/delegation/run.ts --agent <agent> --model <provider/model>
# optional: --sub-model <provider/model> (model for the coder/tester subagents, default ollama-cloud/glm-5.3-flash)
# optional: --keep (keep scratch dirs), --timeout-ms <ms> (turn timeout, default 300000)
# optional: MODELTIER_BENCH_HOST=<path> to pin the opencode binary (Bun does not PATH-resolve on exec)
```

Requirements: the named agent and provider/model must come from the operator's own
auth/model configuration. No config is copied; only credentials are seeded. The runner reads,
read-only, the operator's active credential for the providers of the chosen models (the text
before the first `/` of `--model`, plus `--sub-model` in the treatment arm) and posts it into
each arm's scratch DB before the run. The operator DB is never written back, scratch DBs are
deleted when the arm ends, and an OAuth refresh inside an arm is not propagated. A `tsc` must
be available for grading (`bun install` provides one). Exit code is nonzero when either arm
fails.

## What each arm does

- Every arm gets a fresh scratch root (config, cache, state, DB, fixture copy, private
  loopback `opencode serve` on an ephemeral port with a random Basic password) and a fresh
  root session. Sessions are settled via the wait endpoint plus descendant job settlement
  before anything is measured.
- Fixture (written into the scratch project): six independent type-utility stubs
  (`routes.ts`, `readonly.ts`, `paths.ts`, `camel.ts`, `tuple.ts`, `pick.ts`) plus a required
  agent-written `typetests.ts`. The prompt is pinned, byte-identical in both arms, says that the
  subagents `coder` and `tester` are available and lets the primary agent decide whether to use them.
- Both arms define the same config subagents `coder` (implements one assigned file) and `tester`
  (writes and runs type tests), neither of which may delegate further. Shell is denied except
  `tsc*`, via top-level `permissions` so the rule also covers subagents. The shell tool's action
  is `shell`, not `bash`. The effective rules are not visible in `GET /api/agent/<id>`; verified
  by observing the tool list a model receives (tool hidden only when the last matching rule is
  `<action> * deny`).
- **Treatment** allows `subagent` (tool offered, lists `coder`, `tester`, `explore`, `general`).
  Nothing forces delegation.
- **Solo** ends with `subagent * deny` (hides the tool) plus a process-level `tool.use`
  `subagent:*` policy that never grants.

## Grading

Type-checking only, never executed. The candidate files' exports are checked against
harness-owned assertion copies (type-level `Equal` checks) in a scratch tsconfig; nothing
inside the agent workspace can influence grading. Policy lints reject symlinks, unexpected
source files, TS suppression directives and imports; `typetests.ts` may only `import type`
from the six modules, needs at least six assertions and must cover every module and type-check. A stub fails; a reference solution
passes; assertions live in `fixture.ts`.

## Measurement

Source is persisted V2 data only: messages via `GET /api/session/{id}/message` and the
session tree via `GET /api/session?parentID=…`, recursing from the exact root ID.
Unrelated sessions, transcripts and credentials never enter the report.

- `executed` is the provider-executed flag and `time.ran` is pre-permission; neither proves
  dispatch. Delegation is counted from terminal tool state only: completed or error
  settlements with a child session linked via state metadata, matched against the actual
  child tree. Denied calls, input-invalid failures and unresolved unknowns are never
  counted as executed; unknowns mark telemetry incomplete.
- Usage keeps input, output, reasoning, cache read and cache write per agent; the
  canonical total is their sum, not billing. Each completed assistant message is counted
  once; auxiliary title/compaction usage is excluded by design.
- The delta (treatment minus solo, tokens, and percent of solo) is printed only if both
  arms pass grading, the treatment executed at least one delegation, the solo arm has zero
  child sessions, observed primary agent/model match on both sides, and no telemetry is
  incomplete. Otherwise the runner names the reasons and prints no delta.

## Cost

USD from token usage only. `prices.json` is a committed price table (per 1M tokens: input,
cacheRead, cacheWrite, output, with source URLs and `fetchedAt`) built from Z.ai list prices:
GLM-5.3 $1.40/$0.26/$4.40, GLM-5.3-Flash $0.15/$0.03/$0.50. Update it by hand and bump
`fetchedAt`; the runner never fetches prices.

- Each message is priced with the model that produced it. With `--sub-model` (default
  `ollama-cloud/glm-5.3-flash`) the treatment arm's `coder`/`tester` subagents run on it while
  the primary keeps `--model`; solo runs everything on `--model`.
- Reasoning tokens are billed at the output rate. A model with no entry makes cost
  `unavailable` — no fallback, no guess. Provider subscription/hosting fees (e.g.
  ollama-cloud) are not modelled.
- The report prints per-arm cost, the per-model split, and the delegate-minus-solo cost delta
  (same conditions as the token delta).

## Tests

Offline, deterministic, no live spend: parser/comparison coverage for native success with
`executed:false`, denied and unattributed calls, resumed children, duplicates, nested
descendants, unrelated sessions, malformed/missing/unsettled usage, model divergence and
baseline leaks, plus fixture grading end-to-end (`tsc` against stub and reference
solution). Run with `bun test benchmarks/delegation`.

`preflight.ts` starts an arm and exercises the session/tree/settlement APIs without any
model call. The runner itself is opt-in only.
