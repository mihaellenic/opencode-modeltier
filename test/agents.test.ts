import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { readAgentDecl } from "../src/config/agents"
import type { LogLevel } from "../src/log"

const root = join(import.meta.dir, "fixtures", "agents")

async function read(fixture: string, agentID: string) {
  const logs: { level: LogLevel; event: string }[] = []
  const decl = await readAgentDecl({
    agentID,
    projectDir: join(root, fixture, "project", ".opencode"),
    globalDir: join(root, fixture, "global"),
    logger: (level, event) => {
      logs.push({ level, event })
    },
  })
  return { decl, logs }
}

test("reads modelTier from frontmatter", async () => {
  expect((await read("plain", "a")).decl).toEqual({ tier: "standard" })
})

test("trims and unquotes modelTier, supports agent/ directory", async () => {
  expect((await read("spaced", "a")).decl).toEqual({ tier: "standard" })
  expect((await read("quoted", "a")).decl).toEqual({ tier: "standard" })
})

test("returns tier and model together", async () => {
  expect((await read("both", "a")).decl).toEqual({ tier: "standard", model: "p/m" })
})

test("model without modelTier", async () => {
  expect((await read("modelonly", "a")).decl).toEqual({ model: "p/m" })
})

test("project wins over global", async () => {
  expect((await read("layered", "a")).decl).toEqual({ tier: "project" })
  expect((await read("globalonly", "a")).decl).toEqual({ tier: "global" })
})

test("reads agents.<id> from JSONC", async () => {
  expect((await read("jsonc", "review")).decl).toEqual({ tier: "cheap", model: "p/m" })
})

test("nested ids map to subdirectories", async () => {
  expect((await read("nested", "team/reviewer")).decl).toEqual({ tier: "deep" })
})

test("no file yields undefined", async () => {
  const r = await read("empty", "a")
  expect(r.decl).toBeUndefined()
  expect(r.logs).toEqual([])
})

test("malformed YAML yields undefined with warning and does not fall through to global", async () => {
  const r = await read("malformed", "a")
  expect(r.decl).toBeUndefined()
  expect(r.logs.some((l) => l.level === "warn")).toBe(true)
})

test("malformed JSONC yields undefined with warning and does not fall through", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mt-agents-"))
  mkdirSync(join(tmp, "project", ".opencode"), { recursive: true })
  writeFileSync(join(tmp, "project", "opencode.json"), '{ "agents": { "review": ')
  const logs: LogLevel[] = []
  const decl = await readAgentDecl({
    agentID: "review",
    projectDir: join(tmp, "project", ".opencode"),
    globalDir: join(root, "badjson", "global"),
    logger: (level) => {
      logs.push(level)
    },
  })
  expect(decl).toBeUndefined()
  expect(logs).toContain("warn")
})

test("rejects path traversal ids", async () => {
  expect((await read("layered", "../a")).decl).toBeUndefined()
  expect((await read("layered", "/etc/a")).decl).toBeUndefined()
})

// Builds a scratch tree: <tmp>/config/opencode (global dir), <tmp>/project/.opencode (project dir).
function scratch(files: Record<string, string>) {
  const tmp = mkdtempSync(join(tmpdir(), "mt-agents-"))
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    writeFileSync(join(tmp, rel), content)
  }
  return {
    read: async (agentID: string) => {
      const logs: LogLevel[] = []
      const decl = await readAgentDecl({
        agentID,
        projectDir: join(tmp, "project", ".opencode"),
        globalDir: join(tmp, "config", "opencode"),
        logger: (level) => {
          logs.push(level)
        },
      })
      return { decl, logs }
    },
  }
}

const md = (fields: string) => `---\n${fields}\n---\nbody\n`
const cfg = (fields: object) => JSON.stringify({ agents: { a: fields } })

test("does not read the spurious global parent opencode.json beside the global dir", async () => {
  const s = scratch({ "config/opencode.json": cfg({ modelTier: "parent" }) })
  expect((await s.read("a")).decl).toBeUndefined()
})

test("reads global opencode.json inside the global dir", async () => {
  const s = scratch({ "config/opencode/opencode.json": cfg({ modelTier: "g" }) })
  expect((await s.read("a")).decl).toEqual({ tier: "g" })
})

