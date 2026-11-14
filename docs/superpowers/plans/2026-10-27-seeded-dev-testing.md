# Seeded dev testing implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox syntax for tracking.

**Goal:** Seed the user-approved tier/agent fixtures and expose trustworthy initial-selection evidence.

**Architecture:** Extend the existing standalone shell launcher and its generated temporary JSON configuration; add structured logging to the two new-tier-binding paths of the existing prompt hook. Preserve binding and retry semantics.

**Tech Stack:** Bash, Bun, TypeScript, existing JSONL logger and Bun tests.

**Spec:** `docs/superpowers/specs/2026-10-27-seeded-dev-testing-design.md`

## Global Constraints

- Current checkout only; no new worktrees, commits, pushes, publishing, or unrelated release/CI edits.
- Seed only temporary launcher configuration, never real global/project files; no credential copying or automatic paid requests.
- Preserve standalone server, config/cache/state isolation, shared real login/session data, and target/system-config caveats.
- Use exact pools and agent names in the spec. `MODELTIER_DEV_MODELS` overrides only `standard`.
- A selection log is session-binding evidence, not a successful provider request or usage count.
- No new dependencies, UI/dashboard, request/success counters, retry-policy changes, or weakened tests/checks.

## Review Focus

- Both new tier-binding paths (marker and adopted reservation) must report selections.
- Failed storage/switch and keep/restore/manual paths must not falsely report a new selection.
- Model override must preserve low-cost/premium pools and dedicated helper mappings.
- All three tiers must accept hyphenated names and resolve distinct markers through existing discovery.
- Documentation must account for unavailable providers, persistent bindings, repeated random choices, and lack of request counters.

### Task 1: Seed fixtures and observable selections

**Files:**
- Modify: `scripts/dev-opencode.sh`, `test/dev-opencode.test.ts`
- Modify: `src/hooks/prompt.ts`, `test/prompt-hook.test.ts`
- Modify: `README.md` (manual testing and logging only)
- Optional only if needed for real-host fixture verification: `test/e2e/acceptance.e2e.ts`

**Interfaces:**
- Consumes: existing launcher options and temporary-config generator; `createPromptHook(d: PromptDeps)` and `Logger`.
- Produces: three pools and six agents from the spec; default `test-standard`; one structured `selection` per successfully established tier binding; startup mapping output; manual test recipe.

- [x] Write regression tests for the exact fixture maps, agent modes/tier assignments, default agent, standard-only override, and printed mapping.
- [x] Write regression tests for marker selection and reservation adoption with session/agent/tier/model/pool/source fields; assert no fresh event for keep/restore/manual or failed persistence/switch.
- [x] Run focused tests and confirm failure from missing expected behavior, not setup errors.
- [x] Implement the fixture and logging changes without changing selection/binding/retry behavior.
- [x] Update README with the fixture table, startup/log inspection recipe, helper invocation, distinct-session sampling and fake-provider fallback command. Explain selection counts versus actual request usage.
- [x] Run `bun test test/dev-opencode.test.ts test/prompt-hook.test.ts`, `bash -n scripts/dev-opencode.sh`, and `bun run dev:opencode --doctor`.
- [x] Review this task's actual before/after diff, run `bun run check`, and run `MODELTIER_E2E_HOST_VERSION=2.2.0 bun run test:e2e` against the existing local host with fake provider only. Do not install another host or work around the prior installer cleanup permission denial.
- [x] Report verification evidence and limits; leave changes uncommitted.
