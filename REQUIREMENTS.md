# OpenCode ModelTier — Initial Requirements and Next Steps

Status: Requirements under clarification; plugin-only feasibility partially verified
on OpenCode 2.1.4. See [FEASIBILITY.md](FEASIBILITY.md) for evidence and open gaps.

## Purpose

Allow agents to declare a model tier instead of a specific model. Manage model
pools centrally, and randomly choose a model from the requested tier when an
agent session starts.

## Confirmed requirements

- The solution must be strictly plugin-only. OpenCode core changes and patches
  are not acceptable.

### Tiers and configuration

- Users define named tiers, for example `frontier`, `standard`, and `lowCost`.
- Each tier contains a pool of models.
- Agent and subagent definitions can declare `modelTier`, for example
  `modelTier: standard` or `modelTier: lowCost`.
- Tier definitions are global, with project-level overrides.
- A project definition replaces the entire pool of the same-named global tier;
  do not merge model entries. Global tiers not redefined by the project remain
  available. An explicitly empty project pool overrides a nonempty global pool
  and follows the empty-tier recovery rules.
- Tier entries identify models only; per-tier reasoning variants and other
  per-tier model settings are out of scope.
- Exact configuration syntax and storage locations remain to be determined.
  `modelTier` is the desired interface, not a verified native OpenCode V2 field.

### Selection and session lifetime

- Apply tier selection to both main agents and spawned subagents.
- Randomly choose a model from the requested tier when the session starts.
- Use a straightforward random pick from the configured pool. Do not add model
  weighting, task-based routing, or a more elaborate selection policy.
- Keep that selection for subsequent messages and session continuations unless
  fallback is needed; do not reroll on each model request.
- An explicit model supplied at invocation time takes precedence over the agent's
  tier.
- Within an agent definition, `modelTier` takes precedence over `model` when both
  are present. A configured `model` must not bypass tier selection or interactive
  recovery for an undefined/empty tier. Noninteractive native-resolution recovery
  remains subject to the exception below.
- Snapshot the effective tier pool when it is selected for a session, including
  a replacement tier chosen during interactive recovery. Keep that pool for the
  session's lifetime and continuations, including fallback. Configuration changes
  apply to new sessions, not existing sessions' pool snapshots.

### Unavailable models and fallback

- If the selected model is unavailable or rate-limited, try another model from
  the same tier.
- Randomly choose fallback candidates from the remaining, untried models in that
  tier. Do not repeat a failed model during the same fallback sequence. Continue
  until a model succeeds or the tier's models have all failed.
- Never silently switch to another tier.
- If every model in the tier fails, report an error.
- The session's model may change as a result of fallback; ordinary continuations
  must not independently reroll it.

### Undefined or empty tiers

- The interactive tier/model chooser is required only in OpenCode's terminal UI.
  No web or desktop chooser is required.
- Inform the user when a referenced tier is undefined or empty.
- For both main agents and subagents, ask the user to choose a valid replacement
  tier or an explicit model. Keep the original request pending until a choice is
  made; do not fail the run merely because the referenced tier is undefined or empty.
- Do not automatically inherit the parent model or silently use a default model
  to recover from an undefined or empty tier.
- A replacement choice applies only to the affected session. Do not rewrite agent
  definitions, tier pools, or global/project configuration. Keep the resulting
  model selection sticky across continuations under the normal fallback rules.
- If the user cancels the replacement-selection prompt, cancel the affected
  pending request. Do not leave it waiting for a later choice or execute it using
  an inherited/default model.
- Exception for noninteractive runs: when a referenced tier is undefined or
  empty, or neither a model nor a tier is specified, defer to OpenCode's native
  model resolution instead of blocking or failing solely because of that missing
  or invalid selection.
  Preserve explicit models and allow native configured-model, inheritance, and
  default behavior. Do not invent a plugin-specific fallback order.
- For top-level sessions, always require an explicit model or a valid, nonempty
  tier in interactive runs. For invalid-tier recovery in noninteractive runs,
  the native-resolution exception above takes precedence.
- An exhausted pool whose models have all failed remains a separate error case,
  not an undefined/empty-tier selection prompt.

## Out of scope

- Per-tier reasoning variants or other model settings.
- Interactive tier/model choosers for web or desktop clients.
- Choosing models based on task classification instead of random selection.
- Silently escalating or downgrading to another tier.
- Implementation before validating the required OpenCode V2 extension points.

## Initial acceptance criteria

- A main agent with a valid tier selects a model belonging to that pool.
- A spawned subagent with a valid tier selects a model belonging to that pool.
- Repeated spawns use random selection rather than a fixed first-choice model.
- A session keeps its selected model across continuations unless fallback occurs.
- Existing sessions retain their original effective tier pool after configuration
  changes; only new sessions use the updated pool definitions.
- An explicit invocation-time model request bypasses tier selection.
- An agent definition containing both `modelTier` and `model` uses `modelTier`,
  unless an explicit invocation-time model overrides it.
- An unavailable or rate-limited selection triggers fallback within the same tier.
- Fallback chooses randomly among untried same-tier models and does not repeat a
  failed model within that fallback sequence.
