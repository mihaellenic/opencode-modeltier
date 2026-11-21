// Pure pricing of measured usage against the committed price table.
import type { ArmMeasurement, Totals, Usage } from "./measurement"

export type Price = { input: number; cacheRead: number; cacheWrite: number; output: number }
export type PriceTable = { fetchedAt: string; models: Record<string, Price> }
export type Cost = { usd: number; byModel: Record<string, number>; missing: string[] }

const isPrice = (p: unknown): p is Price =>
  !!p &&
  typeof p === "object" &&
  (["input", "cacheRead", "cacheWrite", "output"] as const).every((k) => {
    const v = (p as Record<string, unknown>)[k]
    return typeof v === "number" && Number.isFinite(v) && v >= 0
  })

export async function loadPrices(path: string): Promise<PriceTable> {
  const raw = (await Bun.file(path).json()) as {
    fetchedAt?: string
    models?: Record<string, unknown>
  }
  const models: Record<string, Price> = {}
  for (const [k, v] of Object.entries(raw.models ?? {})) {
    if (!isPrice(v)) throw new Error(`invalid price entry for ${k}`)
    models[k] = v
  }
  return { fetchedAt: raw.fetchedAt ?? "unknown", models }
}

export function priceTotals(t: Totals, p: Price): number {
  // Reasoning tokens are billed as output.
  return (
    (t.input * p.input +
      (t.output + t.reasoning) * p.output +
      t.cacheRead * p.cacheRead +
      t.cacheWrite * p.cacheWrite) /
    1_000_000
  )
}

export function costOf(usages: Usage[], prices: PriceTable): Cost {
  const cost: Cost = { usd: 0, byModel: {}, missing: [] }
  for (const u of usages) {
    for (const [model, totals] of Object.entries(u.byModel)) {
      const p = prices.models[model]
      if (!p) {
        if (!cost.missing.includes(model)) cost.missing.push(model)
        continue
      }
      const c = priceTotals(totals, p)
      cost.usd += c
      cost.byModel[model] = (cost.byModel[model] ?? 0) + c
    }
  }
  return cost
}

export const armCost = (m: ArmMeasurement, prices: PriceTable): Cost =>
  costOf([m.root, ...m.descendants], prices)
