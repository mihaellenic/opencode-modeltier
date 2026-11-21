# OpenCode ModelTier — MVP scope design

Status: **Draft for approval.** Scopes the first public release to behavior the
validation proved. It narrows, and where noted overrides, the full-scope
[2026-10-25 design](2026-10-25-modeltier-design.md). Inputs:
[requirements](../../../REQUIREMENTS.md), [feasibility](../../../FEASIBILITY.md),
[validation report](../../../validation/VALIDATION-REPORT.md). Where this document
and the full design differ, **this document governs the MVP**; the full design
remains the target for later releases.

Not a Git repository; nothing here is committed.

## 1. Intent

Let people declare `modelTier: standard` on an agent instead of a specific model.
Tier pools are defined centrally. When a session starts, the plugin picks a random
model from the pool, keeps it for the session, and on failure falls back to another
untried model in the same pool, never crossing tiers.

It is for **public release** to other OpenCode users, so the bar is: only ship what
was proven, state the limits plainly, keep UX unsurprising.

## 2. Goals, non-goals, anti-goals

**Goals**
- Tier selection for main agents and native subagents.
- Sticky per-session selection with a pool snapshot that survives restarts and
  config edits.
- Same-tier random fallback on qualifying failures.
- Agent authors write `modelTier` in the agent definition.
- Plugin-only; installable from npm.

**Non-goals (deferred, not rejected)**
- Interactive recovery chooser, submit preflight, TUI companion plugin, origin
  tagging.
- Tiers as selectable entries in the model picker.
- Supported fallback beyond OpenCode's 10-retry budget.
- Web/desktop clients (untested; may work).
- Per-tier reasoning variants, weighting, task-based routing.
- Layering of multiple ancestor project config files.

**Anti-goals** (failure even if it technically works)
- A placeholder/marker model ever reaching a provider.
- Silent cross-tier fallback.
- Rerolling a session's model on continuation or config change.
- Patching core, private core imports, direct DB writes, pool caps.

## 3. Scope: in

| Feature | Evidence |
| --- | --- |
| Agent `modelTier` read from the agent definition (Markdown frontmatter and JSONC `agents.<id>`), parsed by the plugin because OpenCode strips it | Feasibility |
| Tier files: global + project, project tier replaces whole same-named global pool, empty project pool stays empty, other global tiers remain | Requirements |
| Main-agent tier selection via hidden marker model resolved in the prompt hook | Gate 2, 6 |
| Subagent selection via wrapped native `subagent` tool; explicit invocation model passes through | Gate 3 |
| Precedence: invocation model > agent `modelTier` > agent `model` | Gate 2 |
| Per-session binding (model + pool snapshot) in plugin storage; survives restart; config changes affect new sessions only; pre-existing unbound sessions adopted as fixed | Gate 6 |
| Existing-child stickiness; cancelled/interrupted pending spawn creates nothing | Gate 3 |
| Fallback via retry hook + `session.switchModel`; random untried same-snapshot member; duplicates suppressed; exhaustion reported without leaving the tier | Gate 4 |
| Concrete model manually chosen on an existing session is respected and ends tier management for it | Gate 6 |
| Queued prompts, partial-output fallback, auxiliary requests do not leak a marker | Gate 6 |

## 4. Decided behavior

**No tier on the agent.** Native OpenCode model resolution, interactive or not. No
marker is assigned.

**Undefined or empty referenced tier.** No chooser. The plugin logs a warning naming
the agent and tier, surfaces it to the user where a public mechanism allows it, and
uses OpenCode's native resolution (agent `model`, parent inheritance, default).
This applies to main agents and subagents alike. *Overrides* the full design's
interactive recovery.

**Failures that trigger fallback:** rate limit (429), server/overloaded (5xx),
model not found/unavailable (404), connection failures, and auth errors. Not:
malformed requests, context overflow, user cancellation, tool errors. Auth errors
are included because other pool members may sit on different providers.

