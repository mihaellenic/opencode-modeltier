# ModelTier `/modeltier` terminal dashboard: design

Status: **Approved for planning; technical gates (E1-E4, R1-R9) pending.** Design only; no product code.
Inputs: interview requirements, the approved layout sketch (expanded layout A, a browser
mockup of a terminal view, not a web product), the [MVP design](2026-10-26-modeltier-mvp-design.md),
current `src/` including uncommitted changes, installed `@opencode/plugin` **2.1.4** types,
and the probe in `validation/dashboard-probe/` (runtime evidence from host **2.2.0**, not the
pinned 2.1.4).

Labels: **[OBS]** observed in probe on 2.2.0 only. **[TYPE]** declared in 2.1.4 types (shape,
not runtime behavior). **[SRC]** read from current checkout. **[FIXED]** agreed by the user
or a settled review decision. **[PROPOSAL]** builder proposal, not user-decided.
**[GATE]** unverified assumption that a gate in section 9 must settle.

## 1. Intent and scope

`/modeltier` in the OpenCode TUI opens a read-only native terminal page showing, per
configured tier and model, **Times selected**, **Failed calls**, **Completed calls**, with the
current session's actual model highlighted.

**[FIXED]**
- Native TUI companion entrypoint of this package, expanded layout A. No browser UI.
- Three simplified counters (definitions in section 3). Zero rows are shown.
- Global persisted statistics by default; toggle to current project.
- Tracking starts at install; no backfill. Local only.
- Journal design: append-only event journals, global/project scope, aggregated on demand and
  served over plugin RPC. SQLite rejected for the MVP (section 4).
- Statistics are an observer. Recording is enqueue-only; failures are dropped with a warning.
  Routing never waits on statistics I/O, receives a statistics exception, or changes its decisions.
- Non-goals: editing, selection controls, charts, time filters, reset, retention/rotation,
  analytics screens of "excluded" data, an off switch, any automatic lowering of quality.
- Unsupported TUI packaging **blocks the feature** and returns to the user. There is no
  automatic downgrade to a flat dialog.

Supersedes only the MVP statements that rule out a TUI companion (MVP section 2 non-goal,
section 5 "server-only plugin", first bullet of section 10). Interactive recovery chooser,
submit preflight and origin tagging stay deferred; the TUI companion never touches prompt
submission or routing.

## 2. Evidence base

**[OBS] on 2.2.0 (loopback fake provider; `validation/dashboard-probe/analyze.ts`: 10 cases
match the candidate mapping, `aux_fail` is a reported known gap):**
1. `session.step.started` is the only host event with the attempt model. `step.ended`,
   `step.failed`, `retry.scheduled` carry `sessionID`, `assistantMessageID`, outcome, no model.
2. `assistantMessageID` is reused across retries of one logical step.
3. Delivery lags hooks: in `fallback`, `session.model.selected` (new model) arrived before the
   failed attempt's `step.started` (old model). Current binding therefore cannot identify the
   failed attempt; per-session `durable.seq` ordering can.
4. The exhausted final attempt (plugin vetoes in the retry hook) emits no `step.*` or
   `retry.scheduled`, only `session.execution.failed`. Current probe totals do **not**
   establish an exact key for that attempt; they only count it by total.
5. Cancel: `step.failed` with `error.type == "aborted"`; neither failed nor completed.
6. Title and compaction requests emit no `step.*`; a failing compaction request still reaches
   the retry hook and the plugin falls back (`aux_fail`). Counting plugin fallbacks naively
   over-counts picks.
7. Title and primary requests can run concurrently (same millisecond, different `kind`).
8. Every host event appears once per plugin copy with an identical event id.

**[TYPE]:** `SessionRetry` has `sessionID, agent, model, error, attempt, decision` and **no
request kind**. `kind` exists on `model.request`, `http.request`, `http.response`. The types
show **no shared id** among retry-hook input, request hooks, and host events. That is a
statement about declared shapes; runtime values are unverified.