test("native precedence: global json < global md < project direct json < .opencode json < .opencode md", async () => {
  const files: Record<string, string> = {
    "config/opencode/opencode.json": cfg({ modelTier: "t1" }),
    "config/opencode/agents/a.md": md("modelTier: t2"),
    "project/opencode.json": cfg({ modelTier: "t3" }),
    "project/.opencode/opencode.json": cfg({ modelTier: "t4" }),
    "project/.opencode/agents/a.md": md("modelTier: t5"),
  }
  const order = [
    "config/opencode/opencode.json",
    "config/opencode/agents/a.md",
    "project/opencode.json",
    "project/.opencode/opencode.json",
    "project/.opencode/agents/a.md",
  ]
  for (let i = order.length; i >= 1; i--) {
    const subset = Object.fromEntries(order.slice(0, i).map((f) => [f, files[f] as string]))
    expect((await scratch(subset).read("a")).decl).toEqual({ tier: `t${i}` })
  }
})

test("opencode.jsonc outranks opencode.json in the same directory; agents/ outranks agent/", async () => {
  const j = scratch({
    "project/.opencode/opencode.json": cfg({ modelTier: "json" }),
    "project/.opencode/opencode.jsonc": cfg({ modelTier: "jsonc" }),
  })
  expect((await j.read("a")).decl).toEqual({ tier: "jsonc" })
  const m = scratch({
    "project/.opencode/agent/a.md": md("modelTier: singular"),
    "project/.opencode/agents/a.md": md("modelTier: plural"),
  })
  expect((await m.read("a")).decl).toEqual({ tier: "plural" })
})

test("fields merge across layers instead of whole-entry shadowing", async () => {
  const s = scratch({
    "config/opencode/agents/a.md": md("modelTier: standard"),
    "project/.opencode/agents/a.md": md("model: p/m"),
  })
  expect((await s.read("a")).decl).toEqual({ tier: "standard", model: "p/m" })
  const o = scratch({
    "config/opencode/agents/a.md": md("modelTier: low\nmodel: g/m"),
    "project/.opencode/agents/a.md": md("modelTier: high"),
  })
  expect((await o.read("a")).decl).toEqual({ tier: "high", model: "g/m" })
})

test("disabled discards lower layers but later layers re-add", async () => {
  const s = scratch({
    "config/opencode/agents/a.md": md("modelTier: low"),
    "project/.opencode/agents/a.md": md("disabled: true"),
  })
  expect((await s.read("a")).decl).toEqual({})
  const r = scratch({
    "config/opencode/agents/a.md": md("modelTier: low\nmodel: g/m"),
    "project/.opencode/agents/a.md": md("disabled: true"),
    "project/.opencode/agents/b.md": md("modelTier: other"),
  })
  expect((await r.read("a")).decl).toEqual({})
  const x = scratch({
    "config/opencode/agents/a.md": md("modelTier: low\nmodel: g/m"),
    "project/.opencode/opencode.json": cfg({ disabled: true }),
    "project/.opencode/agents/a.md": md("modelTier: back"),
  })
  expect((await x.read("a")).decl).toEqual({ tier: "back" })
})

test("mode/modes directories are read (top-level ids only) above agents/", async () => {
  const s = scratch({
    "project/.opencode/agents/a.md": md("modelTier: agent"),
    "project/.opencode/modes/a.md": md("modelTier: mode"),
  })
  expect((await s.read("a")).decl).toEqual({ tier: "mode" })
  const n = scratch({ "project/.opencode/modes/team/a.md": md("modelTier: x") })
  expect((await n.read("team/a")).decl).toBeUndefined()
})

test("an invalid lower layer fails closed", async () => {
  const s = scratch({
    "config/opencode/agents/a.md": md("modelTier: [unclosed"),
    "project/.opencode/agents/a.md": md("modelTier: ok"),
  })
  const r = await s.read("a")
  expect(r.decl).toBeUndefined()
  expect(r.logs).toContain("warn")
})

test("a modeltier/<tier> model declares the tier; an explicit modelTier wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mt-agents-"))
  const projectDir = join(dir, ".opencode")
  mkdirSync(join(projectDir, "agents"), { recursive: true })
  const decl = (front: string) => {
    writeFileSync(join(projectDir, "agents", "a.md"), `---\n${front}\n---\n`)
    return readAgentDecl({ agentID: "a", projectDir, globalDir: join(dir, "g"), logger: () => {} })
  }
  expect(await decl("model: modeltier/cheap")).toEqual({ tier: "cheap", model: "modeltier/cheap" })
  expect((await decl("model: modeltier/cheap\nmodelTier: standard"))?.tier).toBe("standard")
})
