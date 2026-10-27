# Plugin-only feasibility investigation

Date: 2026-10-25. This is research, not an approved implementation design.

**Requirement update after these probes:** undefined and empty tiers must now
notify the user and ask for a replacement tier or explicit model for both main
agents and subagents, preserving the pending request. Automatic parent inheritance
and immediate invalid-tier failure are no longer the desired recovery behavior.
The historical inheritance/rejection probes below establish mechanisms only;
interactive recovery and pending-request resumption still require validation.
Replacement choices are session-local; cancellation cancels the pending request.
For noninteractive invalid/empty-tier recovery, or when neither a model nor a tier
is specified, defer to native OpenCode model resolution rather than requiring a
user choice or failing solely due to the missing or invalid selection.
Within an agent definition, `modelTier` now has confirmed priority over `model`;
an explicit invocation-time model still overrides the tier. The marker PoC's
pre-config agent transform alone cannot enforce this when core later applies an
agent's configured model. Transform ordering or spawn/admission handling needs
to implement and validate the confirmed precedence.
Selection is a straightforward random pick, without weighting or task routing.
Fallback randomly chooses untried models from the same tier, without repeating
a failed model during that fallback sequence, until success or pool exhaustion.
Effective tier pools are session snapshots: configuration changes apply only to
new sessions. Existing sessions, continuations, and fallback retain their pool.
The interactive recovery chooser is required only in the terminal UI; web and
desktop chooser implementations are out of scope. Client capability, rather than
the shared server's TTY status, must determine whether prompting is available.

## Constraint and version

- **Strictly plugin-only:** no OpenCode core changes or patches.
- Tested installed binary: OpenCode **2.1.4**.
- Inspected matching upstream tag `v2.1.4`, commit
  `68bc26b7da1990ce10ffecfbc1e09eb13aa5d824`.
- Source: <https://github.com/anomalyco/opencode/tree/68bc26b7da1990ce10ffecfbc1e09eb13aa5d824>.
- Findings about implementation timing are version-specific, not guarantees for
  every V2 release. Minimum support for older releases is not established.

## Corrected assessment

Absence of a documented model-override field does **not** make session selection
or fallback impossible. Awaiting the public `session.switchModel` API inside a
plugin hook changes durable session state before execution proceeds.

Initial documentation-only research was too pessimistic about this mechanism.

**Conclusion:** viable plugin-only mechanisms have been demonstrated for main
agents, native subagent spawning, sticky selections, and provider-error fallback.
This is not yet proof that every acceptance criterion and every client path is
covered. No core changes are proposed.

## Verified: first prompt, explicit CLI choice, persistence, fallback

An isolated plugin and local fake OpenAI-compatible provider demonstrated:

| Probe | Observed physical provider requests |
| --- | --- |
| CLI invocation without `-m`; configured default C; prompt hook chooses B | B only |
| CLI invocation with explicit `-m fake/model-c` | C only |
| Prompt hook chooses A; A returns 429; retry hook awaits switch to B | A, then B in the same turn |
| Continue the fallback session after the private server exits and restarts | B only |
| Both pool models fail; hook vetoes further retry | A, B; CLI exits 1; no request to C |
| Ordinary TUI starts with an agent's tier marker model; prompt hook resolves it | B only; marker never dispatched |
| Second prompt in the same ordinary TUI | B; hook saw the concrete model, not a stale marker |
| Required-model marker rejected in the context hook | No provider requests; CLI exits 1 with the explicit validation message |

The fallback hook awaits `ctx.session.switchModel(...)`, then sets
`event.decision = { retry: true, delay: 0 }`. A separate DeepSeek-run probe also
verified fallback from a normally non-retryable provider 404 after overriding
the retry decision.

Why this works, in the matching source:

- `packages/core/src/session/prompt.ts:37-51`: awaits prompt hooks before admission.
- `packages/core/src/session/session.ts:155-185`: preparation precedes inbox
  admission and waking execution.
- `packages/core/src/session/session.ts:106-118`: `switchModel` publishes the
  durable model-selection event.
- `packages/core/src/session/projector.ts:572-581`: projects the selection into
  the session model column.
- `packages/core/src/session/runner/retry.ts:37-53`: awaits retry hooks before
  reading their decisions.
- `packages/core/src/session/runner/llm.ts:210-213,277-282`: retry loops prepare
  context again, re-reading session state and resolving the new model.

### Boundaries

- The retry hook's `event.model` is readonly and a snapshot; do not mutate it.
- `switchModel` itself does not validate catalog availability. Check candidates.
- Catalog-unavailable errors before provider dispatch do not necessarily pass
  through the provider retry hook. Filter unavailable candidates before choosing.
- `packages/core/src/model-retry.ts:22-57` imposes ten retries; the hook cannot
  extend this budget. Pool size and retry policy must acknowledge this bound.