**Not established:** anything on pinned 2.1.4 at runtime; per-model attribution (probe checks
totals only); stream errors; `finish: "error"`; crash tails; network-error requests;
plugin-instance-to-project cardinality; project vs worktree identity.

## 3. Counters and attribution [FIXED unless noted]

Per row `(tier, model)`, primary agent-loop requests only. Main agents, subagents and retries
count; a subagent is its own session under its own tier.

| Column | Increments | Does not increment |
| --- | --- | --- |
| Times selected | Initial tier pick (marker or reservation) and fallback pick, on a primary request | Continuing on the same model, restoring a binding, adopting/fixing a model, manual override, compaction/title-triggered picks |
| Failed calls | A primary provider attempt errors (retry or non-abort failure), including the exhausted final attempt | Cancellation, title, compaction |
| Completed calls | A primary model turn ends successfully (`tool-calls` finish counts) | Cancelled, title, compaction; HTTP 200 alone |

Attribution: a call belongs to `(tier, model)` where `tier` and `pool` come from the
session's **captured context** (section 5) and `model` is the model on the attempt's
`step.started`, never the mutable current binding. A model outside the captured pool is not
counted (manual override). `finish: "error"` counting as failed is a [PROPOSAL] pending R3.

## 4. Approaches

| Approach | Verdict |
| --- | --- |
| **A. Append-only JSONL journals (one file per plugin instance), aggregated at read time, global journal directory** | **Chosen [FIXED].** No cross-process locking or shared mutable counters; stable ids make duplicate delivery harmless; inspectable. Cost: read time and disk grow with history (section 7). |
| B. SQLite | Rejected for MVP: install/native-binding and migration overhead, plus plugin-storage vs file atomicity unverified. |
| C. Counters in plugin `storage` | Rejected: lost updates across instances, no dedupe or recompute. Storage scope and atomicity are also unverified. |
| D. Derive from host session history | Rejected: would backfill, lacks request kind, exhausted attempts leave no step event. |
| E. Parse `modeltier.log` | Rejected: unstructured, contains provider error text, no stable ids. |

## 5. Design

### 5.1 Data flow

```
host events (collector subscription) ─┐
prompt hook / retry hook (existing) ──┼─► enqueue-only ─► JournalWriter ─► <state>/opencode/modeltier/stats/v1/*.jsonl
request-kind correlation (E2) ────────┘   (no awaits)
TUI /modeltier ─► rpc.snapshot({scope, sessionID?}) ─► server aggregates journals, joins config + session
```

Journal call sites are enqueue-only, with no awaits and no claim of zero CPU latency; any
failure is swallowed and logged, never rethrown.

### 5.2 Selection boundary and ids (no `statsSeq`, no binding schema change)

- **No change to the binding schema or other routing persistence.** Initial selection ids
  can use the session and binding generation. Fallback ids additionally require the exact
  execution/attempt anchor established by E3. `tried.length` is **not** a sufficient id:
  the prompt hook resets `tried` on keep/restore, so a later real fallback can reuse it.
  E3 must demonstrate that duplicate observations and pending-switch recovery share an id,
  while new selections in later turns do not. Until then the fallback id format is unsettled,
  not an assertion of exactly-once counting. Conflicting content for one id is a warning.
- **One consistent boundary for initial and fallback:** a pick is recorded after the binding
  is durable **and** the host switch was acknowledged, because that is the point where a
  decision actually took effect. The marker path already logs there; the reservation path has
  no switch, so it records after `claim.commit()`. A durable binding whose switch fails is
  not counted (documented small under-count; the next prompt restores without a pick).
- **Initial pick site:** the existing `logSelection(...)` calls in `src/hooks/prompt.ts`
  (present in the uncommitted source: marker after `switchModel`, reservation after
  `claim.commit()`) are **preserved and not duplicated**; the stats enqueue sits beside them,
  with the same arguments. The fallback pick is enqueued beside the existing `fallback` log in
  the retry hook; exhaustion beside `exhausted`.

### 5.3 Existing sessions and captured context

