# opencode-modeltier

Model tiers with random same-tier fallback for OpenCode V2.

Define a pool of models once, then use `modeltier/<tier>` wherever you would name a model. Each
session gets a random model from the pool and keeps it. If that model fails, the session switches to
another one in the same tier.

![A session routed through the standard tier, with the ModelTier sidebar block](docs/images/sidebar.png)

## Install

```sh
opencode plugin add opencode-modeltier
```

## Tier files

Global: `~/.config/opencode/modeltier.jsonc` (or under `$XDG_CONFIG_HOME`).
Project: `.opencode/modeltier.jsonc`.

```jsonc
{
  "tiers": {
    "standard": ["anthropic/claude-sonnet-5-5", "openai/gpt-6.1-terra"],
    "cheap": ["anthropic/claude-haiku-5-5", "openai/gpt-6-luna"]
  }
}
```

- Entries are `provider/model`, from providers you have configured.
- A project tier replaces the global tier of the same name. An invalid project file disables all
  tiers.
- `.json` works too, but not both at one location.
- Changes apply to new sessions only.

## Use a tier

Set the model to `modeltier/<tier>`. In an agent file:

```markdown
---
description: Reviews diffs
mode: subagent
model: modeltier/standard
---
Review the change for correctness.
```

Or in `opencode.jsonc`:

```jsonc
{
  "agents": {
    "reviewer": { "mode": "subagent", "model": "modeltier/standard" }
  }
}
```

The same selector works as `opencode run --model modeltier/standard`, as `model` when spawning a
subagent, and in the model picker:

![ModelTier provider in the model picker](docs/images/picker.png)

A concrete model chosen by hand ends tier management for that session.

### modelTier

`modelTier: standard` in an agent definition is an alternative. It wins over `model`, and if the tier
is undefined or empty the agent falls back to its normal model.

## Fallback

Triggered by rate limits, server errors, unavailable models, connection failures and auth errors. Not
by malformed requests, context overflow, cancellation or tool errors.

The session switches to a random untried model in its tier and retries, keeping completed output. It
never leaves the tier. If every model fails, the turn errors and names what was tried.

## Commands

The sidebar shows how often each tier was routed in the current session and its subagents.

`/modeltier` reviews tiers and agent assignments. Add a request to change them, for example
`/modeltier Assign reviewer to standard in this project`. Nothing is written until you approve the
diff with `/modeltier apply <preview-id>`. Run `/reload` afterwards.

![/modeltier configuration review](docs/images/config.png)

`/modeltier-stats` counts how often each model was selected. `g` toggles project scope, `r`
refreshes, `q` closes.

![/modeltier-stats dashboard](docs/images/stats.png)

Screenshots use a local fake provider.

## License

MIT
