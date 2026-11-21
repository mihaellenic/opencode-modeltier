# OpenCode delegation benchmark

Status: approved. Implementation in progress; runner code in `benchmarks/delegation/`.

## Intent and scope

Run one small coding task with delegation available and again with the same primary agent working solo. Report whom the primary agent actually called, how often, and the token difference if both runs solve the task and can be compared. One pair is an observation, not statistical evidence.

Non-goals: a task suite, CI gate, dashboard, routing changes, or cost accounting. Anti-goals: treating a failed solution, a no-delegation treatment, a leaky baseline, or missing usage as evidence of token savings.

## Approaches

1. **Standalone runner (chosen).** One opt-in command controls both runs, grades them, and reads the persisted data. More work up front than manual comparison, but it makes repeat runs and comparison rules consistent.
2. **Manual session comparison.** Less code, but the operator has to match settings, find child sessions, and reconcile usage and grading for every pair.

## Runner and controls

Keep a lean Bun/TypeScript runner and its instructions under `benchmarks/delegation/`. The README there will document one command for the pair:

```sh
bun run benchmarks/delegation/run.ts --agent <agent> --model <provider/model>
```

Require an explicitly named configured primary agent and OpenCode provider/model. No new dependencies, production code changes, global config edits, or checked-in results. Keep this separate from the [existing validation harness](../../../validation/README.md#L14-L19), which allows only the local fake provider.

Use one tiny synthetic fixture with two independent bugs in separate files. Give both arms byte-identical task prompts, fresh clean copies of the fixture, and fresh root sessions. Use the same primary agent, requested model, effective settings except for the delegation permission, and validator.

- **A — delegation available:** allow native `subagent` calls and leave normal ModelTier/OpenCode routing in place where configured. Do not force calls.
- **B — solo:** deny the native `subagent` tool through a run-local OpenCode V2 tool-level permission. Disable or exclude alternate delegation channels identically in both arms. Verify zero delegation tool executions and zero child sessions in B; report detectable denials that never executed separately.

Grade both outputs with the same deterministic, harness-owned checks outside agent-modifiable files. Do not trust tests or success claims supplied by the agent.

## Measurement and comparison

- **Source:** OpenCode V2 persisted message tool state and assistant usage, plus session parent edges. Start from each exact root ID and recurse via `/api/session?parentID=...`; exclude unrelated sessions. Do not use agent self-reports or ModelTier logs.
- **Delegation:** count each distinct executed native `subagent` invocation on the root by its tool-input target. Executed failures and resumes count as calls and are broken out; a reused child is not a second unique child. Keep child-session counts separate. Do not count denials that did not execute.
- **Usage:** count each completed reported assistant usage entry once. Show root and descendant usage separately, with descendants identified by agent and session ID, plus the combined arm totals. Record requested primary agent/model separately from observed root agent/provider/model. Retain input, output, reasoning, cache read, and cache write; their sum is the OpenCode token total for this comparison, not billing. Auxiliary title and compaction usage is outside scope.
- **Output:** print aggregates and identities only, no transcripts or credentials. Include per-arm quality and telemetry status. When comparable, show treatment minus solo for combined tokens, in tokens and as a percentage of solo when solo is nonzero. Suppress deltas if either arm fails its quality checks, A has zero executed delegation, B leaks delegation, actual primary provider/models are incompatible, or telemetry is incomplete. Name the reason instead of treating missing data as zero.

## Left for the plan

Verify the target OpenCode build's invocation transport, permission precedence, persisted call/denial/resume and usage fields, parent filtering and pagination, and completion semantics before relying on them. The exact transport, fixture contents, bounds, and cleanup are plan details. If normal routing changes the observed primary provider/model between arms, do not override routing or report a delta. Effective permission enforcement and telemetry sufficiency are unverified here.

Add offline deterministic parser/comparison tests for unrelated sessions, repeated/native calls (including failures and resumes), nested children, usage errors, baseline leaks, and failed validation. Run one bounded opt-in live smoke only if a provider is available and the user approves it.
