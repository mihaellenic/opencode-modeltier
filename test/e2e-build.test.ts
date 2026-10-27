import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildPlugin } from "./e2e/harness"

test("buildPlugin builds the current source into the given directory, never trusting a prior bundle", () => {
  const out = mkdtempSync(join(tmpdir(), "modeltier-build-"))
  try {
    const file = buildPlugin(out)
    expect(file).toBe(join(out, "server.js"))
    expect(existsSync(file)).toBe(true)
    // Reflects current source: the clean-disposal event exists only in recent code.
    expect(readFileSync(file, "utf8")).toContain("plugin_disposed")
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}, 60_000)
