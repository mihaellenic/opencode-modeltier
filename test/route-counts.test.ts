import { afterEach, describe, expect, test } from "bun:test"
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLogger } from "../src/log"
import { createRouteCounts, readRouteCounts } from "../src/route-counts"

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "route-counts-"))
  dirs.push(dir)
  return join(dir, "log.jsonl")
}

const event = (event: string, sessionID: string, tier: string, level = "info") =>
  JSON.stringify({ at: new Date().toISOString(), level, event, sessionID, tier })

describe("readRouteCounts", () => {
  test("counts only selection and fallback info for the exact session", async () => {
    const path = await fixture()
    await writeFile(
      path,
      [
        event("selection", "s1", "alpha"),
        event("fallback", "s1", "__proto__"),
        event("selection", "s10", "alpha"),
        event("retry", "s1", "ignored"),
        event("fallback", "s1", "alpha", "warn"),
        JSON.stringify({ type: "selection", sessionID: "s1", tier: "spam" }),
      ].join("\n") + "\n",
    )
    const cursor = await readRouteCounts(path, "s1")
    expect(cursor?.counts).toEqual([
      { tier: "__proto__", count: 1 },
      { tier: "alpha", count: 1 },
    ])
  })

  test("resumes from cursor, ignores incomplete and malformed lines, resets on truncation", async () => {
    const path = await fixture()
    const logger = createLogger(path)
    logger("info", "selection", { sessionID: "s", tier: "a" })
    const first = await readRouteCounts(path, "s")
    expect(first?.counts).toEqual([{ tier: "a", count: 1 }])
    const next = event("fallback", "s", "b")
    await appendFile(path, next.slice(0, 20))
    expect((await readRouteCounts(path, "s", first))?.counts).toEqual([{ tier: "a", count: 1 }])
    await appendFile(path, next.slice(20) + "\nnope\n")
    expect((await readRouteCounts(path, "s", first))?.counts).toEqual([
      { tier: "a", count: 1 },
      { tier: "b", count: 1 },
    ])
    await writeFile(path, event("selection", "s", "c") + "\n")
    expect((await readRouteCounts(path, "s", first))?.counts).toEqual([{ tier: "c", count: 1 }])
  })

  test("preserves UTF-8 split across chunks and resumes at exact byte offset", async () => {
    const path = await fixture()
    const prefix = " ".repeat(64 * 1024 - 1)
    const line = event("selection", "s", "café")
    await writeFile(path, `${prefix}${line}\n`)
    const first = await readRouteCounts(path, "s")
    expect(first?.counts).toEqual([{ tier: "café", count: 1 }])
    expect(first?.offset).toBe(Buffer.byteLength(prefix + line + "\n"))
    await appendFile(path, `${event("fallback", "s", "café")}\n`)
    expect((await readRouteCounts(path, "s", first))?.counts).toEqual([{ tier: "café", count: 2 }])
  })

  test("returns undefined for missing and empty logs", async () => {
    const path = await fixture()
    expect(await readRouteCounts(path, "s")).toBeUndefined()
    await writeFile(path, "")
    expect((await readRouteCounts(path, "s"))?.counts).toEqual([])
  })

  test("checks cancellation and can recover after an oversized trailing record", async () => {
    const path = await fixture()
    const controller = new AbortController()
    controller.abort()
    await expect(readRouteCounts(path, "s", undefined, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
    await writeFile(path, `${"x".repeat(1024 * 1024 + 1)}`)
    await expect(readRouteCounts(path, "s")).rejects.toThrow(/record/i)
    await writeFile(path, `${event("selection", "s", "recovered")}\n`)
    expect((await readRouteCounts(path, "s"))?.counts).toEqual([{ tier: "recovered", count: 1 }])
  })

  test("rejects tier budget overflow", async () => {
    const path = await fixture()
    await writeFile(
      path,
      Array.from({ length: 257 }, (_, i) => event("selection", "s", `t${i}`)).join("\n") + "\n",
    )
    await expect(readRouteCounts(path, "s")).rejects.toThrow(/tier/i)
  })

  test("keeps the observed cursor after shrink before an identical tail returns", async () => {
    const path = await fixture()
    const old = event("selection", "s", "old")
    const replacement = event("selection", "s", "new")
    expect(replacement.length).toBe(old.length)
    const tail = JSON.stringify({
      at: new Date().toISOString(),
      level: "info",
      event: "fallback",
      sessionID: "s",
      tier: "tail",
      padding: "x".repeat(4096),
    })
    const reader = createRouteCounts(path)
    await writeFile(path, `${old}\n${tail}\n`)
    expect((await reader("s"))?.counts).toEqual([
      { tier: "old", count: 1 },
      { tier: "tail", count: 1 },
    ])
    await writeFile(path, `${replacement}\n`)
    expect((await reader("s"))?.counts).toEqual([{ tier: "new", count: 1 }])
    await appendFile(path, `${tail}\n`)
    expect((await reader("s"))?.counts).toEqual([
      { tier: "new", count: 1 },
      { tier: "tail", count: 1 },
    ])
  })
})
