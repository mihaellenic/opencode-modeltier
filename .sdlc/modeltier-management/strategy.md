# Strategy: ModelTier management command

## Metadata

- Feature ID: modeltier-management
- Artifact version: 1
- Status: complete
- Source revision: 728d08c (dirty worktree, including the existing dashboard)
- Dependencies: definition.md v1, assessment.md v1
- Deliberate skips: none
- Approval: explicit user acceptance, 2026-11-24, “i approve” in response to plan approval request
- Model tier: frontier, configuration changes affect where future conversation data goes; not applied

## Behavior and boundaries

- Bare `/modeltier` shows a deterministic, read-only health review; it does not need a provider call. `/modeltier <request>` passes the user's free-form request and a bounded, sanitized config summary to the active concrete model. Give the model no write tools for this operation. If there is no usable concrete model, explain how to select one and keep local review usable.
- Model output may ask a question, explain, or propose typed changes; it cannot supply paths or execute writes. The server resolves paths and renders the exact preview, including project/global scope and any change to destination providers. Explicit approval, e.g. `/modeltier apply <preview-id>`, is a separate user action, not text evaluated by the model. No hidden approval in the original request.
- Preview state is short-lived, one-use and bound to the originating session and location. Apply must match the previewed bytes and recheck inputs that affect precedence or model availability. Resolve only supported config destinations, refuse unsafe paths or ambiguous sources, and never write credentials or agent bodies. Report actual file and reload outcomes, including any partial failure; do not claim atomicity across files.
- `/modeltier-stats` retains the read-only dashboard. Keep its parser and routing observer code unchanged.

## Ordered chunks

| Chunk | Scope and dependencies | Requirements | Gate and acceptance evidence |
|---|---|---|---|
| 1. Baseline and host contract | No dependencies. Check the pre-existing worktree and fake-provider PTY harness. Prove server command invocation, argument delivery, local review/preview rendering, explicit approval transport and isolated generation on the supported host. | R1–R4 | Record `bun run check` baseline; run focused PTY probes patterned after `validation/gates/dashboard_page.py` on the pinned host. If an API is not present or a preview cannot be rendered reliably, stop before wiring writes. |
| 2. Management context | Depends on 1. Add a shared snapshot of effective tier layers, relevant agent declaration provenance, status and model IDs. Render read-only health without exposing raw config. | R1, R2 | `bun test` with missing, overridden, malformed and unavailable inputs; prove sanitized context with canaries and no file writes. |
| 3. Change planner and applier | Depends on 2. Add typed ModelTier edits, scope-bound destinations, exact diff, preview lifecycle and minimal writes. Cover initialization, config repair that can be safely previewed, pool edits and agent assignments. | R2, R3 | `bun test` on temporary config roots: refuse guessed targets, collisions, stale files and catalog state, replay, cross-session approval, symlinks and unknown models. Verify approved edits preserve unrelated text and any partial failure is reported accurately. |
| 4. Command, stats and integration | Depends on 3. Connect natural-language requests without a write-capable model, wire explicit approval, rename stats registration, update docs and PTY gates. | R1–R4 | `bun run check`, `bun run build`, `bun run check:pack`, `bun run test:e2e`, plus pinned-host PTY evidence for bare review, free-form preview, cancellation, explicit apply, fresh-session routing and `/modeltier-stats`. Use loopback fake provider only. |

## Verification and recovery

Run a risk-specific review after integration covering authorization and path safety, config integrity and partial failure, context/privacy and provider routing, and host/dashboard compatibility. Keep unrun required checks unverified; do not substitute a newer host's results for pinned evidence.

If a gate fails, record the failure and fix forward within scope. Keep existing dashboard changes intact. On interruption, recheck current repo state and evidence before resuming at the first incomplete or invalidated gate. Do not install tools, reset files, stage or publish without separate authorization.

All chunks are recommended `frontier` due to high risk; run inline. No tier was applied by this strategy.
