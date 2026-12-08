import type { TierMap } from "../config/tiers"
import { catalogEntries, MARKER_PROVIDER, type MarkerIndex, type ModelRef } from "../marker"

type AgentDefault = { id: string; tier: string | undefined }
type Model = ModelRef & { enabled?: boolean; variants?: readonly { id: string }[] }

// Project-controlled names go into system context. Only display short, single-token identifiers.
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$/
const listLimit = 12

function choices(items: string[]): string {
  const visible = items.sort().slice(0, listLimit).join(", ")
  return items.length > listLimit
    ? `${visible} (${items.length - listLimit} more not shown)`
    : visible
}

export function routingGuidance(o: {
  tiers: TierMap
  markers: MarkerIndex
  models: readonly Model[]
  defaults: readonly AgentDefault[]
}): string | undefined {
  const enabled = new Set(o.models.filter((m) => m.enabled !== false).flatMap(catalogEntries))
  const routedTiers = new Set(
    Object.entries(o.tiers)
      .filter(
        ([tier, pool]) =>
          identifier.test(tier) &&
          pool.some((id) => !id.startsWith(`${MARKER_PROVIDER}/`) && enabled.has(id)),
      )
      .map(([tier]) => tier),
  )
  const selectors = [...o.markers]
    .filter(([id, tier]) => enabled.has(id) && routedTiers.has(tier))
    .map(([id]) => `\`${id}\``)
  const defaults: string[] = []
  for (const { id, tier } of o.defaults) {
    if (identifier.test(id) && tier !== undefined && routedTiers.has(tier)) {
      defaults.push(`\`${id}\` → \`${tier}\``)
    }
  }
  if (selectors.length === 0 && defaults.length === 0) return undefined

  return [
    "ModelTier: routing new subagents",
    "ModelTier lets a new subagent use a pool of models instead of a single fixed model. It picks a model from the selected tier once, when the subagent starts.",
    "When spawning a subagent, choose a permitted agent that fits the task. Leave `model` unset to use its configured default.",
    selectors.length > 0
      ? "If the task or user calls for a different tier, set `model` to a `modeltier/<tier>` selector from the list below. Don’t guess tier names."
      : undefined,
    "A concrete model ID bypasses ModelTier. These options apply to new subagents; they don’t change the model of the current session or an existing child.",
    selectors.length > 0 ? `Available tier selectors: ${choices(selectors)}` : undefined,
    defaults.length > 0 ? `Configured subagent defaults: ${choices(defaults)}` : undefined,
  ]
    .filter(Boolean)
    .join("\n")
}
