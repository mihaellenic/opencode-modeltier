# Verification: ModelTier `/modeltier` dashboard MVP

## Metadata
- Feature ID: modeltier-dashboard-mvp
- Artifact version: 2
- Source revision: 728d08c (dirty, uncommitted)
- Recorded at: 2026-11-21T18:43:25Z
- Input fingerprint (src, test, scripts, package.json, README.md before this README edit, gate): 3063cd55a9ff633d110779919f99e899477bd0468d7bfef07c29be8d9714c0f9
- Model tier: standard; applied (claude-sonnet-5-5, this session)

## Outcome: VERIFIED on host OpenCode 2.3.2; NOT verified on the pinned 2.1.4

## Evidence
- `bun run check`: 484 pass, 0 fail; `bun run build`; `bun run check:pack`; routing files diff empty.
- `validation/gates/dashboard_page.py` on /opt/homebrew/bin/opencode v2.3.2 (MODELTIER_E2E_EXPECTED_VERSION override), evidence run-20261121T194239.json, 18 of 18 checks true:
  - AC1: q and escape return to the session screen; page opens via `/modeltier`
  - AC2/AC4: global counts equal the log oracle; zero rows shown; `g` shows project-only counts equal to the P2 oracle
  - AC3: foreign record kinds do not change counts (project and global)
  - AC5: missing log shows "Nothing recorded yet", log path as directory shows "Dashboard unavailable"
  - AC6: log line count unchanged by opening and closing
  - AC7: disclaimer and key hint visible
  - AC8: build, tests, pack

## Not verified
- AC9 (pinned host 2.1.4): host not installed; the install was declined. The command and key layers now use the host's `app` slot and page-render layers (as another installed 2.3.2 plugin does), which 2.1.4 may handle differently.

## Defects found by the live run, fixed
1. TUI setup threw "Keymap.Provider is missing" (a private `createRoot` hid the host's provider); this also removed the sidebar. Fixed: no root, dashboard registration isolated in try/catch.
2. Layer in setup with default mode was registered but not offered as a slash or palette command. Fixed: command layer registered from an `app` slot with `mode: "global"`; page keys registered in the page render.
3. `router.current()` is live on this host and mutated the stored return route (q/esc stayed on the page). Fixed: copy the route.
4. Gate bugs: row key parsing, missing-log scenario (plugin creates the log at start; gate now removes it).

## Follow-ups
- See execution.md (caps/oversized-record throwing, uncached session lookups, row cap, Cf characters).
- Run the gate on 2.1.4 when the install is authorized.
