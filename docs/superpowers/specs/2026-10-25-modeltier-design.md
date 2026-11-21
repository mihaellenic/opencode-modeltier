# OpenCode ModelTier — proposed plugin-only design

Status: **Proposed; not approved for implementation.**

This document describes the target and a validation-first architecture. The five
proposed defaults in section 3 settle requirement ambiguities but are not user
confirmations; the integration gates in section 11 remain open, and their
assumptions are not established capabilities. Approval must not be interpreted as
accepting a reduced feature set. No production implementation is authorized
before explicit design approval.

Inputs: [requirements](../../../REQUIREMENTS.md) and
[feasibility evidence](../../../FEASIBILITY.md). The requirements are authoritative
if this proposal conflicts with them.

## 1. Intent

Let people assign reusable model tiers to agents rather than maintain a specific
model on every agent. A tier supplies a random model once per session, with
fallback restricted to the same session's original pool.

The solution is one OpenCode package with a server plugin and a companion
terminal-UI plugin. It must not patch core, mutate OpenCode's database directly,
import private core services, or rewrite users' agent/configuration files.

The current workspace contains requirements and research, not an implementation.
It is not a Git repository; this proposal does not initialize one or create a
commit.

## 2. Confirmed behavior

- Apply tiers to main agents and native spawned subagents.
- Invocation-time explicit model wins over agent `modelTier`; agent `modelTier`
  wins over agent `model`.
- Make a straightforward random pick, without weighting or task classification.
- Persist the concrete choice and effective pool for the session and its
  continuations. Configuration changes affect new sessions only.
- For qualifying failures, randomly try untried models in the saved pool. Do not
  repeat a failed model within that fallback sequence or silently cross tiers.
- If all pool models fail, report an error.
- In the terminal UI, a referenced undefined/empty tier produces a notice and a
  choice of replacement tier or concrete model. Preserve the original request
  while awaiting a choice. Cancel means cancel that request.
- A recovery choice affects only the affected session, not configuration.
- Noninteractive invalid/empty tiers, or absence of both tier and explicit model,
  defer to native OpenCode resolution. A valid tier still selects normally.
- In the terminal UI, a main-agent request with neither an explicit model nor a
  referenced tier is rejected with a clear explanation, not silently defaulted.
- A project tier replaces the entire same-named global pool. Unmentioned global
  tiers remain available; an empty override stays empty.

Web/desktop choosers, tier-level model settings, weighted routing, and task-based
selection are out of scope. No new promise about web/desktop interactive recovery
is made by treating them as automatically noninteractive.

## 3. Proposed defaults to approve

These policies settle ambiguities left open by the confirmed requirements. They
are **proposed design recommendations, not user confirmations**, and approving
them does not close any validation gate in section 11.

1. **Explicit model.** An invocation model, a concrete picker model, or an
   agent's deliberately configured `model` when no `modelTier` is declared counts
   as an explicit selection. Project/global defaults, catalog defaults, and
   automatically remembered picker choices do not. Precedence remains invocation >
   agent tier > agent model; a configured agent model never bypasses a referenced
   tier, including an undefined or empty one.
2. **Scope and adoption.** The plugin enforces its interactive main-agent rule
   wherever the package is intentionally loaded, not merely where a tier file
   exists. On first load, an existing session that the plugin has not previously
   managed and that has a concrete core model is adopted as fixed-model without a
   reroll; tiers apply to new sessions. Nothing activates silently in other
   locations.
3. **Rejection.** In the normal terminal path, preflight prevents native submit,
   so a request with neither an explicit model nor a tier is rejected on that
   path before a new session is created. A pre-existing session record need not
   be deleted. Cancelling pending recovery cancels that request, not the session
   or its history. Invalid/empty tiers still recover through the chooser; missing
   selection remains a clear rejection. Do not cancel an admitted request by
   throwing from a context hook.
4. **Picker marker.** A tier marker chosen in the model picker is an explicit
   tier choice for that submission, not a concrete model, and outranks the
   agent's declared tier. A concrete picker model is preserved as fixed. Markers
   are internal tokens with no real provider; an unresolved marker fails closed
   and is never dispatched.
