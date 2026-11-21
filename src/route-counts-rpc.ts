import type { Rpc } from "@opencode/plugin"

export type TierCount = { tier: string; count: number }

const MAX_SESSION_ID = 256
export const MAX_TIERS = 256
export const MAX_TIER_NAME = 256

// Structural definition (type-only SDK import) so the built server has no runtime plugin import.
export const RouteCountsRpc = {
  id: "modeltier-routes",
  methods: {
    counts: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1, maxLength: MAX_SESSION_ID } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          counts: {
            type: "array",
            maxItems: MAX_TIERS,
            items: {
              type: "object",
              properties: {
                tier: { type: "string", maxLength: MAX_TIER_NAME },
                count: { type: "integer", minimum: 0 },
              },
              required: ["tier", "count"],
              additionalProperties: false,
            },
          },
        },
        required: ["counts"],
        additionalProperties: false,
      },
      errors: {
        counts_unavailable: { type: "object", properties: {}, additionalProperties: false },
      },
    },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

export function parseTierCounts(output: unknown): TierCount[] {
  const counts = (output as { counts?: unknown } | null | undefined)?.counts
  if (!Array.isArray(counts)) return []
  const result: TierCount[] = []
  for (const item of counts.slice(0, MAX_TIERS)) {
    const { tier, count } = (item ?? {}) as { tier?: unknown; count?: unknown }
    if (typeof tier !== "string" || tier.length > MAX_TIER_NAME) continue
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) continue
    result.push({ tier, count })
  }
  return result
}
