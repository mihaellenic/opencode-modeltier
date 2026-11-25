import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDashboardHandler, type DashboardDeps } from "../src/dashboard-handler"
import { parseDashboard } from "../src/dashboard-rpc"
import { MAX_LOGGED_SESSIONS, MAX_PAIRS } from "../src/model-counts"

let root: string
let logPath: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "modeltier-dashboard-"))
  logPath = join(root, "modeltier.log")
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const line = (event: string, sessionID: string, tier: string, model: string) =>
  JSON.stringify({
    level: "info",
    event,
    sessionID,
    tier,
    ...(event === "fallback" ? { to: model } : { model }),
  })
const writeLog = (lines: string[]) => writeFileSync(logPath, `${lines.join("\n")}\n`)
const live = () => new AbortController().signal

function deps(over: Partial<DashboardDeps> = {}): DashboardDeps {
  return {
    logPath,
    directory: "/proj",
    getSession: async (id) => ({
      location: { directory: id.startsWith("p") ? "/proj" : "/other" },
    }),
    loadConfig: async () => ({
      tiers: { premium: ["a/x"], fast: ["a/y", "a/z"] },
      order: ["premium", "fast"],
    }),
    ...over,
  }
}

const sample = () =>
  writeLog([
    line("selection", "p1", "fast", "a/y"),
    line("selection", "o1", "fast", "a/y"),
    line("fallback", "p1", "premium", "a/x"),
    line("selection", "gone", "fast", "a/z"),
  ])

