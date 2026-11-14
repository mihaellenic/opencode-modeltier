# Tier-to-model footer transition

Status: unexecuted proposal for independent footer validation. Marker-first validation scope approved in conversation; implementation plan pending review. Nothing here is implemented or proven behavior.

## Intent and behavior

Before the first submission, a tier-managed agent's prompt footer shows the selected tier instead of a concrete model. First submission resolves the tier before provider dispatch. After assignment the footer shows only the concrete model and its native provider/variant presentation; no tier label remains. Explicit concrete selections and agents without a tier retain native behavior.

## Approaches

- **Selected: tier marker plus native footer.** Give the unresolved marker a human-readable tier name; resolve through the server prompt hook and let native session synchronization display the concrete model. Lowest maintenance, but the actual rendered transition must be verified.
- **Deferred: TUI companion using public footer slots.** Can customize presentation but adds a TUI entrypoint and owns more native rendering behavior. Requires separate approval if marker-only validation fails.

## Scope and constraints

This repository contains the production plugin (now on main) alongside validation infrastructure. This validation plan makes no product-code changes: add a focused independent fixture and real-PTY validation against the fake provider only. Any follow-up integration into the plugin depends on the validation results. Do not install into the user's configuration.

Use public plugin APIs only. Do not patch OpenCode core, mutate its database, use real providers, change global configuration, weaken existing gates, or overwrite historical evidence. Preserve harness isolation and fake-provider-only execution. No commits or pushes without authorization.

The existing validation target is OpenCode 2.1.4. Record the actual tested version; do not infer support for every v2 release. Gate 0 calibration must pass before integration probes.

## Acceptance

- A current rendered footer, not a cumulative output search, proves the tier before submission and the concrete model without the tier after assignment.
- No concrete provider request occurs before submission and no marker reaches the fake provider.
- A second submission and reopening the assigned session keep its model; a fresh tier-managed draft shows the tier again.
- Explicit concrete selection and an agent without a tier retain native model presentation.
- A blocked/failed resolution does not display an unassigned concrete model or dispatch a marker.
- Failure of the native visual transition is reported as a blocker, not worked around with an unapproved companion.

## Builder choices

Follow existing isolated Workspace/FakeProvider/TuiSession patterns, with a gate-local fixture. Use deterministic model choice for reproducible evidence. Add current-screen reconstruction separately from the existing cumulative `capture()` API so old gates retain their semantics. Pin supported terminal sequences with unit tests and retain raw PTY bytes for visual audit.