5. **Pending disconnect/reload/restart.** Cancel the affected pending execution;
   do not wait indefinitely, select a default, or resubmit automatically. An
   editable composer draft may remain, but no live pending intent survives. For a
   subagent, cancel the spawn only; where the parent execution survives it may
   continue other work. Do not add a distributed heartbeat unless validation
   proves it necessary; disconnect detection and timing remain section 11 work,
   not assumptions.

## 4. Proposed implementation choices

These are recommendations made for this design, **not additional user-confirmed
requirements**. They may be revised during review or validation.

### Language and compatibility

Use TypeScript and the V2 `@opencode/plugin` APIs. Target the inspected/tested
OpenCode **2.1.4** first; do not advertise an untested minimum version or assume
every future V2 release preserves hook timing and keymap behavior. Compatibility
tests, not version-number comparisons alone, determine additional support.

### Tier files

Use plugin-owned JSONC files, avoiding OpenCode plugin-option replacement rules:

- Global: `$XDG_CONFIG_HOME/opencode/modeltier.jsonc`, otherwise
  `~/.config/opencode/modeltier.jsonc`.
- Project: `.opencode/modeltier.jsonc` in applicable ancestor directories, applied
  farthest to nearest. This mirrors the ancestor layering useful for monorepos;
  the exact supported discovery boundary is documented and tested, not inferred
  from the current working directory alone.
- Accept `.json` instead of `.jsonc`; if both exist at one location, report the
  ambiguity rather than merge them unpredictably.

Example, with illustrative model IDs:

```jsonc
{
  "tiers": {
    "standard": ["provider-a/model-one", "provider-b/model-two"],
    "lowCost": ["provider-c/model-three"]
  }
}
```

The public shape is a `tiers` map of names to arrays of `provider/model` strings.
Tier entries do not accept reasoning variants or other model settings. Choose a
random array entry; do not add a weighting/duplicate-management subsystem.
Fallback tracks failed model identities, so duplicate entries cannot retry a
failed model in the same sequence.

Do not store credentials in these files. OpenCode continues to own credentials,
provider policy, availability, model settings, and permissions. Invalid file
syntax/schema produces a diagnostic identifying the file; never overwrite it or
silently substitute a lower-precedence pool. Existing session snapshots survive
configuration errors.

### Activation scope

Tier-file discovery does not activate the plugin. Activation follows intentional
plugin loading for the applicable global/project configuration, not the presence
of `modeltier.jsonc` (proposed default 2). A location containing a tier file but
not loading the package remains unmanaged. Where the package is loaded, the
interactive main-agent rule applies to top-level sessions in that scope, and
project tier files layer as described above.

### Agent authoring

Preserve the desired top-level `modelTier` in native V2 Markdown frontmatter and
JSONC `agents.<id>` entries. Read that field from the raw files using YAML/JSONC
parsers, since typed OpenCode agent data discards it. Do not rely on accidental
legacy migration into `request.body`, and do not use request overlays as metadata.

The reader resolves only routing declarations and their source/precedence, not
permissions or the full agent definition. Leave those to OpenCode. Follow the
applicable native V2 agent/config discovery order, including nested agent IDs,
global/project precedence, and disabled agents. Legacy V1-only declarations are
not a newly supported authoring interface.

Core may warn about unsupported top-level `modelTier`, and editor schema validation
may flag it in JSONC. Explain this limitation; do not suppress core diagnostics or
modify the published OpenCode schema. Prefer Markdown in initial documentation.

## 5. Components and boundaries

| Component | Responsibility |
| --- | --- |
| Routing configuration | Parse and layer tier pools and raw agent tier declarations; retain native model preference and source information. |
| Selection policy | Resolve precedence, randomly select, snapshot pools, and select untried fallback candidates. Pure logic with injectable randomness. |
| Session bindings | Persist selected model, routing origin, and pool snapshot through plugin storage keyed by session ID. |
| OpenCode adapter | Use public agent/model transforms, prompt hooks, native tool wrapping, and retry hooks. |
| Recovery broker | Hold pending selection requests and resolve/cancel them through plugin RPC. |
| Terminal companion | Preflight submission, show native selection dialogs/toasts, and route child recovery to the appropriate terminal session. |