- Output-started failures follow a continuation path, not necessarily a clean
  replay. Partial-output policy remains a design decision.
- No random-selection distribution was tested: these probes deliberately use
  deterministic choices to isolate lifecycle behavior.

## Verified: reject execution with a clear message, not creation itself

A prompt hook throwing an error prevents inbox admission. The isolated API probe
confirmed an empty inbox afterward, with no model execution requested.

However, throwing during prompt admission returns an **empty HTTP 500**, not a
clear, structured explanation. Do not use that as the sole reporting mechanism.

A subsequent, separate PoC registered a `tier-required` marker, selected it in
the prompt hook, and threw a descriptive error from the `context` hook before
dispatch. This produced **zero provider calls**, CLI exit 1, and:

```text
Error: ModelTier: select an explicit model or configure a nonempty tier
```

Thus clear first-execution rejection is possible plugin-only, even though the
hook has no typed rejection channel. The API's exact terminal error payload and
ordinary TUI presentation still need validation. Auxiliary requests must also
fail closed or avoid the required marker.

The session record and (for context rejection) admitted prompt already exist.
Whether “reject a top-level session” permits rejection of its first execution,
rather than creation itself,
needs explicit agreement.

## Verified: native subagent tool wrapping

The built-in `subagent` executor can be wrapped with `ctx.tool.transform`.
The wrapper sees the decoded `model` argument and optional `sessionID` before
calling the original executor. This allows explicit invocation precedence and
per-spawn selection without replacing the native child-session implementation.

The DeepSeek-run fake-provider probes demonstrated:

- Explicit `mock/explicit` was not overwritten.
- Six new tier spawns selected both pool members (five B, one A); this establishes
  per-spawn selection, not statistical uniformity.
- Undefined/empty tiers inherited the parent's model when no agent model was set.
- Continuing a child without an explicit override kept its previous model.
- A child receiving 429 switched from tier B to tier A and completed.

Native precedence is `override ?? agent.model ?? parent.model` at
`packages/core/src/tool/plugin/subagent.ts:168-193`. Merely leaving `model`
unset does **not** force parent inheritance if an agent has its own model or a
tier marker. The wrapper must implement the agreed precedence and explicitly
choose the current parent model where required.

Source: `packages/core/src/tool/plugin/subagent.ts:29-48,168-213` and the supported
wrapper example in `packages/core/test/plugin/promise-tool.test.ts:150-200`.
Artifacts: `modeltier-runtime-probe/` under the approved temporary root.

## Verified: desired `modelTier` authoring needs plugin-owned parsing

- Native JSON `agents.*.modelTier` is silently stripped.
- Native Markdown frontmatter with `modelTier` loads but warns about the unknown
  field and strips it from typed agent information.
- Some otherwise legacy-shaped Markdown files migrate unknown fields into
  `request.body`. This is a compatibility artifact, not a stable metadata API.
- A plugin can read raw Markdown/YAML or JSONC definitions itself to preserve the
  desired top-level authoring. It must define discovery, precedence, and reload
  behavior rather than assuming the typed agent API contains the field.
- Do not use `request.body.modelTier` as the public contract: request overlays
  may eventually send that key to providers.

Source: `packages/core/src/config/normalize.ts:44,156,749-764`,
`packages/core/src/config/plugin/agent.ts:31-33,184-211`, and
`packages/schema/src/config/agent.ts:11-25`.

## Verified: plugin options do not supply nested global/project merging

Applicable plugin arrays are processed in order, but a later entry for the same
plugin target replaces the earlier entry **including its entire options object**.
The plugin does not receive both layers to merge them.

Consequently, plugin-owned global/project tier files are a promising alternative.
The confirmed contract is now: project definitions replace entire same-named
global pools; other global tiers remain available. Empty project pools override
nonempty global pools rather than falling back to them.

Source: `packages/core/src/config/plugin/source.ts:113-159`,
`packages/core/src/plugin/supervisor.ts:92-103`, and
`packages/core/src/plugin/module.ts:141-149`.

## Ordinary TUI startup: remaining provenance issue

The regular TUI computes an automatic model from agent configuration, root
configuration, recent choices, or the catalog, then submits that resolved model
to `session.create`. A server prompt hook cannot identify the original source
from the model value alone.

Source: `packages/tui/src/context/local.tsx:173-219` and
`packages/tui/src/component/prompt/index.tsx:1237-1246`.

A **tier marker model** provides a plugin-only way to carry a tier through this
path: give an agent a catalog-visible marker model, then resolve it to a real
pool member in the prompt hook. Selection is not randomized in the global agent
transform; the marker is stable and each session resolves it separately.

