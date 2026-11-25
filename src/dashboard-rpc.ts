import type { Rpc } from "@opencode/plugin"
import { MAX_NAME, MAX_PAIRS, type ModelCount } from "./model-counts"

export type DashboardScope = "global" | "project"
export type DashboardOutput = {
  scope: DashboardScope
  recorded: boolean
  counts: ModelCount[]
  configured: { tier: string; models: string[] }[]
  excludedSessions: number
}

export const MAX_CONFIGURED_TIERS = 256
export const MAX_CONFIGURED_MODELS = 256

const name = { type: "string", maxLength: MAX_NAME } as const

// Structural definition (type-only SDK import) so the built server has no runtime plugin import.
export const ModelCountsRpc = {
  id: "modeltier-dashboard",
  methods: {
    counts: {
      input: {
        type: "object",
        properties: { scope: { type: "string", enum: ["global", "project"] } },
        required: ["scope"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "project"] },
          recorded: { type: "boolean" },
          counts: {
            type: "array",
            maxItems: MAX_PAIRS,
            items: {
              type: "object",
              properties: { tier: name, model: name, count: { type: "integer", minimum: 0 } },
              required: ["tier", "model", "count"],
              additionalProperties: false,
            },
          },
          configured: {
            type: "array",
            maxItems: MAX_CONFIGURED_TIERS,
            items: {
              type: "object",
              properties: {
                tier: name,
                models: { type: "array", maxItems: MAX_CONFIGURED_MODELS, items: name },
              },
              required: ["tier", "models"],
              additionalProperties: false,
            },
          },
          excludedSessions: { type: "integer", minimum: 0 },
        },
        required: ["scope", "recorded", "counts", "configured", "excludedSessions"],
        additionalProperties: false,
      },
      errors: {
        counts_unavailable: { type: "object", properties: {}, additionalProperties: false },
      },
    },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

const isName = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_NAME

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)

export function parseDashboard(output: unknown): DashboardOutput | undefined {
  if (!isRecord(output)) return undefined
  const { scope, recorded, counts, configured, excludedSessions } = output
  if (scope !== "global" && scope !== "project") return undefined
  if (typeof recorded !== "boolean" || !isCount(excludedSessions)) return undefined
  if (!Array.isArray(counts) || counts.length > MAX_PAIRS) return undefined
  if (!Array.isArray(configured) || configured.length > MAX_CONFIGURED_TIERS) return undefined
  const parsedCounts: ModelCount[] = []
  for (const item of counts) {
    if (!isRecord(item) || !isName(item.tier) || !isName(item.model) || !isCount(item.count))
      return undefined
    parsedCounts.push({ tier: item.tier, model: item.model, count: item.count })
  }
  const parsedConfigured: DashboardOutput["configured"] = []
  for (const item of configured) {
    if (!isRecord(item) || !isName(item.tier) || !Array.isArray(item.models)) return undefined
    if (item.models.length > MAX_CONFIGURED_MODELS || !item.models.every(isName)) return undefined
    parsedConfigured.push({ tier: item.tier, models: [...(item.models as string[])] })
  }
  return {
    scope,
    recorded,
    counts: parsedCounts,
    configured: parsedConfigured,
    excludedSessions,
  }
}
