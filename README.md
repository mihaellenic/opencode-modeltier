# opencode-modeltier

Model tiers for OpenCode V2.

Define a pool of models once, then use `modeltier/<tier>` wherever you would name a model.

**New model dropped? Change one line, not every agent.** Add it to a tier and everything using that tier can pick it up from the next session.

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
- A project tier replaces the global tier of the same name.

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

## When a model is picked

Once, at the start of a session: a random model from the tier. The session keeps it for every
following turn, even if the model fails or you edit the tier. It changes only if you pick another one.

Each subagent is its own session, so it gets its own pick. In the TUI, `/new` keeps the previous
model; select the tier again for a new pick.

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

## FAQ

### Can I set the reasoning effort?

**Yes, per model.** Add `#<effort>` to any entry and tune each one separately:
`"openai/gpt-6.1-terra#high"`.

### Can I create my own tiers?

**Absolutely. As many as you like, named however you like.** `cheap`, `deep-thinker`,
`friday-afternoon`: define the pool, then use `modeltier/<tier-name>` anywhere you would name a model.

### Can the agent pick the tier itself?

**Yes, the right muscle for every task.** Just ask, for example "use a cheap subagent to find every
TODO in `src/`". The agent already knows your tiers, so there is nothing to configure.

## License

MIT