A single package exposes server, TUI, and shared RPC-definition entrypoints. The
TUI can run against a remote server; never inspect the server process's TTY to
decide that a submission is interactive.

### Persistent binding

Each bound session records a schema version, session/agent IDs, routing kind
(`tier` or explicit model), current concrete model, and, for a tier, its name and
ordered pool snapshot. Also retain the declaration/configuration source needed
for diagnostics. No prompt text or credentials belong in binding storage.

The core session model is the actual dispatch choice; plugin storage retains
tier provenance and the snapshot. A fallback switch of the concrete model must not
erase the tier binding; an explicit user concrete-model change ends tier
management as described in section 6. A failed-model set belongs to one fallback
sequence, not to the session forever. It resets after success; later failures may
begin a new sequence.

Serialize plugin-owned selection changes for a session. Do not claim transactions
across core state and plugin storage: persist an intended selection before
`switchModel`, then reconcile after restart. A stored choice can be reapplied; a
retry must not draw another random choice merely because its acknowledgment was
lost. Missing/corrupt binding state is diagnosed, not silently reconstructed from
new configuration and rerolled.

On first activation, a never-managed pre-existing session with a concrete core
model is adopted fixed-model without a reroll (proposed default 2), not
reconstructed from current tiers; a missing binding for a managed session is still
diagnosed.

Pending UI dialogs are transient, not persisted promises. A reload/disconnect
must not cause silent execution or automatic resubmission; the affected pending
execution is cancelled (proposed default 5), and an editable draft may remain.

## 6. Main-agent selection

> Marker registration here is superseded by [2026-11-21-modeltier-provider.md](../plans/2026-11-21-modeltier-provider.md): markers are now models of a plugin-owned `modeltier` provider.

Use catalog-visible, plugin-owned tier marker models as launch tokens, not as
real provider models. A marker expresses a tier or missing-selection state while
the terminal composer prepares a new session. Resolve it to a concrete model
before provider dispatch and never restore it after every turn.

A valid tier marker selected in the picker is an explicit tier choice for that
submission, not a concrete model, and outranks the agent's declared tier. A
concrete picker model is preserved as an explicit fixed selection. An entry that
is only a marker is an internal token, never a provider model, and fails closed
if unresolved (proposed default 4).

This mechanism has a proven first-prompt path, but its complete integration is
gated below. Prefer a dedicated marker namespace that cannot accidentally contact
a real provider if resolution is missed. That dedicated registration is proposed,
not proven by the real-provider marker PoCs.

The effective agent overlay must run after core's agent configuration and enforce
`modelTier > agent.model`, while preserving the original native preference for
noninteractive recovery. Registering an ordinary setup-time transform alone is
insufficient: core can subsequently overwrite it. Validate a public transform/
reload readiness mechanism rather than importing core internals.

For a new terminal submission, the companion preflights the effective selection:

- Concrete invocation or picker model: preserve it as an explicit fixed
  selection; do not activate a tier pool. An agent's configured model with no
  `modelTier` is treated the same way (proposed default 1).
- Valid tier, whether declared by the agent or chosen as a picker marker: select
  once and prepare its snapshot. The picker marker is an explicit tier choice,
  not a concrete model.
- Undefined/empty referenced tier: notify and offer replacement selection.
- Neither an explicit model (as defined above) nor a referenced tier: explain the
  missing selection and do not submit.

After confirmation, delegate to native submit exactly once. The server prompt
hook applies the prepared choice after the composer's native model commit and
before prompt admission. It must not re-randomize a choice already prepared by
the preflight. Keep routing selection separate from the unchanged prompt text.

Cancellation during terminal preflight does not call native submit. The composer
may retain an editable draft; no pending execution remains. Avoid the known
empty-500 cancellation path of throwing from an already-running prompt hook.

