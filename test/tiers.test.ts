import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  globalTierFile,
  LARGE_POOL_THRESHOLD,
  loadTiers,
  mergeTiers,
  parseTierFile,
  projectTierFile,
} from "../src/config/tiers"
import type { LogLevel } from "../src/log"

function setup() {
  const root = mkdtempSync(join(tmpdir(), "mt-tiers-"))
  const globalDir = join(root, "g")
  const projectDir = join(root, "p", ".opencode")
  mkdirSync(globalDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  const logs: { level: LogLevel; event: string; data?: Record<string, unknown> }[] = []
  const logger = (level: LogLevel, event: string, data?: Record<string, unknown>) => {
    logs.push({ level, event, data })
  }
  return { globalDir, projectDir, logs, logger }
}

test("paths", () => {
  expect(globalTierFile({ XDG_CONFIG_HOME: "/c" }, "/h")).toBe("/c/opencode/modeltier.jsonc")
  expect(globalTierFile({}, "/h")).toBe("/h/.config/opencode/modeltier.jsonc")
  expect(projectTierFile("/proj")).toBe("/proj/.opencode/modeltier.jsonc")
})

test("parses JSONC with comments and trailing commas", () => {
  const r = parseTierFile(`{ // c\n "tiers": { "standard": ["a/b", "c/d",], }, }`, "f.jsonc")
  expect(r.tiers).toEqual({ standard: ["a/b", "c/d"] })
  expect(r.diagnostics).toEqual([])
})

test("drops bad entries with warn naming file; dedupes", () => {
  const r = parseTierFile(`{"tiers":{"s":["a/b","nope",3,"a/b","/x","a/"]}}`, "f.json")
  expect(r.tiers).toEqual({ s: ["a/b"] })
  expect(r.diagnostics.length).toBeGreaterThan(0)
  for (const d of r.diagnostics) {
    expect(d.level).toBe("warn")
    expect(d.file).toBe("f.json")
    expect(d.message).toContain("f.json")
  }
})

test("invalid JSON and bad shape give error", () => {
  for (const text of ["{ nope", "[]", `{"tiers":[]}`, `{"tiers":{"s":"a/b"}}`]) {
    const r = parseTierFile(text, "bad.json")
    expect(r.tiers).toEqual({})
    expect(r.diagnostics[0]?.level).toBe("error")
    expect(r.diagnostics[0]?.file).toBe("bad.json")
    expect(r.diagnostics[0]?.message).toContain("bad.json")
  }
})

test("mergeTiers project replaces same-named pool", () => {
  expect(mergeTiers({ standard: ["a/a", "b/b"], low: ["c/c"] }, { standard: ["d/d"] })).toEqual({
    standard: ["d/d"],
    low: ["c/c"],
  })
  expect(mergeTiers({ standard: ["a/a"] }, { standard: [] })).toEqual({ standard: [] })
})

test("loadTiers layers files fresh each call; missing files are fine", async () => {
  const t = setup()
  expect(await loadTiers(t)).toEqual({})
  expect(t.logs).toEqual([])
  writeFileSync(
    join(t.globalDir, "modeltier.jsonc"),
    `{"tiers":{"standard":["a/a"],"low":["c/c"]}}`,
  )
  writeFileSync(join(t.projectDir, "modeltier.json"), `{"tiers":{"standard":["d/d"]}}`)
  expect(await loadTiers(t)).toEqual({ standard: ["d/d"], low: ["c/c"] })
  writeFileSync(join(t.projectDir, "modeltier.json"), `{"tiers":{"standard":["e/e"]}}`)
  expect((await loadTiers(t)).standard).toEqual(["e/e"])
})

test("both json and jsonc at one location: neither used, error", async () => {
  const t = setup()
  writeFileSync(join(t.globalDir, "modeltier.jsonc"), `{"tiers":{"s":["a/a"]}}`)
  writeFileSync(join(t.globalDir, "modeltier.json"), `{"tiers":{"s":["b/b"]}}`)
  expect(await loadTiers(t)).toEqual({})
  const e = t.logs.find((l) => l.level === "error")
  expect(JSON.stringify(e)).toContain("ambigu")
})

test("invalid project file is diagnosed with error naming it", async () => {
  const t = setup()
  writeFileSync(join(t.globalDir, "modeltier.jsonc"), `{"tiers":{"s":["a/a"]}}`)
  const file = join(t.projectDir, "modeltier.jsonc")
  writeFileSync(file, "{ broken")
  await loadTiers(t)
  const e = t.logs.find((l) => l.level === "error")
  expect(e).toBeDefined()
  expect(JSON.stringify(e)).toContain(file)
})

test("large pool warns but returns all", async () => {
  const t = setup()
  const models = Array.from({ length: LARGE_POOL_THRESHOLD + 1 }, (_, i) => `p/m${i}`)
  writeFileSync(join(t.globalDir, "modeltier.jsonc"), JSON.stringify({ tiers: { big: models } }))
  expect((await loadTiers(t)).big).toEqual(models)
  expect(t.logs.some((l) => l.level === "warn" && l.event === "large_pool")).toBe(true)
})

test("invalid project file fails closed to {} and logs; missing project uses global", async () => {
  const t = setup()
  writeFileSync(join(t.globalDir, "modeltier.jsonc"), `{"tiers":{"s":["a/a"]}}`)
  expect(await loadTiers(t)).toEqual({ s: ["a/a"] })
  const file = join(t.projectDir, "modeltier.jsonc")
  writeFileSync(file, "{ broken")
  expect(await loadTiers(t)).toEqual({})
  expect(JSON.stringify(t.logs.find((l) => l.level === "error"))).toContain(file)
  writeFileSync(file, `{"tiers":{"s":"a/b"}}`)
  expect(await loadTiers(t)).toEqual({})
})

test("ambiguous project files fail closed to {}", async () => {
  const t = setup()
  writeFileSync(join(t.globalDir, "modeltier.jsonc"), `{"tiers":{"s":["a/a"]}}`)
  writeFileSync(join(t.projectDir, "modeltier.jsonc"), `{"tiers":{"s":["b/b"]}}`)
  writeFileSync(join(t.projectDir, "modeltier.json"), `{"tiers":{"s":["c/c"]}}`)
  expect(await loadTiers(t)).toEqual({})
  expect(JSON.stringify(t.logs.find((l) => l.level === "error"))).toContain("ambigu")
})

test("prototype keys are not inherited as tiers", async () => {
  const r = parseTierFile(`{"tiers":{"s":["a/a"]}}`, "f.json")
  for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    expect(k in r.tiers).toBe(false)
    expect(k in mergeTiers(r.tiers, r.tiers)).toBe(false)
    expect(k in mergeTiers({}, {})).toBe(false)
  }
  const p = parseTierFile(`{"tiers":{"__proto__":["x/y"],"constructor":["c/d"]}}`, "f.json")
  // the JSONC parser treats "__proto__" as a prototype set, so it never becomes a tier
  expect(Object.keys(p.tiers)).toEqual(["constructor"])
  expect(Object.getPrototypeOf(p.tiers)).toBe(null)
  expect(p.diagnostics).toEqual([])
  const m = mergeTiers(p.tiers, JSON.parse(`{"__proto__":["z/z"]}`) as never)
  expect(Object.getPrototypeOf(m)).toBe(null)
  expect(Object.keys(m).sort()).toEqual(["__proto__", "constructor"])
  expect(m["constructor"] as unknown).toEqual(["c/d"])
  expect(({} as Record<string, unknown>).x).toBeUndefined()
  const inherited = parseTierFile(`{"tiers":{}}`, "f.json")
  expect(Object.keys(inherited.tiers)).toEqual([])
  const t = setup()
  writeFileSync(join(t.globalDir, "modeltier.jsonc"), `{"tiers":{"s":["a/a"]}}`)
  const loaded = await loadTiers(t)
  expect("constructor" in loaded).toBe(false)
  expect("__proto__" in loaded).toBe(false)
})
