# Definition: ModelTier `/modeltier` dashboard MVP

## Metadata

- Feature ID: modeltier-dashboard-mvp
- Artifact version: 1
- Status: complete
- Source revision: 728d08c (worktree dirty: benchmarks/delegation/{host,measurement,run}.ts, unrelated)
- Dependencies: none
- Approval: explicit user acceptance: 2026-11-21, chat message "proceed. and apply all recommended model tiers please"
- Deliberate skips: none
- Model tier: standard, medium risk and moderate complexity, define default; not applied

## Summary for you

- New read-only `/modeltier` page in the OpenCode TUI. Per tier and model it shows how many times ModelTier selected that model (initial picks plus fallback switches), from the existing `modeltier.log`.
- Scope is global by default; `g` toggles to the current project.
- Not in the MVP: Failed calls, Completed calls, event journals, request-kind classification. This is a deliberate cut of the October design.
- The sidebar widget and routing stay unchanged.
- Done means unit tests, build, pack check and a live PTY run on pinned host 2.1.4.
- Still yours: approve this definition.

## Request

"I want to implement the mvp of the dashboard." Answers given in chat: MVP = log-based page; scope = global plus project toggle; success bar = unit + build + pinned 2.1.4 PTY run.

## Discovered context

- Full dashboard design exists, with gates E1-E4 and R1-R9, none run: `docs/superpowers/specs/2026-10-27-modeltier-dashboard-design.md`, plan `docs/superpowers/plans/2026-10-27-modeltier-dashboard.md`.
- Sidebar widget already ships per-session tier counts via RPC `modeltier-routes.counts` over `modeltier.log`: `src/route-counts.ts`, `src/route-counts-rpc.ts`, `docs/superpowers/specs/2026-11-21-modeltier-sidebar-design.md`.
- `src/tui.ts` (97 lines) is the existing TUI entry; build entrypoints are `src/server.ts` and `src/tui.ts`; `package.json` exports `./server` and `./tui` (`scripts/build.ts`, `package.json`).
- Log records: `selection` carries `sessionID, agentID?, tier, model, pool, source`; `fallback` carries `sessionID, tier, from, to`. Neither carries a project or directory (`src/hooks/prompt.ts:129-142`, `src/hooks/retry.ts:75`).
- Log path is `$XDG_STATE_HOME or ~/.local/state` + `/opencode/modeltier.log` (`src/log.ts`).
- Checks: `bun run check`, `bun run build`, `bun run check:pack`, `bun run test:e2e`; pinned host 2.1.4 via `scripts/install-host.ts`; PTY harness in `validation/harness/`, example `validation/gates/sidebar_counts.py` (`package.json`, `validation/`).
- No `.sdlc/` features existed before this one.

## Decisions made for you

- Data source is the existing `modeltier.log`, read-only, streamed | why: no routing or storage change, matches your answer | overrule by: asking for journals.
- Reuse the sidebar's server-side RPC pattern with a new method returning per-(tier, model) counts and a scope argument | why: proven pattern, no new dependency | overrule by: naming another transport.
- Project scope is resolved host-side by mapping log sessionIDs to the current project via host session lookup; sessions the host no longer knows are excluded from project scope with a visible note | why: log lines have no project field and changing log format is out of scope | overrule by: allowing a log schema change.
- Fallback counts attribute to `(tier, to)`; initial picks to `(tier, model)` | why: those are the fields the log carries | overrule by: asking for different attribution.
- Rows follow the current merged tier config order, zeros shown; pairs found in the log but not configured go in a separate "unconfigured" section | why: spec 5.7, preserves history | overrule by: asking to hide them.
- Unreadable log or missed RPC deadline shows "unavailable", never zeros or stale values | why: same rule as the sidebar | overrule by: asking otherwise.
- Keys: `g` scope, `r` refresh, `q`/`esc` close | why: spec section 8 | overrule by: naming keys.

## Requirements