Rejection follows proposed default 3. In the normal terminal path, preflight is
the rejection point for a missing selection: it explains the problem and prevents
native submit, so that path creates no new session. A pre-existing session record
need not be deleted merely because a request is rejected. Cancelling recovery
cancels only the pending request and does not delete session history. Invalid or
empty tiers remain the chooser case, not rejection. Do not cancel an admitted
request by throwing from a context hook; exact rejection for clients or races that
bypass preflight remains section 11 validation work.

For ordinary continuations, keep the saved concrete model and pool. Proposed
policy: switching the agent profile alone does not reroll an existing session;
an explicit concrete model change ends tier-managed selection for that session.
Choosing a recovery model likewise creates an explicit binding without a pool.
Choosing a recovery tier creates a snapshot of that tier at selection time.

### Interactive-origin contract — still a gate

Do not treat “a TUI is connected” as proof that an arbitrary prompt is interactive.
The terminal companion must associate a preflight choice with the actual
submission. An empty internal marker variant has carried a TUI-origin tag in a
PoC; it is not a public per-tier model setting and must be stripped on resolution.

That experiment does not yet bind real-model submissions, new-session choices,
and descendant calls into one complete protocol. Do not fill this gap with a
location-wide “next prompt” flag, a timing heuristic, or shared-server TTY checks.
Section 11 requires proof of an exact enough association before implementation
can rely on the interactive/noninteractive distinction.

## 7. Native subagents

Wrap the native `subagent` executor through `ctx.tool.transform`, capturing the
fresh original executor on each transform replay. Do not replace native child
context, permissions, jobs, or foreground/background handling.

- Explicit invocation `model`: delegate with that model and no tier binding.
- Existing child `sessionID` without explicit override: retain its saved selection
  and snapshot; do not resolve current configuration or reroll. If it was never
  plugin-managed and has a concrete core model, adopt it as fixed (proposed
  default 2); otherwise diagnose a missing binding.
- New child with valid tier: randomly select, reserve a binding for that invocation,
  and pass the concrete choice as `input.model`.
- Invalid/empty tier in a verified terminal-origin execution: await recovery
  before delegating. No child has been created yet.
- Invalid/empty tier in a noninteractive execution: preserve native resolution,
  including a native agent model or parent inheritance. Do not pass an internal
  marker as the native model.

A pending spawn is identified by its parent session, tool invocation, and a stable
request ID, not by a nonexistent child ID. After creation, attach the reservation
to the actual child before its first provider call. Foreground return values are
too late for first-request fallback; background returns have the same problem.
Use the child's first prompt hook and supported invocation metadata/association;
the precise correlation mechanism is a validation gate, not an assumed API.

On cancellation before delegation, settle that tool call with a clear `Tool.Error`.
No child, prompt, or job is created. The parent may continue other work. Tell the
model that the user cancelled and not to retry without a new user request; do not
claim this message mechanically prevents all model retries. Honor the wrapper's
`context.signal` and remove withdrawn recovery requests.

A disconnect, reload, or server restart while a spawn is pending cancels that
spawn under proposed default 5; it does not wait indefinitely, choose a default,
or resubmit. Only the spawn is cancelled; where the parent execution survives, it
may continue other work.

Route notices/dialogs using root/parent session IDs to the terminal handling the
originating execution, rather than to whichever terminal happens to be focused.

## 8. Recovery RPC and terminal reporting

Use a private, versioned plugin RPC namespace. Required operations are:

- `prepare`: validate current effective routing and prepare an invocation choice.
- `pending`: retrieve outstanding recovery for the caller's owned execution(s).
- `choose`: resolve a pending request with `{kind: "tier", name}` or
  `{kind: "model", providerID, modelID}`.
- `cancel`: cancel a pending request.
- Capability registration/cleanup only as needed for the validated origin protocol.

Use typed JSON schemas for inputs, outputs, and declared errors. In 2.1.4 include
explicit method schemas and `events: {}` even when no events are defined.
Suggested errors: `invalid_choice`, `not_pending`, `origin_mismatch`, and
`incompatible_client`. `choose` validates current selectable choices before
releasing the original request. Invalid choices leave it pending.

