import { expect, test } from "bun:test"
import { looksReserved, markerRef, modelString, parseMarker, parseModelString } from "../src/marker"

const registered = new Map([["modeltier/standard", "standard"]])

test("parseMarker only recognises registered markers", () => {
  const ref = markerRef("standard")
  expect(ref).toEqual({ providerID: "modeltier", id: "standard" })
  expect(parseMarker(ref, registered)).toBe("standard")
})

test("a model that merely looks like a marker is not a registered marker", () => {
  // unregistered tier, empty tier, same tier under another provider, real model named tier-*
  expect(parseMarker({ providerID: "modeltier", id: "other" }, registered)).toBeUndefined()
  expect(parseMarker({ providerID: "modeltier", id: "" }, registered)).toBeUndefined()
  expect(parseMarker({ providerID: "fake", id: "standard" }, registered)).toBeUndefined()
  expect(parseMarker({ providerID: "modeltier", id: "standard" }, new Map())).toBeUndefined()
  expect(parseMarker({ providerID: "openai", id: "tier-gpt" }, registered)).toBeUndefined()
})

test("looksReserved is true for anything under the marker provider, registered or not", () => {
  expect(looksReserved({ providerID: "modeltier", id: "standard" })).toBe(true)
  expect(looksReserved({ providerID: "modeltier", id: "gpt" })).toBe(true)
  expect(looksReserved({ providerID: "modeltier", id: "tier-gpt" })).toBe(true)
  expect(looksReserved({ providerID: "x", id: "tier-gpt" })).toBe(false)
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
