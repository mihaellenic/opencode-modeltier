# Assessment: ModelTier management command

## Metadata

- Feature ID: modeltier-management
- Artifact version: 1
- Status: complete
- Source revision: 728d08c (dirty worktree, including the existing dashboard)
- Dependencies: definition.md v1
- Deliberate skips: none
- Model tier: frontier, configuration writes can redirect future session data; not applied

## Observations and impact

- `src/tui.ts:226–255` registers the current slash name independently of the page route. The stats surface can be renamed without changing its RPC, calculation, or sidebar. `validation/gates/dashboard_page.py` keys on the existing name and title. These files contain pre-existing work.
- `@opencode/plugin` is pinned at 2.1.4 in `package.json`. Its installed `dist/promise/command.d.ts` offers `ctx.command.transform`, with session ID, prompt and delivery. OpenCode's server docs show submitting the expanded text to the session. Runtime autocomplete, argument transport, and patch display on 2.1.4 still need evidence. The host on PATH is 2.4.1, not pinned evidence.
- `src/config/tiers.ts:93–166` applies JSON/JSONC collision checks and makes an invalid project file block all tiers. Review needs each layer independently as well as the merged result. `parseTierFile` diagnostics can quote invalid entries; do not forward those raw to the model.
- `src/config/agents.ts:85–145` merges supported global/project JSON/JSONC and Markdown sources across several directories and fails closed on invalid input. An edit must account for winning and shadowed declarations, without transmitting arbitrary config or unrelated agent prompts.
- `src/server.ts:139–165` builds an enabled model catalog excluding ModelTier markers. `src/server.ts:251–333` refreshes the overlay on agent updates. Management must report whether reload is necessary; no edit should touch an existing binding.
- `package.json` defines `check`, `build`, `check:pack`, and `test:e2e`; `validation/gates/dashboard_page.py` provides a PTY example. No validation runs were performed in this phase.

## Risks and required checks

| Risk needing review | Required evidence |
|---|---|
| Unapproved or redirected write | Model cannot write through the management interface; apply is an explicit user action tied to the exact preview and scope. Test absent, wrong-session, stale and replayed approval, invalid targets and symlinked paths. |
| Configuration integrity | Verify minimal JSONC/frontmatter edits, collision and malformed-input handling, stale-source detection, and visible outcomes when a multi-file write cannot complete. |
| Provider routing and privacy | Inspect model context for credentials, raw file content, agent bodies, and raw diagnostics; confirm provider IDs are validated and current bindings stay unchanged. |
| Host and dashboard compatibility | PTY checks against the pinned host for command invocation, argument round-trip, confirmation and the renamed stats view; check, build, pack and loopback acceptance suite. |

## Routing

- Observed risk: high; observed complexity: complex. No change to the approved definition.
- Assessment complete; strategy required; no skips. Verification requires review of each risk above.
- Next: strategize; promote host API behavior to a first implementation gate.