**Partial output.** Fallback applies mid-turn using OpenCode's native continuation;
completed output and tool results are kept, not replayed. Non-idempotent tools may
repeat side effects after a mid-turn failure; this is a documented limitation.

**Fallback visibility.** A successful fallback is silent in the UI. Every pick,
fallback, and exhaustion goes to a log file. Only exhaustion is user-facing: an
error naming the tier, the models tried, and the last error. The error never
triggers a chooser or an out-of-tier model.

**Pool size.** Pools of any size load. Pools over 10 models log a low-key warning
(log file only) that fallback will end after OpenCode's 10-retry budget before all
members are tried. Random selection still spans the whole pool.

**Support promise.** All OpenCode v2 TUI versions, per the author's decision; only
2.1.4 was tested, and the docs say so. `opencode run` follows the same code path.
Web/desktop untested.

## 5. Approach

> Marker registration (items 2 and 3, the picker limitation in §7 and "Marker registration" in §11) is superseded by [2026-11-21-modeltier-provider.md](../plans/2026-11-21-modeltier-provider.md): markers are now models of a plugin-owned `modeltier` provider.

One sensible approach (alternatives ruled out: a prompt hook without a marker
cannot attribute a tier to an agent because the TUI resolves the model first;
core changes are prohibited). Server-only plugin, because no TUI companion is
needed once the chooser is out.

1. **Config reader** — tier files and raw agent `modelTier`; logging of warnings.
2. **Agent overlay** — after core agent config, gives each tier-bearing agent a
   plugin-registered marker model (`modeltier/<tier>`, catalog-visible, no real
   provider); re-registers on `agent.updated`.
3. **Prompt hook** — resolves a marker to a random pool member, writes the binding
   (model + snapshot) *before* `switchModel`, then switches. Fails closed if a
   marker cannot be resolved.
4. **Subagent wrapper** — via `ctx.tool.transform`; implements precedence, selects
   per spawn, passes the concrete model as `input.model`, attaches the binding to
   the child before its first request.
5. **Retry hook** — on a qualifying failure picks an untried snapshot member,
   persists intent, awaits `switchModel`, authorizes retry; vetoes on exhaustion.
6. **Selection policy** — pure functions with injectable randomness.

