import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createWorkspace,
  type HostInfo,
  removeRunRoot,
  settleAll,
  throwAggregated,
} from "./e2e/harness"

const host: HostInfo = { bin: "/nonexistent/opencode", version: "0.0.0", pinned: false }
let approved: string
let saved: string | undefined

beforeEach(() => {
  saved = process.env.MODELTIER_E2E_TMP
  approved = realpathSync(mkdtempSync(join(tmpdir(), "modeltier-cleanup-test-")))
  process.env.MODELTIER_E2E_TMP = approved
})
afterEach(() => {
  if (saved === undefined) delete process.env.MODELTIER_E2E_TMP
  else process.env.MODELTIER_E2E_TMP = saved
  rmSync(approved, { recursive: true, force: true })
})

const base = { label: "t", models: ["m-a"], fakeUrl: "http://127.0.0.1:1" }

test("a build failure removes the scratch root and surfaces the build error", async () => {
  const err = await createWorkspace({
    ...base,
    hooks: {
      host,
      build: () => {
        throw new Error("boom-build")
      },
    },
  }).catch((e) => e)
  expect(String(err.message)).toContain("boom-build")
  expect(readdirSync(approved)).toEqual([])
})

test("a copy failure removes the scratch root", async () => {
  const err = await createWorkspace({
    ...base,
    hooks: {
      host,
      build: () => {},
      copyPlugin: () => {
        throw new Error("boom-copy")
      },
    },
  }).catch((e) => e)
  expect(String(err.message)).toContain("boom-copy")
  expect(readdirSync(approved)).toEqual([])
})

test("an isolation failure removes the scratch root", async () => {
  const err = await createWorkspace({
    ...base,
    fakeUrl: "http://example.com:80",
    hooks: { host, build: () => {}, copyPlugin: (_f, to) => writeFileSync(to, "") },
  }).catch((e) => e)
  expect(String(err.message)).toContain("loopback")
  expect(readdirSync(approved)).toEqual([])
})

test("cleanup still removes the root after success", async () => {
  const ws = await createWorkspace({
    ...base,
    hooks: { host, build: () => {}, copyPlugin: (_f, to) => writeFileSync(to, "") },
  })
  expect(existsSync(ws.root)).toBe(true)
  await ws.cleanup()
  expect(existsSync(ws.root)).toBe(false)
})

test("removeRunRoot refuses anything outside the approved root or not a run directory", () => {
  const outside = mkdtempSync(join(tmpdir(), "modeltier-outside-"))
  try {
    expect(() => removeRunRoot(outside, approved)).toThrow(/refusing/)
    expect(existsSync(outside)).toBe(true)
    const other = join(approved, "not-a-run")
    mkdirSync(other)
    expect(() => removeRunRoot(other, approved)).toThrow(/refusing/)
    expect(() => removeRunRoot(approved, approved)).toThrow(/refusing/)
    const nested = join(approved, "modeltier-e2e-x", "child")
    mkdirSync(nested, { recursive: true })
    expect(() => removeRunRoot(nested, approved)).toThrow(/refusing/)
    expect(() => removeRunRoot("relative", approved)).toThrow(/non-absolute/)
    expect(existsSync(other)).toBe(true)
    const run = join(approved, "modeltier-e2e-x")
    removeRunRoot(run, approved)
    expect(existsSync(run)).toBe(false)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
})

test("settleAll runs every step after a failure and aggregates the errors", async () => {
  const ran: string[] = []
  const errors = await settleAll([
    () => {
      ran.push("a")
      throw new Error("one")
    },
    async () => {
      ran.push("b")
    },
    async () => {
      ran.push("c")
      throw new Error("two")
    },
  ])
  expect(ran).toEqual(["a", "b", "c"])
  expect(errors).toHaveLength(2)
  expect(() => throwAggregated(errors, "m")).toThrow(AggregateError)
  expect(() => throwAggregated([errors[0]], "m")).toThrow("one")
  expect(() => throwAggregated([], "m")).not.toThrow()
})