Use stable request IDs for one intent. Repeated identical choices return the same
resolved result; conflicting re-resolution fails. Hold pending resolution in one
broker instance so first resolution wins synchronously; do not assume plugin
storage supplies compare-and-swap. Duplicate prepare/admission must await the
existing intent rather than open a second dialog or invoke the executor twice.

RPC events may wake the UI but are ephemeral. Pending state is retrievable; missing
an event must not strand a request. A detected disconnect, reload, or server
restart cancels the affected pending execution rather than holding it indefinitely,
selecting a default, or resubmitting it (proposed default 5). Do not add a
distributed lease/heartbeat framework unless the origin/disconnect validation
demonstrates it is needed; detection and timing are section 11 gate 5 work.

Use OpenCode's native select dialogs, searchable concrete-model choices, and
toasts. Show nonempty tiers and currently selectable concrete models. A notice
identifies the agent and missing/empty tier. Normal selection, fallback, and
exhaustion notices include concrete model IDs; avoid noisy success popups on every
continuation. Cancellation is reported as cancellation, not provider failure.

## 9. Fallback

The proven adapter is an awaited retry hook: choose an untried snapshot member,
persist the intended selection, await `session.switchModel`, and authorize retry.
The next physical attempt re-reads session state on 2.1.4.

Proposed qualifying failures are rate limits (HTTP 429 or a typed rate-limit
error) and recognized model-unavailable/not-found errors. A generic HTTP 404 is
not automatically a model-not-found response. Unrelated malformed prompts,
context overflow, user cancellation, and tool errors do not trigger tier fallback.
Other provider failures retain native handling unless specifically classified
and tested; do not turn every error into model roulette.

Check catalog availability without changing the saved pool. Mark known-unavailable
candidates failed for that sequence and continue within the snapshot. A declared
nonempty pool whose members are unavailable is not an undefined/empty-tier chooser
case. On exhaustion report the tier, attempted/unavailable models, and last error;
do not open replacement selection or use an out-of-tier default.

There are two unsolved adapter boundaries: core permits only ten retry decisions,
and a model disappearing before context load can fail before the retry hook.
Neither justifies pretending an untried pool is exhausted. No pool-size cap is
approved by this document; section 11 must resolve or expose that limitation.

Proposed partial-output policy: keep already-recorded output/tool results and use
OpenCode's native continuation behavior, switching within the same pool when
appropriate. Do not replay completed side effects to simulate a clean restart.
This behavior and auxiliary request handling require dedicated tests.

## 10. Configuration reload and restoration

Reload routing declarations for new sessions after supported file/registry changes.
Never replace an existing binding's snapshot from a newly loaded tier definition.
New subagent spawns are new sessions and therefore use the then-current pool.
Activation follows proposed default 2: a reload does not begin managing a location
that does not load the package.

On restart, reconcile stored bindings with durable core session models without
rerolling. Explicit fixed-model sessions remain fixed, including adopted unbound
sessions (section 5). A selected model becoming unavailable may change
availability, but it must not rewrite the saved pool.

Do not silently select a marker for `/compact`, title generation, transient
generation, or any path bypassing prompt admission. Resolve from the existing
binding where the supported API permits it; otherwise fail closed with a clear
diagnostic. Passing these paths is required before claiming normal session support.

## 11. Validation gates and stopping rules

The builder should first plan a small **validation phase**, not assume these are
ordinary implementation details. Use isolated homes/data, a private server, fake
providers, controllable randomness, and real terminal input. No active-service
changes or paid model calls are needed.

1. **Origin and preflight handoff:** exact per-request client provenance and
   application of a chosen model after native composer commit, including a new
   session; explicit picker/CLI models; picker tier markers versus concrete
   choices; terminal and noninteractive submissions sharing a server/session;
   propagation to child calls. No “some terminal exists” heuristic.
2. **Agent precedence/readiness:** the marker overlay follows core configuration,
   and the effective marker override order honors invocation choice > agent tier >
   agent model, including picker markers and a deliberate agent model with no tier;
   the overlay survives reload and retains native recovery behavior without
   leaking markers to noninteractive or auxiliary calls.
