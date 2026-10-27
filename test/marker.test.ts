import { expect, test } from "bun:test"
import { markerRef, modelString, parseMarker, parseModelString } from "../src/marker"

test("parseMarker reads marker refs", () => {
  expect(parseMarker(markerRef("standard"))).toBe("standard")
})

test("parseMarker ignores real models and undefined", () => {
  expect(parseMarker({ providerID: "openai", id: "gpt" })).toBeUndefined()
  expect(parseMarker(undefined)).toBeUndefined()
})

test("parseModelString splits on first slash", () => {
  expect(parseModelString("a/b/c")).toEqual({ providerID: "a", id: "b/c" })
  expect(parseModelString("nope")).toBeUndefined()
})

test("modelString round-trips", () => {
  expect(modelString(parseModelString("a/b/c") as never)).toBe("a/b/c")
})
