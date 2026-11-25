import { stripVTControlCharacters } from "node:util"
import type { DashboardOutput, DashboardScope } from "./dashboard-rpc"

export const DISCLAIMER =
  "These are selection counts from modeltier.log, not usage, failures or billing."

const TIER_FALLBACK = "(unnamed tier)"
const MODEL_FALLBACK = "(unnamed model)"

// Same stripping as `formatTierLabel` in src/tui.ts, but applied to every tier and model name.
export function sanitizeLabel(name: string, fallback: string): string {
  return (
    stripVTControlCharacters(name)
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, "")
      .trim() || fallback
  )
}

export type DashboardState =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "ready"; output: DashboardOutput }

export type DashboardRow = { label: string; count: number }

export type DashboardView =
  | {
      kind: "loading" | "unavailable" | "empty"
      message: string
      scopeLabel: string
      disclaimer: string
    }
  | {
      kind: "ready"
      scopeLabel: string
      note?: string
      disclaimer: string
      tiers: { tier: string; rows: DashboardRow[] }[]
      unconfigured: DashboardRow[]
    }

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function nextScope(scope: DashboardScope): DashboardScope {
  return scope === "global" ? "project" : "global"
}

export function buildDashboardView(state: DashboardState, scope: DashboardScope): DashboardView {
  const scopeLabel = scope === "global" ? "Scope: all projects" : "Scope: current project"

  if (state.kind === "loading") {
    return { kind: "loading", message: "Loading…", scopeLabel, disclaimer: DISCLAIMER }
  }
  if (state.kind === "unavailable") {
    return {
      kind: "unavailable",
      message: "Dashboard unavailable",
      scopeLabel,
      disclaimer: DISCLAIMER,
    }
  }

  const { output } = state
  if (!output.recorded) {
    return { kind: "empty", message: "Nothing recorded yet", scopeLabel, disclaimer: DISCLAIMER }
  }

  const counts = new Map<string, Map<string, number>>()
  for (const item of output.counts) {
    const models = counts.get(item.tier) ?? new Map<string, number>()
    models.set(item.model, (models.get(item.model) ?? 0) + item.count)
    counts.set(item.tier, models)
  }

  const configured = new Map<string, Set<string>>()
  const tiers = output.configured.map(({ tier, models }) => {
    configured.set(tier, new Set(models))
    return {
      tier: sanitizeLabel(tier, TIER_FALLBACK),
      rows: models.map((model) => ({
        label: sanitizeLabel(model, MODEL_FALLBACK),
        count: counts.get(tier)?.get(model) ?? 0,
      })),
    }
  })

  const stray: { tier: string; model: string; count: number }[] = []
  for (const [tier, models] of counts) {
    for (const [model, count] of models) {
      if (!configured.get(tier)?.has(model)) stray.push({ tier, model, count })
    }
  }
  stray.sort((a, b) => compare(a.tier, b.tier) || compare(a.model, b.model))

  const excluded = output.excludedSessions
  const note =
    scope === "project" && excluded > 0
      ? `Excluded ${excluded} logged session${excluded === 1 ? "" : "s"} the host no longer knows about.`
      : undefined

  return {
    kind: "ready",
    scopeLabel,
    ...(note ? { note } : {}),
    disclaimer: DISCLAIMER,
    tiers,
    unconfigured: stray.map((item) => ({
      label: `${sanitizeLabel(item.tier, TIER_FALLBACK)} / ${sanitizeLabel(item.model, MODEL_FALLBACK)}`,
      count: item.count,
    })),
  }
}
