import { expect, test } from "bun:test"
import { looksReserved, markerRef, modelString, parseMarker, parseModelString } from "../src/marker"

const registered = new Map([["fake/tier-standard", "standard"]])

test("parseMarker only recognises registered markers", () => {
  const ref = markerRef("standard", "fake")
  expect(ref).toEqual({ providerID: "fake", id: "tier-standard" })
  expect(parseMarker(ref, registered)).toBe("standard")
})

test("a real model that merely looks like a marker is not a marker", () => {
  // prefix collision, other provider, unregistered tier, empty tier
  expect(parseMarker({ providerID: "fake", id: "tier-other" }, registered)).toBeUndefined()
  expect(parseMarker({ providerID: "other", id: "tier-standard" }, registered)).toBeUndefined()
  expect(parseMarker({ providerID: "fake", id: "tier-" }, registered)).toBeUndefined()
  expect(parseMarker({ providerID: "fake", id: "tier-standard" }, new Map())).toBeUndefined()
  expect(parseMarker({ providerID: "openai", id: "tier-gpt" }, registered)).toBeUndefined()
})

test("looksReserved is the conservative prefix check for dispatch guards", () => {
  expect(looksReserved({ providerID: "x", id: "tier-gpt" })).toBe(true)
  expect(looksReserved({ providerID: "x", id: "gpt" })).toBe(false)
  expect(looksReserved(undefined)).toBe(false)
})

test("parseMarker ignores real models and undefined", () => {
  expect(parseMarker({ providerID: "openai", id: "gpt" }, registered)).toBeUndefined()
  expect(parseMarker(undefined, registered)).toBeUndefined()
})

test("parseModelString splits on first slash", () => {
  expect(parseModelString("a/b/c")).toEqual({ providerID: "a", id: "b/c" })
  expect(parseModelString("nope")).toBeUndefined()
})

test("modelString round-trips", () => {
  expect(modelString(parseModelString("a/b/c") as never)).toBe("a/b/c")
})
