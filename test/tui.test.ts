import { expect, test } from "bun:test"
import tui, { applyDashboardAction, dashboardKeys, formatTierLabel } from "../src/tui"

test("tier labels cannot add terminal controls or extra rows", () => {
  expect(formatTierLabel(" \x1b[31mfast\n\t\u2028tier\u202e ")).toBe("fasttier")
})

test("empty tier labels still get a readable row", () => {
  expect(formatTierLabel("\r\n")).toBe("(unnamed tier)")
})

test("dashboard keys map to scope, refresh and close actions", () => {
  expect(dashboardKeys).toEqual({ g: "scope", r: "refresh", q: "close", escape: "close" })
})

test("dashboard actions toggle scope, refetch or close", () => {
  expect(applyDashboardAction("scope", "global")).toEqual({
    scope: "project",
    refetch: true,
    close: false,
  })
  expect(applyDashboardAction("scope", "project").scope).toBe("global")
  expect(applyDashboardAction("refresh", "project")).toEqual({
    scope: "project",
    refetch: true,
    close: false,
  })
  expect(applyDashboardAction("close", "project")).toEqual({
    scope: "project",
    refetch: false,
    close: true,
  })
})

test("the tui module default-exports the plugin definition", () => {
  expect(tui).toBeDefined()
  expect(typeof tui).toBe("object")
})