Verified with the installed ordinary TUI running in a pseudo-terminal: an agent
transform selected `fake/tier-standard`, the initial `--prompt` was admitted,
and the fake provider received only `model-b`. The marker was never dispatched.
The marker was registered entirely by the plugin through `ctx.model.transform`
under the available fake provider; it was not declared in provider configuration.
Manual model-picker precedence still needs validation. This is a promising
implementation option, not an approved design.

Keep the tier binding separately in durable plugin storage keyed by session ID:
consuming a marker must not lose the pool needed for fallback. If a client later
resubmits the same marker, restore the stored concrete choice rather than reroll.
This is a proposed design choice, not an implemented or fully tested algorithm.

The source assessment raised stale TUI-draft concerns. The actual second-prompt
probe did not reproduce them: its hook observed `model-b` and dispatch stayed on
B. That does not establish behavior for every manual picker or compaction path.

## Remaining feasibility and requirement decisions

1. Validate interactive replacement selection and resumption of the pending
   request for undefined/empty tiers, including cancellation and clients without
   an interactive UI. Immediate invalid-tier rejection is no longer desired.
2. May tiers appear as marker choices in the model picker before resolution?
3. Validate confirmed precedence: invocation-time model > agent `modelTier` >
   agent `model`, including core config-transform ordering.
4. Define global/project tier-file locations and validate whole-pool project
   replacement while preserving global tiers not overridden.
5. Define qualifying failures, partial-output recovery, and the pool/retry budget.
6. Decide behavior if a selected model disappears from the catalog during an
   active turn. That can fail before the retry hook; prompt-time prevalidation
   alone does not cover tool-driven continuation.
7. Validate manual model-picker selection, direct compaction/generate, queued
   prompts, and auxiliary requests so marker models cannot leak to providers.
8. Validate readable inheritance/fallback notices in every supported client.

A scripted `/compact` TUI interaction produced no provider request, but did not
establish that a compaction executed. Treat that case as **inconclusive**, not a
passing compaction test.

## Recovery follow-up: public RPC can resume a waiting prompt

After terminal-only recovery was confirmed, an isolated follow-up PoC registered
a server plugin RPC and awaited a replacement choice inside the prompt hook.
A simulated chooser called that RPC over the private server's HTTP API:

- While waiting, the original HTTP prompt request stayed pending and its inbox
  remained empty.
- Choosing a model unblocked the hook, updated the session model, and admitted
  exactly one copy of the unchanged original prompt.
- Cancelling unblocked the hook and left the inbox empty. Throwing on cancellation
  still returned HTTP 500; this proves cancellation of admission, not clean TUI
  cancellation presentation.
- No model execution was requested (`resume: false`), so this was an admission/
  RPC coordination test, not an end-to-end chooser/provider test.

The test used supported plugin RPC registration and `session.hook("prompt")`,
not core imports. Actual TUI dialog wiring, originating-client capability
detection, descendant-session routing, and cancellation presentation still need
validation. Merely noticing that some TUI is connected must not cause unrelated
noninteractive requests to wait.

Version-specific RPC gotcha: in the inspected 2.1.4 types, provide `events: {}`
when there are no events, and explicit `input`/`output` schemas for methods. The
live RPC documentation says method schemas may be omitted, but that shape caused
plugin setup to fail in this installed version. See
`packages/schema/src/rpc.ts:13-16,43-59`.

### Actual TUI submit-preflight probe

An installed-terminal-UI PoC registered a higher-priority `input.submit` command
using the public CLI plugin keymap API and opened `context.ui.dialog.select`.
After confirmation it dispatched the existing `prompt.submit` command; after
cancellation it did not dispatch submission.

- While the dialog was open: no server prompt hook invocation and no fake-provider
  request.
- Confirm: exactly one server prompt with unchanged text and one fake-provider
  request.
- Cancel: no server prompt and no fake-provider request.
- Enter confirmed the modal rather than recursively invoking the preflight.

This establishes the preflight mechanism on 2.1.4. It was a single-option probe,
not the complete tier/model picker, did not apply a replacement model, and did
not establish per-request client identification. Command override behavior should
be guarded by version-specific integration tests; the public keymap API does not
promise this particular built-in command replacement will remain stable.

The server prompt hook exposes no originating-client field, and native TUI and
`run` prompt calls do not supply identifying metadata. Merely detecting a TUI
connected to a location/session can misclassify a noninteractive submission.
Capability/origin handling remains an open integration point, especially for a
new session whose ID is not available before the built-in submit runs.

### Marker-only origin-tag experiment

A further narrow PoC added an empty internal `terminal-origin` variant to the
plugin's invalid-tier marker model. The TUI preflight selected that variant via
the public `context.ui.model.variant.set(...)` API immediately before dispatching
the native submit. The server prompt hook observed the marker plus that tag,
then switched to the real model before any provider request:

