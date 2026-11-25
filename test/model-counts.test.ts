import { afterEach, describe, expect, test } from "bun:test"
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  listLoggedSessions,
  MAX_LOGGED_SESSIONS,
  MAX_NAME,
  MAX_PAIRS,
  readModelCounts,
} from "../src/model-counts"

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "model-counts-"))
  dirs.push(dir)
  return join(dir, "log.jsonl")
}

const line = (data: Record<string, unknown>) =>
  JSON.stringify({ at: new Date().toISOString(), ...data })

const selection = (tier: string, model: string, sessionID = "s1", level = "info") =>
  line({ level, event: "selection", sessionID, tier, model })

const fallback = (tier: string, to: string, sessionID = "s1", level = "info") =>
  line({ level, event: "fallback", sessionID, tier, to })

const write = (path: string, lines: string[]) => writeFile(path, `${lines.join("\n")}\n`)

describe("readModelCounts", () => {
  test("counts selection as (tier, model) and fallback as (tier, to)", async () => {
    const path = await fixture()
    await write(path, [
      selection("premium", "model-a"),
      selection("premium", "model-a"),
      fallback("premium", "model-b"),
      selection("standard", "model-a"),
    ])
    expect(await readModelCounts(path, "all")).toEqual({
      counts: [
        { tier: "premium", model: "model-a", count: 2 },
        { tier: "premium", model: "model-b", count: 1 },
        { tier: "standard", model: "model-a", count: 1 },
      ],
    })
  })

  test("ignores non-info levels, other events and non-string names", async () => {
    const path = await fixture()
    await write(path, [
      selection("warn-tier", "model", "s1", "warn"),
      selection("error-tier", "model", "s1", "error"),
      line({ level: "info", event: "restore", sessionID: "s1", tier: "restore-tier", model: "m" }),
      line({ level: "info", event: "reroute_failed", sessionID: "s1", tier: "reroute-tier" }),
      line({ level: "info", event: "retry", sessionID: "s1", tier: "retry-tier", model: "m" }),
      line({ level: "info", event: "selection", sessionID: "s1", tier: 7, model: "m" }),
      line({ level: "info", event: "selection", sessionID: "s1", tier: "t", model: 7 }),
      line({ level: "info", event: "fallback", sessionID: "s1", tier: "t", to: 7 }),
      line({ level: "info", event: "fallback", sessionID: "s1", tier: "t" }),
      line({ level: "info", event: "selection", sessionID: "s1", tier: "real", model: "kept" }),
    ])
    expect(await readModelCounts(path, "all")).toEqual({
      counts: [{ tier: "real", model: "kept", count: 1 }],
    })
  })

  test("filters by exact session ID for all and for a ReadonlySet", async () => {
    const path = await fixture()
    await write(path, [
      selection("tier", "a", "s1"),
      selection("tier", "b", "s10"),
      selection("tier", "c", "s100"),
      selection("tier", "d", "s0"),
    ])
    expect(await readModelCounts(path, "all")).toEqual({
      counts: [
        { tier: "tier", model: "a", count: 1 },
        { tier: "tier", model: "b", count: 1 },
        { tier: "tier", model: "c", count: 1 },
        { tier: "tier", model: "d", count: 1 },
      ],
    })
    expect(await readModelCounts(path, new Set(["s1"]))).toEqual({
      counts: [{ tier: "tier", model: "a", count: 1 }],
    })
    expect(await readModelCounts(path, new Set(["s10", "s100"]))).toEqual({
      counts: [
        { tier: "tier", model: "b", count: 1 },
        { tier: "tier", model: "c", count: 1 },
      ],
    })
    expect(await readModelCounts(path, new Set(["missing"]))).toEqual({ counts: [] })
  })

  test("handles __proto__ and constructor names as plain data", async () => {
    const path = await fixture()
    await write(path, [
      selection("__proto__", "constructor"),
      fallback("constructor", "__proto__"),
      selection("__proto__", "__proto__"),
    ])
    expect(await readModelCounts(path, "all")).toEqual({
      counts: [
        { tier: "__proto__", model: "__proto__", count: 1 },
        { tier: "__proto__", model: "constructor", count: 1 },
        { tier: "constructor", model: "__proto__", count: 1 },
      ],
    })
  })

  test("returns undefined for a missing file and empty counts for an empty file", async () => {
    const path = await fixture()
    expect(await readModelCounts(path, "all")).toBeUndefined()
    await writeFile(path, "")
    expect(await readModelCounts(path, "all")).toEqual({ counts: [] })
  })

  test("skips malformed lines and ignores a partial trailing line", async () => {
    const path = await fixture()
    await writeFile(
      path,
      `${selection("alpha", "m1")}\n{"level":"info","event":"selection","tier":"be`,
    )
    expect(await readModelCounts(path, "all")).toEqual({
      counts: [{ tier: "alpha", model: "m1", count: 1 }],
    })
    await appendFile(path, `ta","model":"m2"}\nnot json\n${selection("gamma", "m3")}`)
    expect(await readModelCounts(path, "all")).toEqual({
      counts: [
        { tier: "alpha", model: "m1", count: 1 },
        { tier: "beta", model: "m2", count: 1 },
      ],
    })
  })

  test("preserves UTF-8 split across a chunk boundary", async () => {
    const path = await fixture()
    const text = selection("tier", "café")
    const bytes = Buffer.from(text, "utf8")
    const index = bytes.indexOf(Buffer.from("é"))
    const prefix = " ".repeat(64 * 1024 - 1 - index)
    expect(prefix.length + index).toBe(64 * 1024 - 1)
    await writeFile(path, `${prefix}${text}\n`)
    expect(await readModelCounts(path, "all")).toEqual({
      counts: [{ tier: "tier", model: "café", count: 1 }],
    })
  })

  test("sorts by tier then model in code-point order", async () => {
    const path = await fixture()
    await write(path, [
      selection("standard", "model-b"),
      selection("premium", "model-a"),
      selection("__proto__", "model-z"),
      selection("premium", "__proto__"),
      selection("standard", "model-a"),
      selection("Zeta", "model-a"),
    ])
    expect(await readModelCounts(path, "all")).toEqual({
      counts: [
        { tier: "Zeta", model: "model-a", count: 1 },
        { tier: "__proto__", model: "model-z", count: 1 },
        { tier: "premium", model: "__proto__", count: 1 },
        { tier: "premium", model: "model-a", count: 1 },
        { tier: "standard", model: "model-a", count: 1 },
        { tier: "standard", model: "model-b", count: 1 },
      ],
    })
  })

  test("allows exactly MAX_PAIRS and rejects one more", async () => {
    const path = await fixture()
    await write(
      path,
      Array.from({ length: MAX_PAIRS }, (_, i) => selection(`t${i % 40}`, `m${i}`)),
    )
    const counts = await readModelCounts(path, "all")
    expect(counts?.counts.length).toBe(MAX_PAIRS)
    await appendFile(path, `${selection("t0", "extra")}\n`)
    await expect(readModelCounts(path, "all")).rejects.toThrow(/pair/i)
  })

  test("rejects empty and over-long tier and model names", async () => {
    const path = await fixture()
    const long = "x".repeat(MAX_NAME)
    await write(path, [selection(long, long)])
    const counts = await readModelCounts(path, "all")
    expect(counts?.counts).toEqual([{ tier: long, model: long, count: 1 }])

    await write(path, [selection("", "model")])
    await expect(readModelCounts(path, "all")).rejects.toThrow(/name/i)
    await write(path, [selection("tier", "")])
    await expect(readModelCounts(path, "all")).rejects.toThrow(/name/i)
    await write(path, [selection(`${long}x`, "model")])
    await expect(readModelCounts(path, "all")).rejects.toThrow(/name/i)
    await write(path, [selection("tier", `${long}x`)])
    await expect(readModelCounts(path, "all")).rejects.toThrow(/name/i)
  })

  test("rejects an oversized record", async () => {
    const path = await fixture()
    await writeFile(path, "x".repeat(1024 * 1024 + 1))
    await expect(readModelCounts(path, "all")).rejects.toThrow(/record/i)
  })

  test("throws AbortError for an aborted signal", async () => {
    const path = await fixture()
    await write(path, [selection("tier", "model")])
    const controller = new AbortController()
    controller.abort()
    await expect(readModelCounts(path, "all", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
    await expect(listLoggedSessions(path, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
  })
})

describe("listLoggedSessions", () => {
  test("collects distinct session IDs of counted events only", async () => {
    const path = await fixture()
    await write(path, [
      selection("t", "m", "s1"),
      fallback("t", "m", "s2"),
      selection("t", "m", "s2"),
      selection("t", "m", "s3", "warn"),
      line({ level: "info", event: "retry", sessionID: "s4", tier: "t", model: "m" }),
      line({ level: "info", event: "restore", sessionID: "s5" }),
      line({ level: "info", event: "selection", tier: "t", model: "m" }),
      "not json",
    ])
    expect(await listLoggedSessions(path)).toEqual(new Set(["s1", "s2"]))
  })

  test("returns undefined for a missing file and an empty set for an empty file", async () => {
    const path = await fixture()
    expect(await listLoggedSessions(path)).toBeUndefined()
    await writeFile(path, "")
    expect(await listLoggedSessions(path)).toEqual(new Set())
  })

  test("allows exactly MAX_LOGGED_SESSIONS and rejects one more", async () => {
    const path = await fixture()
    await write(
      path,
      Array.from({ length: MAX_LOGGED_SESSIONS }, (_, i) => selection("t", "m", `s${i}`)),
    )
    expect((await listLoggedSessions(path))?.size).toBe(MAX_LOGGED_SESSIONS)
    await appendFile(path, `${selection("t", "m", "one-more")}\n`)
    await expect(listLoggedSessions(path)).rejects.toThrow(/session/i)
  })

  test("rejects an oversized record", async () => {
    const path = await fixture()
    await writeFile(path, "x".repeat(1024 * 1024 + 1))
    await expect(listLoggedSessions(path)).rejects.toThrow(/record/i)
  })
})