- A tier-bound session with no `sel` record (bound before install) accrues **new post-install
  calls** through a first-seen **`base`** record: written the first time this instance sees
  the session in the prompt hook (keep/restore path), carrying `{tier, pool, current,
  createdAt}` and **zero selection increment**. Id: `base:<sid>:<createdAt>`. No backfill of
  earlier picks or calls.
- `sel` and `base` records capture `tier` and `pool` at that moment. Later attribution uses
  the captured context so later binding mutations (fallback, fixed override) cannot
  misattribute earlier or later calls.
- A manual override that makes the session fixed enqueues a `fix` record. Calls on that
  session after the override are not counted. How to order "after" without wall-clock
  heuristics is part of gate E3 (exact anchor); until then the pool-membership rule above is
  the only exclusion and an in-pool override model is a known ambiguity [GATE].
- The collector records host facts only for sessions with a `sel`/`base` record or a
  tier-bound stored binding found on first sight (positively cached). Other sessions leave no
  trace.

### 5.4 Exact request-kind classification (compaction exclusion stays) [GATE E2]

Excluding compaction/title-triggered fallback picks needs the retry hook to know the failed
request's kind, and `SessionRetry` has none. A "last response" or "in-flight set" tracker
guessing by `(sessionID, model)` and recency is **not acceptable** (concurrent title/primary
requests, connection errors, stale entries).

Requirement: **either** a validated exact correlation between the retry hook and the
originating request (an identifier or ordinal shared by `model.request`/`http.*` hooks and the
retry hook, demonstrated at runtime), **or** a conservative classification that is provably
unambiguous (for example, exactly one request of any kind outstanding for that session and
model). Anything else is `unknown`: a warning is shown, the pick is excluded from all
columns, and routing is unaffected. Ordinary supported scenarios (single primary failure,
compaction failure, title failure, primary failure with a title in flight) must classify
exactly, not as `unknown`.

If neither contract can be demonstrated: **STOP and return to the user.** Do not drop the
compaction exclusion and do not ship heuristic numbers.

### 5.5 Exact attempt key and exhaustion [GATE E3]

Failed and completed counts come from host facts (ordered per session by `durable.seq`,
state machine keyed on `assistantMessageID`, attempt model from `step.started`). The
exhausted final attempt has no host facts [OBS 4], so it is journaled plugin-side (`exh`).
Counting both for the same attempt would double count.

Required early feasibility task: demonstrate **hook-to-event retry ids/ordinal plus an
execution/message anchor** that identifies the same attempt on the plugin-hook side and the
host-event side, on both the exhaustion path and ordinary retries. Do not invent a globally
unique `retry.attempt` (it is per-session ordinal data, not a global key) and do not pair by
time. If an exact key cannot be shown, **STOP and revisit the design** instead of shipping
wrong metrics.

### 5.6 Scope and project identity

Each record carries its own project identity: the host's canonical project identity if
available (`ctx.location.project` canonical path; `Project.ID` also recorded), so no
one-project-per-file assumption is made. Global reads all records; project scope filters by
the server's current project resolved host-side. Whether "project" means project or worktree
is proven in an early integration check (E4) before the scope toggle is trusted.

### 5.7 Rows, config and duplicates

- Rows come from the current merged tier config (via `loadTiers`), config order, zeros
  included. The same model in several tiers gets separate per-tier rows and counts.
- Historical or unconfigured pairs (removed model/tier, pairs from other projects in global
  scope) appear in a **historical/unconfigured section** so global foreign-model history is
  preserved. Invalid tier files: warning plus history only.
- Stats and captured session context are read-only; the dashboard never writes bindings.

## 6. Record schema, privacy, failure

Records (JSON per line, versioned `v:1`): `hdr` (instance, host/plugin version), `sel`
(id, project, sid, `src` marker|reservation|fallback, tier, model, pool on initial, `rk`),
`base`, `fix`, `exh` (exact attempt key per E3), `ev` (host event id, sid, `seq`, message id,
kind `started|ended|failed|retry`, model on `started`, error type token, numeric status),
`gap` (dropped count). `at` timestamps are informational only, never for ordering or dedupe.

