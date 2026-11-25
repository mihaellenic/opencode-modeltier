# Verification: ModelTier management command

- Feature ID: modeltier-management
- Artifact version: 1
- Status: complete
- Source revision: 728d08c (dirty worktree including the pre-existing dashboard and delegation edits)
- Dependencies: definition.md v1, assessment.md v1, strategy.md v1, execution.md v1
- Deliberate skips: none
- Model tier: frontier recommended for authorization and provider-routing review; not applied

## Requirement mapping

All requirements are in scope. Evidence is current: the recomputed fingerprint matches the final gate.

| Requirement / criterion | Evidence | Outcome |
|---|---|---|
| R1 / AC1 — local read-only review | Management PTY: missing, inherited, overridden, invalid and active-session cases; no writes or provider calls from bare review. Context unit tests verify unavailable references. | verified |
| R2 / AC2 — free-form management | Management PTY round-trips punctuation, initializes a project pool and assigns it to an agent. Planner tests cover global scope, repair, precedence, and missing model IDs. | verified |
| R3 / AC3 — only approved changes | Management PTY proves exact writes, cancellation and replay refusal. Focused tests exercise wrong owner, stale sources, unsafe files, expiry and partial failure. Markdown and JSONC preservation checked. | verified |
| R4 / AC4 — stats, sidebar and routing | Renamed dashboard PTY, sidebar PTY, and pinned routing acceptance pass. Acceptance case (k) preserves the old session's snapshot after a config edit. | verified |

## Evidence

All commands ran from the repository root at revision `728d08c`. For the dirty-worktree context and dependency scope, see [execution.md](execution.md#workspace). The final input fingerprint was `b26ff195be7ab546fa0e36736cad127db16a2b850e458f975c25cdefccc88219`.

- Final execution gates, 2026-11-24T15:48:31.450391Z: `bun run check` (493 tests), build, pack, pinned routing acceptance (26 tests), management PTY (15 checks), and dashboard PTY (18 checks) all passed. Artifacts and commands are in [execution.md](execution.md#chunks).
- Fresh verification, 2026-11-24T15:49:47.394834Z: 61 focused management, TUI and dashboard tests passed. Recomputed input fingerprint and read all three PTY result files; they recorded OpenCode 2.1.4 and all true checks. Sidebar evidence predates the docs and dashboard test synchronization changes only; its source and gate inputs were unchanged.
- The earlier dashboard result with a stale test oracle is retained in execution history and does not count as passing evidence.

## Risk-specific review

Method: manual source/diff review and current negative/positive behavior checks by the executing agent; no independent reviewer. Revision, dirty context, and fingerprint are as above. Reviewed 2026-11-24.

| Assessed risk | Scope and finding | Outcome and limitation |
|---|---|---|
| Unapproved or redirected write | `src/management/{command,server,previews,files}.ts`: generated text has no write tools and cannot authorize itself. Only exact apply syntax can consume a random token tied to the same TUI view, session and plugin location. Paths are server-derived. Tests cover missing, wrong-owner, replayed and stale approval and static symlinks. | verified for approved flows; not a defense against other software already able to act as the local filesystem user. |
| Configuration integrity | `src/management/{plan,files,previews}.ts`: exact preview hash includes inspected inputs, catalog and proposed bytes. Revalidate before writes; stage a sibling file and replace per file. A partial write reports successes and stops. Fixtures preserved comments, explicit model and agent body. | verified for normal concurrent config changes and scoped file writes; not a cross-file transaction or protection from an adversarial filesystem race between syscalls. |
| Provider routing and privacy | `src/management/{command,context,server}.ts`, `src/config/`: outgoing generation has validated ID/config summary only, no credentials, agent bodies or tools. Provider changes are shown before approval. Existing binding behavior passes the loopback routing suite. | verified against the loopback provider; no claims about real-model proposal quality or provider billing. |
| Host and dashboard compatibility | `src/tui.ts`, `src/management/tui.ts`, pinned PTY and packaging checks. Free-form argument round-trip, navigation, preview display, scoped approval and renamed counts all passed. | verified for pinned OpenCode 2.1.4 TUI; other clients and host versions were not tested for management. |

## Result

Verified for the approved scope. No release, install, real-provider test or changes to the user's running configuration were performed. No waivers.