Package: TypeScript, bun, strict `tsc`, `bun test`, bun build to `dist/`,
release-please and npm publish, mirroring `opencode-tokscope`. Biome added for lint
and format (tokscope has none; the author's workflow requires them before commit).
`validation/` (Python) stays as dev-only evidence tooling, not shipped.

## 6. Configuration

- Global tier file: `$XDG_CONFIG_HOME/opencode/modeltier.jsonc`, else
  `~/.config/opencode/modeltier.jsonc`. Project: `.opencode/modeltier.jsonc`.
  `.json` accepted; both at one location is reported, not merged.
- Shape: `{ "tiers": { "standard": ["provider/model", ...] } }`. Model identifiers
  only; no per-entry settings. Invalid file → diagnostic naming the file; never fall
  back silently to a lower layer; existing snapshots unaffected.
- Agent: top-level `modelTier: <name>` in Markdown frontmatter or JSONC agent entry.
  Do not use `request.body`. Core may warn about the unknown field; document it.

## 7. Known limitations (to ship in the README)

- Tested on OpenCode 2.1.4 only; "all v2 TUI" is an assumption.
- Fallback ends after OpenCode's 10-retry budget; pools over 10 may not try every
  member. Exact-11 exhaustion reporting is unverified.
- The marker models may appear in the model picker. Picker provenance is unproven:
  a deliberate picker choice cannot be told from a remembered default on a new
  session. Explicit CLI `-m` and invocation models are honored.
- A typo'd or empty tier falls back to native selection, not a prompt.
- Mid-turn fallback can repeat side effects of non-idempotent tools.
- Mixed TUI/CLI submissions to one session are unsupported.
- Catalog removal was only tested via simulated registry removal; a model removed
  externally mid-turn may fail before the retry hook.
- `/compact` was inconclusive; auxiliary marker-throw branch unexercised; arbitrary
  binding-storage corruption not tested (storage loss is diagnosed, not rerolled).
- Gate evidence is fixture-scoped, not integrated product proof.

## 8. Acceptance (MVP)

From `REQUIREMENTS.md`, minus chooser/recovery/missing-selection items:
main-agent and subagent selection from the pool; random across repeated spawns;
sticky across continuations; snapshot survives config change; explicit model
bypasses tier; `modelTier` beats `model`; same-tier random untried fallback;
exhaustion errors without crossing tiers; project pool replaces global, empty
project pool stays empty; undefined/empty tier and absent tier use native
resolution with a logged warning (tier case); no marker at any provider. Verify at
the fake HTTP boundary with injected randomness.

## 9. Left to the builder

Module layout, YAML/JSONC parser choice, log file location and format (XDG state
dir suggested), wording of messages, exact mechanism for the user-visible
undefined-tier notice (best public API available; log always), project-file
discovery boundary, internal types.

## 10. Calls made without the author's explicit decision

- Server-only plugin; no TUI entrypoint.
- Single project file at `.opencode/modeltier.jsonc` (no ancestor layering) —
  *departs from the full design's ancestor layering.*
- Agent authoring supported in both Markdown and JSONC.
- Auth errors included in fallback triggers (proposed and accepted in interview).
- Concrete manual model switch on an existing session ends tier management.
- Biome for lint/format.
- Log-only for warnings, including the large-pool warning, per the author.

## 11. Builder-check resolutions

**Reference material.** The Python gate fixtures under `validation/fixtures/gate{2,3,4,6}/plugin/index.ts`
are TypeScript plugins already exercising the hooks. Treat them, plus
`FEASIBILITY.md` (source paths in OpenCode v2.1.4), as the API reference. Port them
rather than rediscover. Step one of the plan is still a short API re-confirmation
against `@opencode/plugin`, not a spike.

**Marker registration.** Via `ctx.model.transform` under a plugin-owned provider
namespace, one marker per defined tier (`modeltier/<tier>`). The agent overlay
points tier-bearing agents at their tier's marker. A removed tier leaves no marker
for new sessions; existing sessions are bound to a concrete model and are unaffected.

**Manual override rule** (Gate 6). In the prompt hook: a marker is resolved; a
concrete session model that differs from the binding's stored current model is a
manual override and turns the binding fixed (reason `manual-override`), with no
reroll. Explicit CLI `-m` on a new session wins (Gate 1 case passed). Anything the
public model identity cannot distinguish is the documented provenance limitation.

**Adoption.** A never-managed session with a concrete model is bound fixed with that
model and no snapshot; the retry hook leaves it to native retry. A managed session
with a missing binding fails closed with a diagnostic (Gate 6).

**Exhaustion.** The tried-set belongs to one fallback sequence, not the session;
it resets after a success. On exhaustion the retry hook vetoes, ending native
retry; the turn errors (CLI exit 1 in the probe). A snapshot member missing from
the catalog counts as tried and is skipped, and is listed in the exhaustion error.

**Classifier.** Classify from the retry-hook event's typed error / HTTP status
(as in the Gate 4 fixture). A 404 counts as model-unavailable only when the error
identifies the model; a generic 404 does not.

**Agent file discovery.** Follow OpenCode v2's native agent discovery (global and
project `agent(s)` directories, nested IDs, disabled agents) as in the full
design §4; verify against 2.1.4 in the first plan step.

**Undefined-tier notice.** Log-only is acceptable for the MVP acceptance test;
add a user-visible notice only if a public API makes it cheap. *(My call.)*

**Version declaration.** `@opencode/plugin` as a `^2` peer dependency; no
`engines` cap. *(My call.)*
