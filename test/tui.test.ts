import { expect, test } from "bun:test"
import { formatTierLabel } from "../src/tui"

test("tier labels cannot add terminal controls or extra rows", () => {
  expect(formatTierLabel(" \x1b[31mfast\n\t\u2028tier\u202e ")).toBe("fasttier")
})

test("empty tier labels still get a readable row", () => {
  expect(formatTierLabel("\r\n")).toBe("(unnamed tier)")
})