**Privacy [FIXED]:** directory `0700`, files `0600`. Never store prompts, responses, tool
data, error message/body text, headers, URLs or credentials; error data reduced to a
charset-limited `type` token and integer status; string fields length-limited. If the journal
directory pre-exists group/world-writable, do **not** keep writing as if safe: warn and
disable the writer for that instance (dashboard still reads and warns). Local only.

| Situation | Behavior |
| --- | --- |
| Write fails / queue full | Drop with warning and `gap` record; "may under-count" banner; routing unaffected |
| Torn **last** line | Visible: counted as "files end mid-record" (info-level, not silently hidden); skipped for the snapshot |
| Complete line corrupt | Warning with file and line; result marked incomplete; never rendered as zeros |
| Newer `v`, unreadable/vanished file | Warning; incomplete |
| Directory missing | Empty state ("tracking starts at install") |
| Directory unreadable | RPC error, never an empty table |
| Unclassified picks, orphan/unresolved attempts | Warning with counts; excluded from columns |

## 7. Cost and honesty caveats

- Disk grows without bound; no rotation or retention is implemented (not in scope).
- Each open rescans all in-scope history: time is **O(n)** in total journal bytes.
- Dedupe memory (event ids, attempts, sessions) is **unbounded** in history size; streaming
  bounds buffers only. Disclosed in the footer (files, bytes, records, ms scanned).
- Reads are **bounded streaming snapshots**: each file is scanned only up to the byte size
  captured at its own scan start. This is a per-file cutoff, not a single atomic
  global point in time across files.
- Observed behavior is 2.2.0; nothing is claimed verified for pinned 2.1.4 until R1 passes.

## 8. RPC and UI

```ts
snapshot(input: { scope: "global" | "project"; sessionID?: string }): Snapshot
```

- Input is `scope` plus an optional `sessionID`. The `sessionID` is the builder's call (the
  server cannot know the TUI's current session), validated via the session lookup and used
  only to read that session's actual model and binding. It is not a user question. **No path
  or project input**: the current project is resolved host-side.
- The TUI captures the session at invocation; refresh resends the captured id.
- `current` is computed from the session's actual model (not `binding.current`, which can run
  ahead of the host): tier binding with an in-pool model highlights `(tier, model)`; a
  differing binding sets `switchPending`; fixed/unmanaged sessions get a note, no highlight.
  Duplicate model in two tiers: the binding's tier decides.
- Snapshot carries tiers/rows, historical section, `current`, `trackingSince`, and a `health`
  block (completeness, files, bytes, records, ms, duplicates, orphans, unresolved,
  unclassified, warnings). It carries no per-category "excluded" analytics screen (non-goal);
  excluded data surfaces only as warnings when it indicates incomplete data.
- UI: native TUI page on expanded layout A: top bar (`/modeltier [read-only]`, scope
  `[global]` / `current project`, tracking since), one block per tier with the three columns,
  highlight by arrow plus inverse (not color alone), dim zero rows, legend, keys (`g` scope,
  `r` refresh, `q`/`esc` close, scroll), warnings banner, scan footer. Loading, empty,
  and RPC-unreachable states never show zeros. Command is `slash: { name: "modeltier" }`,
  palette enabled, never touches submit.
- Packaging: add `./tui` and `./rpc` exports, build and `check:pack` coverage. How an
  npm-installed plugin enables its TUI entrypoint is unproven (gate E1).

## 9. Gates

**Early gates (must pass before a plan is written beyond them; failure = STOP, return to user)**

| Gate | Question | Pass |
| --- | --- | --- |
| E1 TUI/RPC packaging | Can the built package register `/modeltier` from a TUI entrypoint, render the page, call the RPC, read the route session id? | Demonstrated in a real TUI session against the packed tarball. Failure blocks the feature (no flat-dialog downgrade). |
| E2 Exact classification | Section 5.4 contract | Runtime-demonstrated exact primary/auxiliary correlation or provably unambiguous classification for supported scenarios. |
| E3 Attempt and selection identity | Sections 5.2 and 5.5 | Same attempt identified on both sides including exhaustion; duplicate picks deduped, genuine later-turn picks preserved despite `tried` resets. |
| E4 Project identity | Project vs worktree semantics, instance/location cardinality, RPC reaches the right project | Two projects and a worktree pair on one host; per-record identity confirmed. |