- TUI confirm: server saw `fake/tier-invalid#terminal-origin`; provider saw only C.
- TUI cancel: no server prompt and no provider request.
- Noninteractive CLI invocation: server saw no session model/tag; it did not
  invoke the TUI preflight and the fake provider received C.

This demonstrates a possible exact origin signal for **marker-model submissions**
without changing prompt text or relying on TUI presence. The tag carries no model
settings and is removed when selecting the concrete model; it is not a per-tier
reasoning variant. It is an experimental internal encoding, not an approved
interface. It does not yet solve origin propagation for real-model submissions,
descendant tool calls, every continuation path, or multiple simultaneous clients
on the same session. The noninteractive control used a separate private server,
not a simultaneous `run` request on the TUI's server/session.

### Subagent recovery and cancellation: source assessment

The native subagent executor creates the child before admitting its prompt and
starting the job. A wrapper can await the RPC-driven choice **before** delegating
to that executor, then pass the chosen concrete model through `input.model`.
Until delegation there is no child session, so pending recovery must be keyed by
the tool invocation/request ID rather than a child session ID.

Cancelling before delegation can throw from the Promise tool wrapper. The plugin
adapter converts that into `Tool.Error`, settling the spawn without creating a
child or dispatching its request. It does not cancel the parent run: the parent
model sees a tool error and may attempt another spawn. A clear cancellation
message should tell it not to retry without a new user request.

Source: `packages/core/src/tool/plugin/subagent.ts:184-234`,
`packages/plugin/src/promise/adapter.ts:634-656`, and
`packages/core/test/plugin/promise-tool.test.ts:68-107`.
The tool wrapper receives `context.signal`, unlike a Promise prompt hook, so it
can remove a pending chooser when tool execution is interrupted.

This recovery/cancellation path is source-assessed, not yet an integrated runtime
test with the terminal dialog. Main-agent preflight cancellation is separately
runtime-proven above and avoids the prompt-hook HTTP 500 entirely. Neither the
preflight nor the RPC admission probe proves behavior after long waits, client
disconnects, or plugin reload while a choice is pending.

## Probe artifacts

Throwaway probes remain outside this project. Main probe root:

`/private/var/folders/g4/1c3drxkd7099x31fjzffcjjw0000gn/T/opencode/modeltier-feasibility-in97hx`

- `admission-poc.py`: API admission, explicit model preservation, continuation,
  and rejection; results in `admission/results.json`.
- `dispatch-poc.py`: actual first-dispatch, explicit CLI model, retry,
  restart/continuation, exhaustion, and ordinary TUI marker tests; results in
  `dispatch/results.json`. Run with `RUN_TUI_PROBE=1` to include the TUI probe.
- `source/`: unmodified matching source checkout.
- `rpc-admission-poc.py`: pending admission, RPC-driven choice, and cancellation;
  results in `rpc-admission/results.json`.
- `keymap-poc.py`: real TUI preflight dialog, confirmation, and cancellation;
  results in `keymap/results.json`. Uses the local fake-provider fixture from
  `dispatch-poc.py`.
- `origin-poc.py`: marker-only TUI origin tag plus a noninteractive control;
  results in `origin/results.json`. Reuses the keymap/fake-provider probe.

Additional subagent probe roots: `modeltier-retry-poc-42453` and `mt-poc*` under
the same approved temporary directory. Successful provider-dispatch probes used
fake local providers and isolated home/config/data/database paths, not the active
service. No product implementation has been started.

## Resumed validation evidence — 2026-10-26 (appended)

The historical probes and assessments above remain as written. A separate
validation-only six-gate effort completed with documented limitations: Gates 2,
3, 5, and 6 passed within fixture scopes; Gate 1 remains a retained historical
FAIL accepted as a limitation; Gate 4 is a current tested-adapter FAIL (11
provider attempts / 10 retry hooks; member 12 untried) with five narrower passes.
The checker truthfully exits 1 for Gate 1 and Gate 4 only.

This is not a product-feasibility claim and does not authorize implementation.
See [validation/VALIDATION-REPORT.md](validation/VALIDATION-REPORT.md) and the
plan-workspace `resumed-final-report.md`. The prior Gate 1 STOP report is archived
at `validation/results/evidence/pre-resumption-VALIDATION-REPORT.md`.

## Official documentation

- <https://opencode.ai/v2/docs/build/plugins/>
- <https://opencode.ai/v2/docs/build/plugins/cli/>
- <https://opencode.ai/v2/docs/build/plugins/rpc/>
- <https://opencode.ai/v2/docs/agents/>
- <https://opencode.ai/v2/docs/config/>
- <https://opencode.ai/v2/docs/providers/>
- <https://opencode.ai/v2/openapi.json>
