# opencode-modeltier

Model tiers with random same-tier fallback for OpenCode V2.

Instead of pinning an agent to one model, write `modelTier: standard` in the agent definition.
Tier pools are defined once in a tier file. When a session starts the plugin picks a random model
from the pool, keeps it for the whole session, and on a qualifying failure switches to another
untried model in the same pool. It never crosses tiers and never silently rerolls a session.

It has a server plugin and a TUI entry that adds a read-only [ModelTier sidebar block](#sidebar).
It patches nothing in OpenCode and uses only the public plugin and TUI APIs.

> **Status: pre-release (0.0.0).** The package has not been published, and its GitHub Actions
> workflows (CI, release) have not run on GitHub yet. Read
> [Known limitations](#known-limitations) and [Supported OpenCode versions](#supported-opencode-versions)
> before relying on it.

## Install

Add the plugin to your OpenCode configuration. OpenCode V2 reads plugins from the `plugins` array:

```jsonc
// opencode.jsonc (global or project)
{
  "plugins": ["opencode-modeltier"]
}
```

The package exposes two entry points: `opencode-modeltier/server` (the plugin) and
`opencode-modeltier/tui` (the sidebar block, see [Sidebar](#sidebar)). It has a `^2` peer dependency
on `@opencode/plugin`. The TUI entry adds no runtime dependency; OpenCode supplies the TUI runtime.

What has been verified: the built server bundle loaded as a directory plugin (`plugins: ["/path/to/dir"]`
whose `package.json` exports `./server`) against real OpenCode hosts. Resolving the bare package
name from the npm registry could not be checked because nothing has been published yet. The TUI
entry loads and renders in an installed copy on OpenCode 2.3.2; see [Sidebar](#sidebar).

### Local install

Install a built copy that lives outside the repo, so development can continue without touching the
installed plugin. The bundles import only Node built-ins and packages the host supplies, so the copy
needs no `node_modules`.

```sh
bun install
D=~/.config/opencode/local-plugins/opencode-modeltier
MODELTIER_BUILD_OUTDIR="$D/dist" bun run build
cp package.json server.js tui.js LICENSE "$D/"
```

Link the copy into the directory the host discovers, then restart OpenCode:

```sh
ln -sfn ~/.config/opencode/local-plugins/opencode-modeltier ~/.config/opencode/plugins/modeltier
```

A `plugins` entry in `opencode.jsonc` is not enough. Outside `--standalone`, that array is loaded by
the server runtime only; the TUI runtime resolves `./tui` from the npm store and from
`~/.config/opencode/plugins`, so a config-only install loads routing and shows no sidebar block. Do
not list the plugin in both places: the server then registers two copies of the same hooks.

To update the installed copy, rerun the `MODELTIER_BUILD_OUTDIR` build command and restart OpenCode;
the link keeps pointing at the same directory. The plugin does nothing until a
[tier file](#tier-files) exists and an agent sets `modelTier`.

## Tier files

A tier file maps tier names to ordered lists of `provider/model` identifiers. Nothing else is
allowed per entry (no weights, no per-model settings).

Global, applies to every project (`$XDG_CONFIG_HOME/opencode/modeltier.jsonc`, otherwise
`~/.config/opencode/modeltier.jsonc`):

```jsonc
{
  "tiers": {
    "standard": ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "google/gemini-2.5-pro"],
    "cheap": ["anthropic/claude-haiku-4-5", "openai/gpt-5-mini"]
  }
}
```

Project, applies to one project (`.opencode/modeltier.jsonc`):

```jsonc
{
  "tiers": {
    "standard": ["openai/gpt-5", "openai/gpt-5-mini"]
  }
}
```

Rules:

- `.json` is accepted instead of `.jsonc`. If both exist at one location, neither is used and an
  error is logged.
- A project tier **replaces** the whole same-named global tier. An empty project tier stays empty
  (it does not fall back to the global pool). Global tiers with other names stay available.
- Entries must be `provider/model`. Invalid entries are dropped with a warning, duplicates are
  removed.
- An invalid project file blocks all tiers (including global ones) rather than silently falling
  back to a lower layer. An invalid global file yields no global tiers. Either way a diagnostic
  naming the file goes to the log.
- Pools of any size load. Pools over 10 models log a warning, see the retry budget limitation.
- Edits affect new sessions only. An existing session keeps the pool snapshot it started with,
  including across OpenCode restarts.

## modelTier

Set `modelTier` on the agent, in Markdown frontmatter:

```markdown
---
description: Reviews diffs
mode: subagent
modelTier: standard
---
Review the change for correctness.
```

or in a JSONC agent entry (`opencode.json` / `opencode.jsonc`):

```jsonc
{
  "agents": {
    "reviewer": { "mode": "subagent", "modelTier": "standard" }
  }
}
```

The plugin reads `modelTier` itself because OpenCode strips it, and it follows OpenCode's agent
discovery: `agent/` and `agents/` (nested ids supported) under the global config directory and
`.opencode/`, `mode/` and `modes/` for top-level ids, `opencode.json(c)` files, and `disabled`.
OpenCode may warn that `modelTier` is an unknown field; that is expected.

Not covered: ancestor-directory config layering, `OPENCODE_CONFIG`, inline config content,
managed system config, and legacy `agent`/`mode` JSON keys.

### Precedence

1. An explicit model at invocation (`opencode run --model ...`, or `model` when spawning a
   subagent). A concrete model bypasses tier routing; a `modeltier/<tier>` selector picks that tier
   for the new session.
2. The agent's `modelTier`.
3. The agent's `model`. If both are set, the tier wins.

An agent without a tier uses OpenCode's native model resolution. An undefined or empty tier (a
typo, say) also uses native resolution and logs a warning naming the agent and tier. There is no
chooser prompt.

A concrete model chosen by hand on an existing managed session is respected and ends tier
management for that session. Fixed sessions are never rerolled.

### Routing from the assistant

When subagent spawning is available, ModelTier adds a short routing guide to the assistant's
system context. It lists usable tier selectors and configured subagent defaults for the current
project. To use an agent's `modelTier`, omit `model` when spawning it. To override that default for
a new subagent, pass a listed `modeltier/<tier>` selector as `model`. A concrete `provider/model`
still bypasses tier routing. The guide doesn't change the current session or persist in its history.

## Fallback

Fallback is triggered by: rate limit (429), server or overload errors (5xx), model not found or
unavailable (404, only when the error identifies the model), connection failures, and auth errors
(other pool members may be on a different provider).

It is not triggered by malformed requests, context overflow, user cancellation or tool errors.

On a trigger the plugin picks a random untried member of the session's pool snapshot, switches
the session to it and lets OpenCode retry, keeping completed output and tool results. The tried set
belongs to one fallback sequence and resets after a success. Members missing from the catalog count
as tried. A successful fallback is silent in the UI. When every member has failed, the turn errors
with a message naming the tier, the models tried and the last error, and no model outside the tier
is used.

## Log file

A `selection` is written for each successful initial tier selection (it is not a request count; see
Manual testing). Fallbacks, warnings and exhaustion are also written, as JSON lines to
`$XDG_STATE_HOME/opencode/modeltier.log`, otherwise `~/.local/state/opencode/modeltier.log`.
Undefined tiers, invalid tier files and large pools are reported there only. A `modeltier`
provider id owned by something else is logged as `marker_provider_collision` (the earlier
`marker_collision` and `marker_provider_inactive` events no longer exist).

## Sidebar

The TUI entry (`opencode-modeltier/tui`) appends a read-only block to the existing sidebar. Its
heading is exactly `ModelTier · current session`.

- One row per observed tier, in definition order: project tiers first, then inherited global
  tiers. Previously recorded tiers no longer defined appear last, alphabetically.
- Counts are `selection` records (initial picks) and successful `fallback` records in the host's
  `modeltier.log`. Totals include the current session and its descendants in the same directory,
  but not its ancestors, siblings or unrelated sessions. Other records (restore, reroute failures)
  are ignored.
- Source is the existing `modeltier.log` (see [Log file](#log-file)), read only. The widget writes
  nothing and never influences bindings, markers or fallback. No new store and no new runtime
  dependency.
- Availability and persistence follow the log. Counts survive restart and session reopen for as long
  as the log retains the records and the descendant sessions still exist. If the log or session
  tree cannot be read, the block shows unavailable rather than a partial total.
- Counts are diagnostic tallies of recorded events. They are not billing, usage, or a complete
  routing history.

On OpenCode 2.1.4, the TUI smoke test verifies tier rows, session switching, and reopening a
session. The acceptance suite verifies descendant totals through the sidebar RPC after real child
routing against a local fake provider. On 2.3.2, an installed copy was checked for the heading and
`No routing yet` only.

## /modeltier configuration

Run `/modeltier` (or **Manage ModelTier configuration** in the command palette) for a
read-only review of project and global tier files, effective pools, agent assignments, and
available models. If slash completion is open, Enter accepts the command and a second Enter runs it.

Add a plain-language request to initialize, repair, or update the setup, for example:

```text
/modeltier Initialize a standard tier for this project and suggest suitable available models
/modeltier Assign reviewer to standard in this project
/modeltier Remove the global cheap tier
```

The selected concrete model interprets the request using a summary of the current setup.
It has no write tools. The plugin validates the proposed change and shows the exact diff,
including the scope and provider changes. Use `/modeltier apply <preview-id>` in the same
view to approve it, or `/modeltier cancel <preview-id>` to discard it. Previews expire after
five minutes and cannot be reused. If config inputs or the model catalog changed, request
a new preview. Run `/reload` after applying, then start a new session to use the new config.

Bare review works without a model. For natural-language requests, select an available
concrete model rather than a `ModelTier` entry. Syntactically invalid config, duplicate tier
files, and unsafe file paths must be resolved manually. The command does not edit provider
settings, credentials, or existing session bindings.

## /modeltier-stats dashboard

`/modeltier-stats` (slash command or command palette) opens a read-only page in the TUI.

- Per configured tier and model, "Times selected" = `selection` plus `fallback` records in
  `modeltier.log`. Zero rows are shown. Models present in the log but not in the current tier
  config appear in an "Unconfigured" section.
- Scope starts at all projects. `g` toggles the current project. Project scope counts only sessions
  the host still knows in this project directory; other logged sessions are excluded and the page
  says how many.
- Keys: `g` scope, `r` refresh, `q` / `esc` close.
- A missing log shows "Nothing recorded yet"; an existing log with no routing records shows zero
  rows. A read failure or timeout shows "Dashboard unavailable", never zeros. More than 1024 logged sessions or tier/model pairs, or an oversized record, also
  makes the page unavailable (no partial numbers).
- Counts are selection counts from the log. They are not usage, failed or completed calls, or
  billing, and only cover what the log still retains.
- It never changes routing or the log.

Validated on OpenCode 2.1.4 and 2.3.2 in the standalone TUI (tmux, fake provider) by
`validation/gates/dashboard_page.py`.

## Security and trust

Read this before enabling the plugin.

- **Project files can change where your prompts go.** A project's `.opencode/modeltier.jsonc`
  (and project agent definitions with `modelTier`) override your global tiers. Opening an
  untrusted repository with this plugin enabled means that repository decides which
  `provider/model` entries a tier resolves to, so your prompts, file contents and tool results can
  be sent to any provider you have credentials for, in place of the ones you chose. Review project
  tier files the way you review project scripts. The plugin only uses models that exist in your
  OpenCode catalog (providers you have configured), but it does not ask for confirmation.
- **Data crosses providers on fallback.** After a qualifying failure the same conversation
  (history, completed output and tool results) is sent to another provider's model in the pool.
  Put only models you are willing to share a session with in the same tier. There is no per-model
  data policy and no opt-out per request.
- **The log is sensitive and never rotated.** `modeltier.log` is appended forever and is not
  rotated or truncated. It records session ids, agent names, tier names, chosen and tried models
  and the last error text of each failure, which can contain provider messages and request
  details. It is not designed to record prompt text, but entries are not scrubbed, so treat it as sensitive: restrict access, do not attach
  it to public issues unreviewed, and delete or rotate it yourself.
- **No telemetry.** The plugin itself makes no network calls; only OpenCode talks to providers.

## Supported OpenCode versions

| Version | Status |
| --- | --- |
| 2.1.4 | Pinned, validated host. The end-to-end suite (26 cases against a loopback fake provider, no network and no paid calls) passed on exactly this version in a Linux container (Debian 12 bookworm, aarch64, Node 24, Bun 1.4.4, host installed from the pinned lock) and was run on macOS during development. The GitHub Actions workflows that repeat this on `ubuntu-latest` are written but have not run on GitHub yet, so there is no CI evidence so far. |
| 2.2.0 | Observed locally with the same suite. Not a substitute for 2.1.4 and not run in CI. |
| Other 2.x | Supported by intent (`@opencode/plugin` `^2`, no `engines` cap), untested. |

The Linux container run is a local, manual validation, not CI. Only the terminal UI and
`opencode run` were exercised. Web and desktop clients are untested.

## Known limitations

- Tested on OpenCode 2.1.4 (pinned) and 2.2.0 (observed) only. "All V2 TUI versions" is an
  assumption.
- **Marker models.** The plugin registers a provider `modeltier` (shown as **ModelTier** in the
  picker) through `ctx.provider.transform`, with one marker model per tier (`modeltier/standard`,
  `modeltier/lowCost`). A tier has a marker iff its pool is non-empty. Tier agents point at the
  marker and the plugin replaces it with a real pool member on the session's first prompt, before
  dispatch. Consequences:
  - Markers appear in the model picker under ModelTier. A deliberate picker choice cannot be told
    from a remembered default on a new session, so choosing a marker means "use the tier".
  - **`provider.use` policy.** If you run a deny-by-default `provider.use` policy, allow
    `modeltier`, otherwise the markers are not usable.
  - **Provider id collision.** If another provider with id `modeltier` that is not this plugin's
    exists, the plugin registers no markers and logs `marker_provider_collision`. Tiers are then
    unavailable through the picker; agents are left untouched and keep native resolution.
  - **Breaking: old markers.** Sessions persisted with `<provider>/tier-<name>` markers (for
    example `anthropic/tier-standard`) are no longer recognised as markers. Start a new session.
  - **Marker guard.** A marker must never reach a provider. The plugin refuses dispatch of any
    model under provider `modeltier` on the context, compaction, generate and model-request hooks.
    The refused request fails with `ModelTier: tier marker ... cannot be used as a model; start a
    new session or choose a concrete model`. Title generation on a marker session is answered with
    a placeholder. Failing closed was chosen over silently rerouting.
  - Validated on host OpenCode 2.3.2 in the standalone TUI (tmux) with a fake provider only;
    evidence in `validation/results/evidence/standalone-tmux-picker.json` and `standalone-tmux-agent.json`. No real provider was used.
- **Subagent child association is key-based.** OpenCode exposes no id linking a `subagent` tool
  call to the child session it creates, so the plugin matches a child to its tier selection by
  (parent session, agent, prompt text). Identical keys cannot be told apart, so ambiguous cases
  are declined rather than guessed: for example two simultaneous spawns of the same agent with
  identical prompt text but different tiers or pools, or a tier spawn racing an explicit-model
  spawn with the same key. A declined child is treated as unmanaged: it keeps the model it
  actually started on, fixed, with no tier fallback, and a diagnostic is logged. A spawn that never
  settles blocks same-key association until a 10 minute backstop expires. Distinct prompts or
  sequential spawns are not affected.
- OpenCode's retry budget is 10 attempts. Fallback ends after it, so pools over 10 models may not
  have every member tried. Exhaustion reporting at exactly 11 is unverified.
- A typo'd or empty tier falls back to native selection, not to a prompt.
- Mid-turn fallback can repeat the side effects of non-idempotent tools.
- Mixed TUI and CLI submissions to one session are unsupported.
- If the binding record for a managed session is lost (including a partial write), the plugin
  fails closed with a diagnostic and does not reroll; start a new session. A session's binding is
  kept when its agent's tier later changes; a new session is needed to pick up the change.
- Catalog removal was tested only through simulated registry removal. A model removed externally
  mid-turn may fail before the retry hook runs.
- Tier files and agent definitions are re-read when OpenCode emits `agent.updated` or on
  restart; a tier file edited while OpenCode runs may not apply until then.
- `/compact` was inconclusive; the auxiliary marker-throw branch is unexercised; arbitrary
  corruption of binding storage was not tested.
- Evidence is fake-provider scoped. No real provider was called to validate this plugin.

## Manual testing

`scripts/dev-opencode.sh` (also `bun run dev:opencode`) starts a standalone OpenCode with only this
checkout's plugin configured, for interactive testing. It installs dependencies if missing
(frozen lockfile, scripts disabled), builds `dist/server.js` and `dist/tui.js`, import-checks
`dist/server.js` (the TUI entry needs a running host, so it is not import-checked), then launches.

```sh
scripts/dev-opencode.sh                 # throwaway scratch project
scripts/dev-opencode.sh ~/code/my-app   # start in an existing project
scripts/dev-opencode.sh --doctor        # preflight only, no UI
MODELTIER_SKIP_BUILD=1 scripts/dev-opencode.sh
MODELTIER_DEV_MODELS=provider/model-a,provider/model-b scripts/dev-opencode.sh
```

- Config, cache and state live in a temporary directory under `$TMPDIR/opencode/` that is **kept**
  after exit. The script prints the paths of the generated `opencode.jsonc` (one plugin: this
  checkout, plus the six fixture agents below; default primary agent `test-standard`), the
  generated `modeltier.jsonc`, and `modeltier.log`. Follow the log with `tail -f <log path>`.
- At startup it also prints each tier's pool and agent mapping, so you can check what is seeded.
- `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CONFIG_DIR` and
  `OPENCODE_CLI_CONFIG_CONTENT` are cleared. A project config in an existing target directory and
  system managed config are not controlled by the script and may still add plugins or settings.
- `XDG_DATA_HOME` is **not** overridden: your real credentials and session database are used, and
  prompts call real providers, which can be paid. The script never sends prompts itself.
- The fixture pools are real provider/model IDs, not a guarantee that those providers are
  authenticated or available in the isolated host. The isolated host may not expose every
  provider model you use elsewhere; unavailable pool members are skipped or fail, and the global
  config is intentionally not imported. Set `MODELTIER_DEV_MODELS` to a comma-separated list of
  models from providers you have authenticated to replace **only** the `standard` pool; the
  `low-cost` and `premium` pools and all helper mappings are unchanged.
- Start a fresh session to exercise a pick; tier edits apply to new sessions only. A session keeps
  its binding even after you change agents, so switching agents in an existing session does not
  re-pick.
- Extra flags: `--print-logs` (or `OPENCODE_PRINT_LOGS=1`), `--log-level`, `--continue`/`-c`,
  `--session`/`-s`. `--standalone`, `--server` and unknown flags are rejected.

### Fixtures

| Tier | Primary agent | Subagent | Pool (in order) |
| --- | --- | --- | --- |
| `low-cost` | `test-low-cost` | `helper-low-cost` | `ollama-cloud/deepseek-v4.1-flash:1017`, `ollama-cloud/glm-5.3-flash`, `openai/gpt-6-luna` |
| `standard` | `test-standard` (default) | `helper-standard` | `openai/gpt-6.1-terra`, `ollama-cloud/glm-5.3` |
| `premium` | `test-premium` | `helper-premium` | `openai/gpt-6.1-sol`, `openai/gpt-6-astra` |

Primary agents are `mode: primary` and default to `test-standard`; helpers are `mode: subagent`.
Each agent sets only `mode`, `description` and `modelTier`, so the tier picks its model.

### Interactive recipe

1. Start with `scripts/dev-opencode.sh` and read the startup mapping.
2. Pick a primary agent (`test-standard` is the default). Start a fresh session with it, then send
   a short prompt, for example `say hello`.
3. Inspect the log: `grep '"selection"' <log path>`. One `selection` line shows the session ID,
   agent, tier, model, pool and `source`.
4. Send another prompt in the same session. The binding is sticky, so there is no new `selection`.
5. Start more fresh sessions with the same agent. Random choices can repeat, so do not read
   repetition as a bug. Each new session logs one `selection` only.
6. In a primary agent, ask it to invoke a named helper, for example `helper-standard`, with a
   distinct short prompt such as `reply with the word alpha`. The helper's session logs a
   `selection` with `source: "reservation"` when it adopts the parent's reservation.
7. To try another tier, start a **new** session with that agent. Existing sessions keep their
   bindings even when you change agents.

### Reading the log

- A `selection` event means a session's initial tier binding was established: the model was chosen
  from the pool and persisted, and for the marker path the host switch succeeded. Its fields are
  `sessionID`, `agentID` (when the session has one), `tier`, `model` (`provider/model`), `pool` and
  `source`.
- `source` is `marker` when the session's first prompt resolved a tier marker. That covers primary
  agents and reserved marker children alike. `reservation` means a child session adopted a
  reservation made for it by its parent (the adoption path), so it is not the same as "subagent".
- A failed initial switch can leave the binding durable. A later prompt restores that model
  without a new event, so a session may have a binding with no `selection` line. A failed write
  logs no `selection` either.
- Later prompts, restores, and manual model choices log no `selection`.
- A `selection` is **not** a completed provider request and not a usage counter. The log does not
  count successful or failed requests.
- The `selection` event carries only the fields above and never prompt text or auth data. Other
  plugin events, including the last-error text of failures, can contain provider messages (see
  Security and trust).

### Fake-provider fallback and exhaustion checks

Fallback and exhaustion are deterministic only with the fake provider, not with real models.
Run the unit fake-host suite and the loopback fake-provider acceptance suite, never a real
provider:

```sh
bun test test/retry-hook.test.ts   # fallback and exhaustion against a fake host
bun run test:e2e                   # builds, then the loopback fake-provider acceptance suite
```

The acceptance suite runs the `opencode` binary on PATH. `MODELTIER_E2E_OPENCODE` selects another
binary. `MODELTIER_E2E_HOST_VERSION` is the host version the run expects; the suite refuses a host
with a different version. Use it to run against a local host, for example:

```sh
MODELTIER_E2E_HOST_VERSION=2.2.0 bun run test:e2e
```

That run is not pinned-host evidence (the pinned version is 2.1.4), and the suite prints a warning
saying so. The suite uses only the loopback fake provider: no network and no paid calls.

Counting `selection` lines tells you how many sessions were bound, not how many requests were sent
or how many succeeded.

## License

MIT