- R1: As a user, I run `/modeltier` (slash or palette) and a read-only page opens showing, per configured tier and model, "Times selected".
- R2: The count equals logged `selection` plus `fallback` events for that tier/model; restores and reroute failures are not counted.
- R3: As a user, the page starts at global scope and `g` toggles to current project, with the active scope labeled.
- R4: As a user, a model that ran in the current session but whose count is zero still appears; zero rows are shown.
- R5: As a user, if the log is missing the page says nothing has been recorded; if it is unreadable or the read times out, the page says unavailable. Neither shows fake zeros.
- R6: The page is read-only: opening or refreshing it never changes routing, bindings, markers or the log, and the existing sidebar widget behaves as before.
- R7: The page labels the numbers as selection counts from the log, not usage, failures or billing.
- R8: Closing with `q` or `esc` returns to the previous view.

## Acceptance criteria

- AC1 (R1, R8): `/modeltier` opens the page in the pinned 2.1.4 TUI; `q` and `esc` return to the prior view.
  - Check: PTY run on host 2.1.4 with loopback fake provider, extending `validation/harness/`.
- AC2 (R2, R4): With a fake-provider run producing one marker selection and one fallback, the page shows 1 for the selected tier/model and 1 for the fallback target; unconfigured models are 0.
  - Check: unit tests on counting fixtures plus the PTY run.
- AC3 (R2): Log lines of other kinds (restore, reroute failure) change no count.
  - Check: unit test.
- AC4 (R3): Two sessions in different projects: global shows both; project shows only the current project's; scope label changes on `g`.
  - Check: PTY run with two project directories, plus unit test for the filter.
- AC5 (R5): Missing log shows the empty state; unreadable log and a missed deadline show unavailable; no zero rows in any of these.
  - Check: unit tests and one PTY case.
- AC6 (R6): Routing decisions and the log are identical with the page opened or not; the sidebar widget tests still pass.
  - Check: existing routing e2e and sidebar tests pass unchanged; PTY run shows no new log lines from opening the page.
- AC7 (R7): Page text states the counts are selection counts from the log, not usage.
  - Check: screen capture in the PTY run.
- AC8 (all): `bun run check`, `bun run build`, `bun run check:pack` pass and pack contents include the new RPC and page code.
  - Check: those commands.
- AC9 (R1-R8): Evidence records host version 2.1.4 from `scripts/install-host.ts`, not the global host.
  - Check: host version in run output.

## Scope

### In scope

- `/modeltier` page, RPC method, project-scope resolution, tests, build and pack wiring, a PTY validation gate, README section.

### Out of scope

- Failed calls and Completed calls, event journals, host-event collection, request-kind classification, exhaustion tracking.
- Session-highlight of the current model, historical-pair analytics beyond the unconfigured section, charts, time filters, reset, retention or rotation.
- Changing routing, bindings, log format, or the sidebar widget.
- Commits, publishing, dependency changes (none authorized).

## Assumptions

- A1: Host session lookup can map a sessionID to the project/directory on 2.1.4 | status: unresolved | if wrong: project scope cannot be exact; fall back to asking you whether to add a project field to log records.
- A2: A TUI entry can register a `/modeltier` slash command and page on 2.1.4 (design gate E1, never run) | status: unresolved | if wrong: the feature is blocked and returns to you; no flat-dialog downgrade.
- A3: Old log records lack project data and map only through live host lookup | status: confirmed (`src/hooks/prompt.ts:135`, `src/hooks/retry.ts:75`) | if wrong: n/a.
- A4: Counts reflect only what the log still retains | status: confirmed (sidebar spec) | if wrong: n/a.
- A5: "Project" means the host's project, not worktree | status: unresolved | if wrong: counts for a worktree pair may merge or split unexpectedly.

## Unresolved questions

- none (A1, A2 and A5 are technical and get settled in assessment).

## Complexity and risk

- Complexity: moderate, because it adds an RPC, project resolution, a TUI page and build/pack wiring across several files with a live-host check.
- Risk: medium, because it adds a user-facing host surface on a pinned host whose slash-command and session-to-project behavior is unproven. It is read-only and does not touch routing, which keeps it from high.

## Routing

- Routing status: final
- Assessment: required
- Strategy: required
- Review: standard
- Justification: medium risk, any complexity, per the lifecycle routing table.
- Next phase: assess (after you approve this definition)