The plan may start from these as first STOP gates. It does not require finishing every
release test first.

**Implementation and release gates (verified during implementation, before release)**

| Gate | Verifies |
| --- | --- |
| R1 Runtime 2.1.4 | Probe and e2e artifacts record pinned `host.version == 2.1.4`; docs must not claim verification before this |
| R2 Stream errors | Failure after a 200 response is counted failed, never completed |
| R3 Per-model correctness | Per-model splits on multi-model runs; `finish: "error"` handling |
| R4 Concurrency | Two plugin copies, two hosts, concurrent sessions; duplicates counted once |
| R5 Id regression coverage | E3 identity contract with later turns, pending retries, restores, reservations |
| R6 Privacy | Canary strings absent from journals; modes `0700`/`0600`; loose directory disables writer |
| R7 Crash tail | Kill mid-write; torn tail visible, corrupt middle warned |
| R8 Scan cost | Measured time/memory on large synthetic journals; recorded honestly, no cap added |
| R9 Non-interference | Routing decisions identical with stats on, off, failing, queue-full |

## 10. Acceptance matrix and examples

| # | Scenario | Expected |
| --- | --- | --- |
| 1 | Marker pick `m-c`, one turn completes | `m-c`: 1 / 0 / 1 |
| 2 | `m-c` 429, fallback to `m-b`, completes (host events reordered) | `m-c` 1/1/0; `m-b` 1/0/1 |
| 3 | Pool exhausted: `m-d`, `m-c`, `m-b` all 429 | each 1/1/0; final failure counted once via exhaustion, not twice |
| 4 | Cancel | pick counted, no failed/completed |
| 5 | Tool call then continuation on `m-a` | completed 2 |
| 6 | Compaction fails 500 and fallback moves session to `m-b` | pick not counted; later primary turn counts completed on `m-b` |
| 7 | Compaction fails with a primary title in flight | classified exactly, or warned and excluded |
| 8 | Session bound before install, new call after | `base` record; completed +1, selected unchanged |
| 9 | Manual override to fixed model | no further counting for that session |
| 10 | Same model in two tiers | separate rows and counts |
| 11 | Removed model with history; foreign-project model in global scope | historical/unconfigured section |
| 12 | Two plugin copies receive each event | counted once |
| 13 | Torn last line / corrupt middle line | visible tail count / warning, never silent zeros |
| 14 | Writer disabled, queue full, journal dir world-writable | warning; routing unchanged |
| 15 | Scope toggle, no data, current model highlight | global default; project resolves host-side; zero rows; actual model highlighted |

Concrete example (scenario 2): journal has `sel(initial, m-c, id initial:S:generation)`, host events
by seq `selected(m-b)`, `started(m-c)`, `retry`, `started(m-b)`, `ended`, plus
`sel(fallback, m-b, id <E3-validated-transition-id>)`. Output: `m-c` 1/1/0, `m-b` 1/0/1.

## 11. Decisions and remaining gates

**Fixed:** native TUI expanded A; three simplified counters; global/project journal design;
tracking from install; SQLite rejected for MVP; no `statsSeq`; one durable-decision boundary;
baseline records for pre-install sessions; exact correlation or STOP for classification and
exhaustion; no flat-dialog downgrade; `sessionID` in RPC, project resolved host-side;
per-record project identity; privacy modes; honest O(n) and unbounded-dedupe disclosure; no
retention, off switch, or "excluded" analytics screen.

**Builder proposals (not user-decided):** journal directory layout and file naming
(`<state>/opencode/modeltier/stats/v1/`, per-instance files, lazy creation), record schema
details, id formats, size/charset limits, keys, historical section naming, `finish: "error"`
counted as failed.

**Remaining technical gates:** E1-E4 (early) and R1-R9 (release), section 9. No user
decision is currently required; a failed early gate returns to the user.
