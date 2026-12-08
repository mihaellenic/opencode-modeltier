import { describe, expect, test } from "bun:test"
import { decidePrompt } from "../src/binding"
import { realModel } from "../src/management/context"
import { catalogEntries, entryString, parseModelString, sameModel } from "../src/marker"

describe("#variant tier entries", () => {
  test("parse and format", () => {
    const ref = { providerID: "p", id: "org/m", variant: "high" }
    expect(parseModelString("p/org/m#high")).toEqual(ref)
    expect(entryString(ref)).toBe("p/org/m#high")
    expect(entryString({ ...ref, variant: "default" })).toBe("p/org/m")
    expect(parseModelString("p/m#")).toBeUndefined()
  })

  test("matching and catalog", () => {
    expect(sameModel("p/m", "p/m#high")).toBe(true)
    expect(sameModel("p/m#high", "p/m")).toBe(false)
    expect(sameModel("p/m#low", "p/m#high")).toBe(false)
    expect(catalogEntries({ providerID: "p", id: "m", variants: [{ id: "high" }] })).toEqual([
      "p/m",
      "p/m#high",
    ])
  })

  test("/modeltier accepts a single safe suffix", () => {
    expect(realModel("p/m#high")).toBe(true)
    for (const bad of ["p/m#", "p/m#a#b", "p/m#a b", "modeltier/x#high"]) {
      expect(realModel(bad)).toBe(false)
    }
  })

  test("a binding with a variant is kept, also after a manual effort change", () => {
    for (const variant of ["high", "low", undefined]) {
      const decision = decidePrompt({
        binding: {
          sessionID: "s",
          mode: "tier",
          tier: "t",
          pool: ["p/m#high"],
          current: "p/m#high",
          tried: [],
          createdAt: 1,
          updatedAt: 1,
        },
        managed: true,
        sessionModel: { providerID: "p", id: "m", variant },
        markers: new Map(),
        sessionHasParent: false,
      })
      expect(decision).toEqual({ action: "keep" })
    }
  })
})