describe("dashboard handler", () => {
  test("global returns all pairs", async () => {
    sample()
    const out = await createDashboardHandler(deps())({ scope: "global" }, live())
    expect(out).toEqual({
      scope: "global",
      recorded: true,
      counts: [
        { tier: "fast", model: "a/y", count: 2 },
        { tier: "fast", model: "a/z", count: 1 },
        { tier: "premium", model: "a/x", count: 1 },
      ],
      configured: [
        { tier: "premium", models: ["a/x"] },
        { tier: "fast", models: ["a/y", "a/z"] },
      ],
      excludedSessions: 0,
    })
  })

  test("project keeps only sessions in this directory; unresolved and throwing are excluded", async () => {
    sample()
    const out = await createDashboardHandler(
      deps({
        getSession: async (id) => {
          if (id === "gone") return undefined
          if (id === "o1") throw new Error("boom")
          return { location: { directory: "/proj" } }
        },
      }),
    )({ scope: "project" }, live())
    expect(out?.counts).toEqual([
      { tier: "fast", model: "a/y", count: 1 },
      { tier: "premium", model: "a/x", count: 1 },
    ])
    expect(out?.excludedSessions).toBe(2)
    expect(out?.recorded).toBe(true)
  })

  test("project excludes sessions of another directory without counting them as excluded", async () => {
    sample()
    const out = await createDashboardHandler(
      deps({
        getSession: async (id) => ({ location: { directory: id === "p1" ? "/proj" : "/x" } }),
      }),
    )({ scope: "project" }, live())
    expect(out?.counts.map((c) => c.count)).toEqual([1, 1])
    expect(out?.excludedSessions).toBe(0)
  })

  test("resolves sessions with bounded concurrency and the same signal", async () => {
    writeLog(Array.from({ length: 30 }, (_, i) => line("selection", `p${i}`, "fast", "a/y")))
    let active = 0
    let peak = 0
    const signal = live()
    const seen = new Set<AbortSignal | undefined>()
    const out = await createDashboardHandler(
      deps({
        getSession: async (_id, s) => {
          seen.add(s)
          active += 1
          peak = Math.max(peak, active)
          await Bun.sleep(1)
          active -= 1
          return { location: { directory: "/proj" } }
        },
      }),
    )({ scope: "project" }, signal)
    expect(out?.counts).toEqual([{ tier: "fast", model: "a/y", count: 30 }])
    expect(peak).toBeLessThanOrEqual(8)
    expect(peak).toBeGreaterThan(1)
    expect([...seen]).toEqual([signal])
  })

  test("session cap and pair cap are unavailable", async () => {
    writeLog(
      Array.from({ length: MAX_LOGGED_SESSIONS + 1 }, (_, i) =>
        line("selection", `p${i}`, "fast", "a/y"),
      ),
    )
    expect(await createDashboardHandler(deps())({ scope: "project" }, live())).toBeUndefined()
    writeLog(Array.from({ length: MAX_PAIRS + 1 }, (_, i) => line("selection", "p1", "t", `m${i}`)))
    expect(await createDashboardHandler(deps())({ scope: "global" }, live())).toBeUndefined()
  })

  test("missing log is not recorded, with configured rows", async () => {
    for (const scope of ["global", "project"] as const) {
      expect(await createDashboardHandler(deps())({ scope }, live())).toEqual({
        scope,
        recorded: false,
        counts: [],
        configured: [
          { tier: "premium", models: ["a/x"] },
          { tier: "fast", models: ["a/y", "a/z"] },
        ],
        excludedSessions: 0,
      })
    }
  })

  test("unreadable log (a directory) is unavailable", async () => {
    mkdirSync(logPath)
    expect(await createDashboardHandler(deps())({ scope: "global" }, live())).toBeUndefined()
    expect(await createDashboardHandler(deps())({ scope: "project" }, live())).toBeUndefined()
  })

  test("aborted signal is unavailable", async () => {
    sample()
    const controller = new AbortController()
    controller.abort()
    expect(
      await createDashboardHandler(deps())({ scope: "global" }, controller.signal),
    ).toBeUndefined()
    const mid = new AbortController()
    const out = await createDashboardHandler(
      deps({
        getSession: async () => {
          mid.abort()
          return { location: { directory: "/proj" } }
        },
      }),
    )({ scope: "project" }, mid.signal)
    expect(out).toBeUndefined()
  })

  test("invalid input is unavailable", async () => {
    sample()
    const handler = createDashboardHandler(deps())
    for (const input of [undefined, null, {}, { scope: "all" }, { scope: 1 }, "global"])
      expect(await handler(input, live())).toBeUndefined()
  })

  test("configured follows order and bad config is unavailable", async () => {
    sample()
    const out = await createDashboardHandler(
      deps({ loadConfig: async () => ({ tiers: { a: ["m"], b: [] }, order: ["b", "a"] }) }),
    )({ scope: "global" }, live())
    expect(out?.configured).toEqual([
      { tier: "b", models: [] },
      { tier: "a", models: ["m"] },
    ])
    const bad = [
      { tiers: {}, order: ["missing"] },
      { tiers: { a: ["x".repeat(257)] }, order: ["a"] },
      { tiers: { a: Array(257).fill("m") }, order: ["a"] },
      {
        tiers: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`t${i}`, []])),
        order: Array.from({ length: 257 }, (_, i) => `t${i}`),
      },
    ]
    for (const config of bad)
      expect(
        await createDashboardHandler(deps({ loadConfig: async () => config }))(
          { scope: "global" },
          live(),
        ),
      ).toBeUndefined()
  })

  test("never throws", async () => {
    sample()
    const failing = createDashboardHandler(
      deps({
        loadConfig: async () => {
          throw new Error("x")
        },
      }),
    )
    expect(await failing({ scope: "global" }, live())).toBeUndefined()
    const hostile = createDashboardHandler(deps({ logPath: "\0bad" }))
    expect(await hostile({ scope: "global" }, live())).toBeUndefined()
    const getter = {
      get scope(): never {
        throw new Error("getter")
      },
    }
    expect(await createDashboardHandler(deps())(getter, live())).toBeUndefined()
  })
})

describe("parseDashboard", () => {
  const good = {
    scope: "global" as const,
    recorded: true,
    counts: [{ tier: "t", model: "m", count: 1 }],
    configured: [{ tier: "t", models: ["m"] }],
    excludedSessions: 0,
  }
  test("accepts a valid shape", () => {
    expect(parseDashboard(good)).toEqual(good)
  })
  test("rejects bad shapes", () => {
    const bad: unknown[] = [
      undefined,
      null,
      [],
      "x",
      { ...good, scope: "all" },
      { ...good, recorded: 1 },
      { ...good, counts: {} },
      { ...good, counts: [{ tier: "t", model: "m", count: -1 }] },
      { ...good, counts: [{ tier: "t", model: "m", count: 1.5 }] },
      { ...good, counts: [{ tier: 1, model: "m", count: 1 }] },
      { ...good, counts: [{ tier: "x".repeat(257), model: "m", count: 1 }] },
      { ...good, counts: Array(MAX_PAIRS + 1).fill({ tier: "t", model: "m", count: 1 }) },
      { ...good, configured: [{ tier: "t", models: [1] }] },
      { ...good, configured: [{ tier: "t", models: Array(257).fill("m") }] },
      { ...good, configured: Array(257).fill({ tier: "t", models: [] }) },
      { ...good, excludedSessions: -1 },
      { ...good, excludedSessions: "0" },
    ]
    for (const value of bad) expect(parseDashboard(value)).toBeUndefined()
  })
})
