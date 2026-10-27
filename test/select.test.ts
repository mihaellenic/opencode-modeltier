import { expect, test } from "bun:test"
import { dedupe, nextUntried, pickRandom, resolvePrecedence } from "../src/policy/select"

function seeded(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

test("pickRandom picks first and last, throws on empty", () => {
  expect(pickRandom(["a", "b", "c"], () => 0)).toBe("a")
  expect(pickRandom(["a", "b", "c"], () => 0.999)).toBe("c")
  expect(() => pickRandom([], () => 0)).toThrow()
})

test("dedupe preserves order", () => {
  expect(dedupe(["a", "b", "a"])).toEqual(["a", "b"])
})

test("nextUntried skips tried and unavailable", () => {
  const r = nextUntried(
    ["a", "b", "c"],
    new Set(["a"]),
    (m) => m !== "b",
    () => 0,
  )
  expect(r).toEqual({ next: "c", skipped: ["b"] })
})

test("nextUntried returns undefined when exhausted", () => {
  const r = nextUntried(
    ["a", "b"],
    new Set(["a"]),
    (m) => m !== "b",
    () => 0,
  )
  expect(r.next).toBeUndefined()
  expect(r.skipped).toEqual(["b"])
})

test("nextUntried covers every member over seeded draws", () => {
  const rng = seeded(42)
  const seen = new Set<string>()
  for (let i = 0; i < 1000; i++) {
    const { next } = nextUntried(["a", "b", "c"], new Set(), () => true, rng)
    if (next) seen.add(next)
  }
  expect(seen).toEqual(new Set(["a", "b", "c"]))
})

test("resolvePrecedence", () => {
  expect(resolvePrecedence({ invocationModel: "x/y", agentTier: "t", agentModel: "m/n" })).toEqual({
    source: "invocation",
    model: "x/y",
  })
  expect(resolvePrecedence({ agentTier: "t", agentModel: "m/n" })).toEqual({
    source: "tier",
    tier: "t",
  })
  expect(resolvePrecedence({ agentModel: "m/n" })).toEqual({ source: "agent-model", model: "m/n" })
  expect(resolvePrecedence({})).toEqual({ source: "native" })
})
