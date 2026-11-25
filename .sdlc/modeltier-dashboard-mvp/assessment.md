# Assessment: ModelTier `/modeltier` dashboard MVP

## Metadata

- Feature ID: modeltier-dashboard-mvp
- Artifact version: 1
- Status: complete
- Source revision: 728d08c (worktree dirty: benchmarks/delegation/{host,measurement,run}.ts, unrelated)
- Dependencies: definition.md v1
- Deliberate skips: none
- Model tier: standard, medium risk and moderate complexity, assess default; applied (claude-agent/sonnet)

## Observations

- O1: Existing TUI entry registers only a sidebar slot; no page, no command | source: `src/tui.ts:36-97` | result: `ctx.ui.slot({append:"sidebar.content"})` only.
- O2: Host TUI API declares `ui.router.register(page)`, `navigate`, `current`, and keymap commands with `slash: {name}` and `palette` | source: `node_modules/@opencode/plugin/dist/tui/context.d.ts:340-440` | result: types exist in 2.1.4; runtime behavior unobserved.
- O3: Server side already registers an RPC and exposes `ctx.session.get/list` for scope resolution | source: `src/server.ts:333-405` | result: counts RPC `modeltier-routes.counts`, session lookup checks `info.location.directory`, subtree walk capped at 256 sessions.
- O4: The log reader counts `selection`+`fallback` per tier for a session ID set, with caps (tiers 256, record 1 MiB), cursor cache of 4, max 2 concurrent reads | source: `src/route-counts.ts:1-125,140-190` | result: tier-only grouping, no model dimension, no all-session mode.
- O5: Log records: `selection{sessionID,agentID?,tier,model,pool,source}`, `fallback{sessionID,tier,from,to}`; no directory/project field | source: `src/hooks/prompt.ts:129-142`, `src/hooks/retry.ts:75` | result: model available on both; project only via live host lookup.
- O6: Log is global per user, one file shared by all plugin instances | source: `src/log.ts:7-10`; `~/.local/state/opencode/modeltier.log` exists | result: global scope is simply all records; project scope needs session→directory resolution per distinct sessionID.
- O7: Build has two entrypoints and `check-pack` allow/require lists name only `dist/server.js`, `dist/tui.js` | source: `scripts/build.ts`, `scripts/check-pack.ts:3-20` | result: a new RPC definition can live in the existing bundles; no new dist file is required if page code stays in `tui.ts`.
- O8: Existing tests cover counts reader, tui formatter, package shape | source: `test/route-counts.test.ts`, `test/tui.test.ts`, `test/package.test.ts` | result: unit layer exists to extend.
- O9: PTY acceptance exists for the sidebar with fake provider on pinned 2.1.4 | source: `validation/gates/sidebar_counts.py` (docstring) | result: template for the dashboard gate; needs `MODELTIER_E2E_OPENCODE` from `scripts/install-host.ts`.
- O10: `bun run check`, `build`, `check:pack`, `test:e2e` defined | source: `package.json` scripts | result: runnable; not run here.
- O11: Tier configuration read via `loadTierConfig({globalDir, projectDir})` returns tier `order` | source: `src/server.ts:380` | result: tier order available; per-tier model pools come from `loadTiers` (`src/config/tiers.ts`, not read in detail).

## Affected areas and impact

- `src/route-counts-rpc.ts`: new RPC method (or definition) with scope input and per-(tier,model) output | supported by: O3, O4.
- `src/route-counts.ts`: new reader dimension (model) and an all-sessions mode; sidebar reader must stay unchanged in behavior | supported by: O4.
- `src/server.ts`: register the new handler beside the counts handler; project-scope resolver | supported by: O3, O6.
- `src/tui.ts`: add page, `/modeltier` command, key handling, states | supported by: O1, O2.
- `package.json`, `scripts/*`: likely no change (O7); pack check must still pass.
- Tests and `validation/gates/`: new unit tests and one PTY gate | supported by: O8, O9.
- `README.md`: new section | supported by: definition scope.
- Routing, bindings, log format, sidebar widget: not touched (must stay so) | supported by: O3, O5.

## Risks

- Host runtime behavior of router pages and slash commands on 2.1.4 is unproven (design gate E1 never run): the page may not open | affected: yes (O2).
- Project scope correctness: per-session lookup across all logged sessions can be slow or hit the 256 cap; dead sessions cannot be resolved and drop out of project scope | affected: yes (O3, O5, O6).
- Whole-log scan on every open and refresh is O(log size) with no cap other than record size | affected: yes (O4, O6).
- Read-only / non-interference: a handler error must not reach routing; registration must stay non-awaited as today | affected: yes, mitigated by existing pattern (O3).
- Terminal injection through tier and model names in the log | affected: yes; `formatTierLabel` sanitizer exists and must cover models (O1).
- Misleading numbers: selection counts presented as usage | affected: yes; covered by R7.
- Security/auth/data integrity: no writes, no credentials, local file read only | affected: no.

## Unknowns

- Whether `Page`/`Destination` shapes and keyboard capture work as typed on 2.1.4 | would be settled by: first chunk spike in the PTY harness | limitation: no runtime evidence yet.
- Whether `ctx.session.get` resolves ended or old sessions on 2.1.4 | would be settled by: PTY run with an old session | limitation: project scope completeness unproven (definition A1).
- Whether "project" equals host project or directory (A5) | would be settled by: same harness check | limitation: worktree pairs.
- Per-tier model pools source for configured rows | would be settled by: reading `src/config/tiers.ts` in strategy | limitation: none for risk.

## Risk and complexity

- Definition said: risk medium, complexity moderate
- Observed: risk medium, complexity moderate, because the feature is read-only and reuses a proven RPC/log pattern, but depends on unobserved host page/slash behavior and a bounded-but-unmeasured whole-log scan.
- Change from definition: none

## Required checks

- `bun run check` (biome, typecheck, `bun test`) | covers: R2, R3, R4, R5, R6 | availability: runnable
- Unit tests: model-dimension counting, other event kinds ignored, scope filter, missing/unreadable log, caps | covers: R2, R4, R5 | availability: runnable
- Unit test: terminal-control sanitization for tier and model names | covers: R6 injection risk | availability: runnable
- Negative test: handler failure does not reach routing; sidebar RPC results unchanged | covers: R6 | availability: runnable
- `bun run build` and `bun run check:pack` | covers: AC8 | availability: runnable
- `bun run test:e2e` (existing routing e2e) | covers: R6 non-interference | availability: runnable with `MODELTIER_E2E_OPENCODE` from `bun scripts/install-host.ts <empty-dir>` (needs registry download authorization)
- New PTY gate on pinned 2.1.4: open via `/modeltier`, counts, `g` toggle across two projects, empty/unavailable states, `q`/`esc`, no new log lines | covers: R1, R3, R5, R7, R8, AC9 | availability: runnable only after host install is authorized

## Routing

- Routing status: final
- Skips still valid: none; invalidated: none
- Strategy: required
- Review: standard
- Definition revision needed: no
- Next phase: strategize
