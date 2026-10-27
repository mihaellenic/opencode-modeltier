import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLogger, defaultLogPath, noopLogger } from "../src/log"

test("appends one JSON line per call", () => {
  const dir = mkdtempSync(join(tmpdir(), "mt-log-"))
  const path = join(dir, "nested", "m.log")
  const log = createLogger(path)
  log("info", "a", { x: 1 })
  log("warn", "b")
  const lines = readFileSync(path, "utf8").trim().split("\n")
  expect(lines.length).toBe(2)
  const first = JSON.parse(lines[0] as string)
  expect(first.level).toBe("info")
  expect(first.event).toBe("a")
  expect(first.x).toBe(1)
  expect(typeof first.at).toBe("string")
  expect(JSON.parse(lines[1] as string).level).toBe("warn")
})

test("unwritable path does not throw", () => {
  const log = createLogger("/dev/null/nope/m.log")
  expect(() => log("error", "x")).not.toThrow()
  expect(() => createLogger(undefined)("info", "x")).not.toThrow()
  expect(() => noopLogger("info", "x")).not.toThrow()
})

test("defaultLogPath honors XDG_STATE_HOME", () => {
  expect(defaultLogPath({ XDG_STATE_HOME: "/s" }, "/h")).toBe("/s/opencode/modeltier.log")
  expect(defaultLogPath({}, "/h")).toBe("/h/.local/state/opencode/modeltier.log")
})
