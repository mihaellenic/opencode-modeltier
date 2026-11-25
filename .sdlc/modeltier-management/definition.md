# Definition: ModelTier management command

## Metadata

- Feature ID: modeltier-management
- Artifact version: 1
- Status: complete
- Source revision: 728d08c (dirty worktree, including the existing dashboard)
- Dependencies: none
- Approval: 2026-11-24, chat choices “Preview every edit” and “Yes, approve” on the restated scope
- Deliberate skips: none
- Model tier: frontier, configuration can redirect model requests and conversation data; not applied

## Request

Make `/modeltier` a natural-language setup and management command, not just a stats view. Keep the existing stats dashboard accessible separately.

## Discovered context

- The working tree registers `/modeltier` in the TUI as a read-only stats page (`src/tui.ts`, `.sdlc/modeltier-dashboard-mvp/definition.md`).
- `src/config/tiers.ts` and `src/config/agents.ts` implement tier and agent config discovery. Project tier pools can replace global pools and change which providers receive future conversation data (`README.md`).
- OpenCode documents a server-side command transform with a session and prompt, and access to the model and agent registries. Support on the repo's pinned host must be checked separately (`package.json`, OpenCode server plugin reference).

## Decisions made for you

- Use OpenCode's normal command and session flow for natural language; do not invent a second chat or model provider.
- Prefer runtime-derived context from the same readers used for routing, rather than asking the model to guess paths, precedence, or available model IDs.
- Bind approval to a concrete preview; reject missing, stale, or mismatched approvals rather than letting natural-language interpretation grant write permission.

## Requirements and acceptance criteria

- R1: Bare `/modeltier` is a read-only review. Show effective tiers and their sources, relevant agent assignments and overrides, available models or unavailable references, and concrete next steps.
  - AC1: A fake-provider TUI check with missing, inherited, overridden, and invalid config shows the appropriate status and makes no file changes.
- R2: `/modeltier <free-form request>` can initialize or repair tier files, edit pools, and update agent tier assignments in project or global scope. Clarify consequential ambiguities; do not guess model IDs or silently choose a different scope.
  - AC2: A real-host fake-provider command invocation preserves arbitrary user text and can preview a tier initialization plus agent assignment. Unit checks cover project/global paths, merge precedence, and missing models.
- R3: Every config write requires previewing the exact proposed changes and waiting for explicit approval; revalidation must prevent applying a stale or different change. Unrelated settings, comments, and agent text must be preserved. Report failures and say when changes take effect.
  - AC3: Tests show zero writes before confirmation, on cancellation, on stale/conflicting input, and outside approved destinations; a valid approval applies only the previewed changes.
- R4: `/modeltier-stats` still opens the existing read-only dashboard. This feature changes neither credentials/provider settings nor existing session bindings.
  - AC4: Update the existing dashboard smoke test only for the entrypoint rename, and verify sidebar and routing regressions independently.

## Scope

- In: command, current config and model context, project/global ModelTier config and `modelTier` assignments, preview/apply flow, stats rename, docs and tests.
- Out: plugin installation, credentials and provider settings, rewriting unrelated agent content, modifying existing bindings or routing policy, committing or publishing.

## Assumptions

- The host can expose a server-registered command with free-form text. Verify on the pinned host; if unsupported, report the limitation rather than shipping a dead command.

## Unresolved questions

- None about requested behavior. Host integration and write safety remain to be assessed.

## Complexity and risk

- Complexity: complex, spanning command integration, effective config discovery, scoped edits, approval, and live-host tests.
- Risk: high, because a config write can affect future provider selection across projects.

## Routing

- Final: assessment and strategy required, no skips, risk-specific verification required.
- Next phase: assess.