- Exhausting the tier produces an error without crossing tier boundaries.
- An undefined or empty tier on either a main agent or subagent produces a notice
  and asks the user to select a valid tier or explicit model, without executing
  the original request until the choice is made.
- After a valid replacement is chosen, the original pending request continues
  without requiring the user to submit it again.
- Choosing a replacement does not change configuration or the choices made for
  other sessions.
- Cancelling replacement selection cancels the affected pending request without
  dispatching it to a model.
- A noninteractive run with an undefined or empty referenced tier, or with neither
  a model nor a tier specified, does not wait for user selection or fail solely
  because of that selection; it follows OpenCode's native model-resolution behavior,
  including inheritance/defaults where applicable.
- A top-level session with neither an explicit model nor a referenced tier is
  rejected with a clear explanation in interactive runs; this missing-selection case is distinct
  from a referenced tier that is undefined or empty.
- A project tier replaces the same-named global pool without merging entries;
  other global tiers remain available. An empty project override does not fall
  back to the global pool.

## Next steps

### 1. Verify OpenCode V2 plugin feasibility

Use official V2 documentation and, where needed, implementation source to check:

- Whether agent definitions can preserve and expose a custom `modelTier` field.
- Whether plugins can resolve a tier before model selection for both top-level
  session creation and subagent spawning.
- Whether an explicit model request can be distinguished from a default or
  inherited model, so precedence can be implemented correctly.
- Whether plugins can enforce the explicit model/tier requirement for top-level
  sessions without silently accepting a default.
- Whether plugins can retain the selected model across continuations and resumed
  sessions.
- Whether unavailable-model and rate-limit handling can switch models within the
  same session through supported hooks.
- How to show notices and actionable errors to the user.
- How to request a replacement tier/model for undefined or empty tiers and resume
  the pending main-agent or subagent request without failing or duplicating it.
- Which configuration mechanisms support global definitions and project overrides.

Record supported extension points, limitations, and any behavior requiring a core
change. Do not assume a model-request hook can change a session's selected model.

### 2. Resolve remaining details

- Specify the configuration format and storage locations.
- Specify which failures qualify as unavailable and reconcile pool exhaustion
  with OpenCode's built-in retry limit without silently skipping untried models.
- Define user-visible reporting of the selected model, fallback, and tier recovery.
- Validate how the supported terminal-UI chooser path is detected, without
  confusing the shared server's terminal availability with client capability.
- Determine the minimum supported OpenCode V2 version.

### 3. Design and validate a minimal prototype

After feasibility is established and the design is approved:

- Validate one main-agent and one subagent tier-selection path.
- Verify explicit-model precedence and model stickiness across continuations.
- Exercise same-tier fallback and pool exhaustion.
- Exercise undefined/empty-tier selection prompts for main agents and subagents,
  continuation of the original pending request, and missing-selection rejection.
- Use controllable randomness and simulated provider failures for repeatable tests.
- Document any departure from the confirmed requirements before implementation
  proceeds beyond the prototype.

## Research starting points

- [V2 plugin API](https://opencode.ai/v2/docs/build/plugins/)
- [V2 agent configuration](https://opencode.ai/v2/docs/agents/)
- [V2 configuration](https://opencode.ai/v2/docs/config/)
- [V2 CLI plugin API](https://opencode.ai/v2/docs/build/plugins/cli/)

These are research references, not evidence that the full proposed behavior is
currently supported by the plugin API.

## Validation-scope addendum — 2026-10-26 (user-authorized)

Status: **Active for the resumed ModelTier validation only.** This dated addendum
amends specific acceptance facts above at the user's direction. It does not
approve the design and does not authorize product implementation.

- **No tier configured means native selection.** When an agent declares no
  `modelTier`, an interactive or noninteractive run follows OpenCode's native
  current/default model selection. This removes the strict interactive
  missing-selection rejection. It supersedes the interactive requirement for an
  explicit model or valid nonempty tier in "Undefined or empty tiers", and the
  acceptance criterion "A top-level session with neither an explicit model nor a
  referenced tier is rejected with a clear explanation in interactive runs".
  No plugin-specific fallback order is introduced.
- **Referenced undefined/empty tier is unchanged.** A referenced tier that is
  undefined or empty remains the recovery case described above; this addendum
  does not turn it into a silent default.
- **One submitting client per session.** Resumed validation assumes one submitting
  client at a time per session. Separate sessions and separately spawned children
  may be concurrent, but that concurrency is not claimed as tested.
- **Picker provenance limitation.** The current public model identity can show the
  selected model and variant but cannot distinguish a deliberate picker choice
  from a remembered/default/current model. The exact provenance matrix is
  therefore documented as unproven and is not investigated further in this
  validation. The precedence target is unchanged: invocation model > agent tier >
  agent model.
- **Gate 1 history.** The 2026-10-26 Gate 1 FAIL is retained as truthful historical
  evidence under the superseded contract. It is accepted as a limitation for
  continuation and is **not** rerolled, relabelled, or claimed as a pass.
- **Unchanged prohibitions.** Core patches, private core imports, direct database
  writes, pool caps, silent cross-tier fallback, and paid real-provider calls
  remain prohibited.
