import { expect, test } from "bun:test"
import { join } from "node:path"
import { costOf, loadPrices, priceTotals } from "./cost"
import type { Totals, Usage } from "./measurement"

const t = (input: number, output: number, cacheRead: number, reasoning = 0): Totals => ({
  input,
  output,
  reasoning,
  cacheRead,
  cacheWrite: 0,
  total: input + output + reasoning + cacheRead,
})
const usage = (id: string, byModel: Record<string, Totals>): Usage => ({
  sessionID: id,
  agent: "x",
  totals: t(0, 0, 0),
  byModel,
})

test("committed price table loads and prices the benchmark models", async () => {
  const p = await loadPrices(join(import.meta.dir, "prices.json"))
  expect(Object.keys(p.models)).toContain("ollama-cloud/glm-5.3-flash")
  expect(priceTotals(t(1e6, 1e6, 1e6), p.models["ollama-cloud/glm-5.3"])).toBeCloseTo(
    1.4 + 4.4 + 0.26,
    9,
  )
})

test("costOf bills reasoning as output and reports unpriced models", () => {
  const prices = {
    fetchedAt: "x",
    models: { "a/m": { input: 1, cacheRead: 0.5, cacheWrite: 0, output: 2 } },
  }
  const c = costOf(
    [usage("1", { "a/m": t(1e6, 0, 2e6, 1e6) }), usage("2", { "b/n": t(5, 5, 5) })],
    prices,
  )
  expect(c.usd).toBeCloseTo(1 + 1 + 2, 9)
  expect(c.missing).toEqual(["b/n"])
})
