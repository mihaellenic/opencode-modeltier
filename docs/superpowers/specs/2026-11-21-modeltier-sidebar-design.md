# ModelTier sidebar widget

This records the original exact-session design. The shipped sidebar also counts same-directory
descendants and follows tier definition order; see [Sidebar](../../../README.md#sidebar) for the
current behavior.

Status: implemented. Build, pack, unit and existing routing e2e checks pass (see Verified). The live-product sidebar PTY check is still pending a separate tester and is not claimed as passed. Revised after the first proposal (active session's tier) was rejected. Separate from the October dashboard and footer specs, which stay unchanged. The dashboard overlaps on counts only; this is a different, much smaller UI.

## Goal

A compact, read-only native widget appended to the existing sidebar. It shows recorded routing counts grouped by observed tier for the current session only.

## Approved choices

- Session scope: the current session's exact ID.
- Counted records: initial picks (`selection`) and acknowledged fallback switches (`fallback`), grouped by observed tier.
- Not counted: restore, reroute failures.
- No cross-session or child-session rollups.
- Source: existing `modeltier.log` records, read-only. No routing hook or storage changes.
- Persistence: counts survive restart and session reopen for as long as the log retains the records.
- Meaning: diagnostic counts of recorded events, not billing, usage, or a complete routing history.
- Unreadable log: the widget is unavailable. It never shows another session's stale values.
- No history list or last route. Heading unchanged.

## Scope

- Appended to the existing sidebar through the public host TUI API. No replacement of sidebar content.
- Counts only records attributed to the exact current session ID. No host-wide or per-project aggregation. Child sessions are not rolled up into the parent; a child shows only its own counts when current.
- One heading line: `ModelTier · current session`. Each tier and its count gets a separate row.
- No last route, history list, or per-agent or per-model breakdown.
- Nothing recorded yet: a single line, `No routing yet`.

## Preview (illustrative, not rendered output)

```
ModelTier · current session
fast       3
balanced   2
deep       1
```

Tier labels and counts are illustrative.

## Non-goals

- No active-session tier display.
- No buttons or other controls.
- No config changes.
- No routing side effects. The widget only reads; it never writes bindings or markers and never influences selection.
- No restore or reroute-failure counts.
- No routing hook or storage changes.

## Data

Counts come from the existing `selection` and `fallback` events:

- `selection` is logged from `src/hooks/prompt.ts`.
- `fallback` is logged from `src/hooks/retry.ts` after an acknowledged switch.

Other record kinds (restore, reroute failures) are ignored. Counts are bounded by log retention and are diagnostic only.

### Server read

- The server reads the append-only log as a stream, keeping a bounded per-session byte cursor.
- The first scan is O(log size). Later reads continue from the cursor.
- Resource caps exceeded: the result is unavailable, not partial.
- Arbitrary manual in-place rewrites of the log are not supported.
- Same-location exact-ID server RPC: `modeltier-routes.counts`. The TUI asks for one session ID and gets that session's counts only.
- The client applies a 3s deadline; a missed deadline is unavailable.

## Failure behavior

If the log cannot be read, a resource cap is hit, or the RPC misses its deadline, the widget shows unavailable. It does not keep or display values from a previous session or a stale read for another session. Never show the previous session's counts while the newly current session loads. A read failure must not throw into the host, break the sidebar, or affect routing or fallback.

## Dependencies

- No new runtime dependencies. Existing: `jsonc-parser`, `yaml`.
- Dev dependencies, exact pins matching the host: `@opentui/solid` 0.6.8, `solid-js` 1.9.15. The host supplies them at runtime; they are not bundled or listed as runtime dependencies. Pinned `@opencode/plugin` / `@opencode/client` are at 2.1.4.

## Verified

Current runs:

- Build and pack checks pass.
- `bun test`: 409 pass.
- Pinned existing routing e2e: 26 pass.

Earlier host evidence:

- Sidebar rendering was proven in an isolated OpenCode 2.1.4 PTY with a temporary local plugin, in two working variants: host-transpiled `.tsx`, and `.ts` importing the host's `@opentui/solid/jsx-runtime`. That plugin did not provide the runtime. This was static content only, not the product widget.

Live-product PTY run (`validation/gates/sidebar_counts.py`, pinned 2.1.4, loopback fake provider) passed: session A showed `standard 2` (initial pick plus real fallback), session B `standard 1`, A's count returned after A→B→A switches and after relaunch with `--session A`, and a foreign-session record appeared nowhere.

Not covered by that run: child-session separation, unreadable-log state, log rotation, empty-session text.

## Acceptance

Unit and build items are covered above. The live-product PTY items remain pending.

- Repo Bun checks: `bun run check`, `bun run build`, `bun run check:pack` (pack contents include the TUI entry).
- Unit tests for counting and formatting: empty log, multiple tiers, `selection` plus `fallback` tallies, ignored restore and reroute-failure records, unreadable log.
- Exact pinned OpenCode 2.1.4 in an isolated terminal (existing harness under `validation/harness/`, tmux driven) against the loopback fake provider: `ModelTier · current session` occupies one line, each tier has its own row, and no last route is shown. Pending.
- Distinct counts in two sessions in the same project and in a child session. Switch between them and back: each shows only its own counts, including on return; the parent's counts exclude the child's. A session with no recorded routings shows `No routing yet`, never the previous session's counts. Pending.
- Restart and reopen: counts persist while the log retains the records. Pending.
- Unreadable log: the widget shows unavailable with no cross-session stale values, and the sidebar and routing keep working. Pending.

## Files (high level)

- TUI module under `src/` and its export/build wiring (`package.json`, `scripts/build.ts`, `scripts/check-pack.ts`).
- Server-side count read and the `modeltier-routes.counts` RPC.
- Tests under `test/`; a validation gate under `validation/gates/`.