3. **First-child binding:** concurrent foreground/background spawns correlate
   their own reservations to children before first dispatch and retry. Choosing,
   cancelling, and interrupting a pending spawn must not duplicate or misbind it.
4. **Fallback completeness:** catalog disappearance between tool steps and pools
   larger than the native retry budget. Find a supported plugin-only path or stop
   and report the precise incompatibility. Do not impose a cap or silently weaken
   exhaustive same-tier fallback without user agreement.
5. **Recovery lifecycle:** actual tier/model picker plus server choice application,
   long human waits, cancel, missed events, disconnect, reload, and server restart.
   A cancelled, disconnected, or abandoned intent must not run later. Validate the
   proposed default 5 cancellation behavior, including connection detection and
   timing; no indefinite wait, default, or resubmission. Any timeout/disconnect
   policy that changes user-visible behavior must be explicit before shipping.
6. **Session behavior:** snapshot persistence/restart, adoption of pre-existing
   unbound sessions as fixed-model, manual concrete overrides, concurrent/queued
   prompts, partial output, and auxiliary requests. No marker reaches a provider;
   no configuration change rerolls an active session.

If a gate fails, return with the smallest concrete user decision needed. Do not
patch core, adopt private imports, guess a weaker requirement, or proceed with a
known default-model leak. Passing isolated mechanisms is not passing their
integration. The earlier scripted `/compact` interaction was inconclusive.

## 12. Acceptance and handoff

Approve or revise the five proposed defaults in section 3 as part of design
approval; that approval is a behavioral decision, not implementation
authorization or evidence that the gates pass.

Use every acceptance criterion in `REQUIREMENTS.md`, plus the explicit gate cases
above. Unit-test policy with injected randomness; test actual provider IDs at the
fake HTTP boundary rather than trusting composer labels. A small random sample
shows variability, not statistical distribution quality.

Success means the unchanged original request runs once on the correct model,
selection/snapshots survive continuation, cancellation makes no affected model
request, headless recovery stays native, and fallback never escapes its pool.

Leave module/file naming, parser-library choice, package tooling, notice wording,
and small internal type choices to the builder. Do not leave precedence,
snapshot ownership, cancellation, pool exhaustion, or client-origin correctness
to unstated assumptions.

After design approval, write the implementation plan with validation gates first.
No product code, package scaffolding, dependency installation, or reuse of the
throwaway probes as production code is authorized merely by this proposal.

## 13. Validation-scope addendum — 2026-10-26 (user-authorized)

Status: **Active for the resumed validation only.** This addendum does not approve
this design, close a gate, or authorize product implementation. It amends the
acceptance facts used to continue validation after the Gate 1 STOP.

- **No tier configured:** when an agent declares no `modelTier`, the session
  follows OpenCode's native current/default model selection in interactive and
  noninteractive runs. This removes the strict interactive missing-selection
  rejection described in §2, §3 default 3, and §6. A referenced tier that is
  undefined or empty remains the recovery case; it is not a missing-tier
  configuration.
- **One submitting client per session:** resumed validation assumes one submitting
  client at a time per session. Separate sessions and separately spawned children
  may be concurrent. That concurrency is allowed but is not claimed as tested.
- **Picker provenance:** current public model identity cannot distinguish a
  deliberate picker commitment from a remembered/default/current model. No further
  provenance investigation is required for this validation. The precedence target
  is unchanged (invocation model > agent tier > agent model), but the exact
  provenance matrix remains unproven and must be documented as a limitation.
- **Gate 1 history:** the 2026-10-26 Gate 1 FAIL is truthful historical evidence
  under the superseded contract. It is accepted as a limitation for continuing
  gates 2–6 and is not rerolled or relabelled as a pass.
- **Later dependencies:** if a later gate's dependency fails, use stand-alone
  fixtures where safe and label the integration unverified. Do not invent a pass
  or abandon all later safe gates.
- **Unchanged boundaries:** no core patch, private core import, direct database
  write, pool cap, silent cross-tier fallback, or paid real-provider call is
  authorized.
