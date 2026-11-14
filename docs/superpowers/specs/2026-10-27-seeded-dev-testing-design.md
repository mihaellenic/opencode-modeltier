# Seeded ModelTier manual testing

## Intent and agreement

Make the existing standalone dev launcher useful for hands-on verification. The user approved three tiers, dedicated primary/helper agents, initial-selection logging, and Ollama Cloud for DeepSeek/GLM. Work in the current checkout; create no worktree.

## Fixtures

| Tier key / label | Primary agent | Subagent | Exact pool (catalog verified) |
| --- | --- | --- | --- |
| `low-cost` / Low cost | `test-low-cost` | `helper-low-cost` | `ollama-cloud/deepseek-v4.1-flash:1017`, `ollama-cloud/glm-5.3-flash`, `openai/gpt-6-luna` |
| `standard` / Standard | `test-standard` | `helper-standard` | `openai/gpt-6.1-terra`, `ollama-cloud/glm-5.3` |
| `premium` / Premium | `test-premium` | `helper-premium` | `openai/gpt-6.1-sol`, `openai/gpt-6-astra` |

Use `test-standard` by default. Seed only temporary launcher configuration, never the user's real global/project files. Preserve `MODELTIER_DEV_MODELS` as a standard-tier-only override. Print tier pools, agent mappings, and log paths at startup. The fixtures are real-provider IDs, not a guarantee those providers are authenticated or available in the isolated host.

## Evidence and test instructions

Add a structured `selection` log when a new tier binding is established, with session ID, agent ID when available, tier, model, pool, and source (`marker` or `reservation`). Emit after successful persistence and, for marker resolution, after successful switching. This means session selection, NOT a completed provider request. Subsequent prompts, restores, fixed/manual selections, and failed writes/switches must not emit a fresh selection.

Document an interactive recipe: choose an agent, start a fresh session, send a short prompt, inspect `selection`, send another prompt (same binding, no new selection), start more fresh sessions (random choices may repeat), then ask a primary agent to invoke a named helper with a distinct short prompt. Explain existing sessions keep their bindings even when changing agents. Use the existing fake-provider suite for reproducible fallback/exhaustion tests. No model-identification prompts as evidence.

## Approaches and scope

Chosen: enrich the current dev launcher and JSONL logs. This is immediately useful with no new UI or dependency. A dashboard and request/success usage counters are deferred: selection counts are not usage counts. Reusing real global config wholesale is rejected because it would import unrelated plugins/MCP servers. Do not copy credentials or automatically issue paid requests.

Retain standalone server, temporary config/cache/state, real login/session-data behavior, and existing target/system-config caveats. No commits, pushes, publishing, unrelated release/CI changes, or new worktrees.
