import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { applyFile } from "../src/management/files"
import { createPlanner, parseProposal } from "../src/management/plan"
import { createPreviews } from "../src/management/previews"

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "mt-plan-"))
  const globalDir = join(root, "global")
  const projectDir = join(root, "project", ".opencode")
  const agent = join(projectDir, "agents/reviewer.md")
  const tierFile = join(projectDir, "modeltier.jsonc")
  await mkdir(dirname(agent), { recursive: true })
  await mkdir(globalDir)
  await writeFile(agent, "---\ndescription: Review\nmodelTier: old # keep\n---\nKeep body.\n")
  await writeFile(tierFile, '{\n  // keep\n  "tiers": {"old": ["p/a"]}\n}\n')
  const listModels = () => Promise.resolve(["p/a", "q/b"])
  const plan = createPlanner({
    globalDir,
    projectDir,
    listModels,
    listAgents: async () => ["reviewer"],
  })
  return { root, globalDir, projectDir, agent, tierFile, plan }
}

const proposal = parseProposal(
  JSON.stringify({
    scope: "project",
    edits: [
      { type: "set-pool", tier: "new", models: ["q/b"] },
      { type: "assign-agent", agent: "reviewer", tier: "new" },
    ],
  }),
)
if (!("edits" in proposal)) throw new Error("expected edits")

test("preview never writes; only approval for the same owner applies the exact edits once", async () => {
  const f = await fixture()
  try {
    const previews = createPreviews(f.plan)
    const initial = await readFile(f.agent, "utf8")
    const { id, text } = await previews.preview("session-a", proposal)
    expect(text).toContain("q")
    expect(text).toContain('+modelTier: "new" # keep')
    expect(await readFile(f.agent, "utf8")).toBe(initial)
    await expect(previews.apply("session-b", id)).rejects.toThrow("No matching")
    await previews.apply("session-a", id)
    expect(await readFile(f.agent, "utf8")).toBe(initial.replace("old", '"new"'))
    expect(await readFile(f.tierFile, "utf8")).toContain("// keep")
    await expect(previews.apply("session-a", id)).rejects.toThrow("No matching")
  } finally {
    await rm(f.root, { recursive: true })
  }
})

test("rejects stale files, unsafe paths, and unknown models", async () => {
  const f = await fixture()
  try {
    const previews = createPreviews(f.plan)
    const { id } = await previews.preview("owner", proposal)
    await writeFile(join(f.globalDir, "modeltier.jsonc"), '{"tiers":{"new":["p/a"]}}')
    await expect(previews.apply("owner", id)).rejects.toThrow("changed")
    expect(await readFile(f.agent, "utf8")).toContain("modelTier: old")
    await expect(
      f.plan({
        scope: "project",
        edits: [{ type: "set-pool", tier: "new", models: ["x/guessed"] }],
      }),
    ).rejects.toThrow("not available")
    await symlink(f.agent, join(f.projectDir, "opencode.json"))
    await expect(f.plan(proposal)).rejects.toThrow()
    expect(() =>
      parseProposal(
        '{"scope":"project","edits":[{"type":"assign-agent","agent":"../x","tier":"new"}]}',
      ),
    ).toThrow()
  } finally {
    await rm(f.root, { recursive: true })
  }
})

test("cancelling consumes a preview without editing anything", async () => {
  const f = await fixture()
  try {
    const previews = createPreviews(f.plan)
    const { id } = await previews.preview("owner", proposal)
    expect(previews.cancel("owner", id)).toBe(true)
    await expect(previews.apply("owner", id)).rejects.toThrow("No matching")
    expect(await readFile(f.agent, "utf8")).toContain("modelTier: old")
  } finally {
    await rm(f.root, { recursive: true })
  }
})

test("global edits touch only global files and describe the current project's override", async () => {
  const f = await fixture()
  try {
    const file = join(f.globalDir, "modeltier.json")
    await writeFile(file, '{ "tiers": {"old": ["q/b"]}, "other": true }\n')
    const previews = createPreviews(f.plan)
    const { id, text } = await previews.preview("owner", {
      scope: "global",
      edits: [{ type: "set-pool", tier: "old", models: ["p/a", "q/b"] }],
    })
    expect(text).toContain("Project overrides global tier old")
    expect(text).toContain("old providers: q → p, q")
    expect(text).toContain("Sessions can go to any of these providers")
    const local = await readFile(f.tierFile, "utf8")
    expect((await previews.apply("owner", id)).written).toEqual([file])
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      tiers: { old: ["p/a", "q/b"] },
      other: true,
    })
    expect(await readFile(f.tierFile, "utf8")).toBe(local)
  } finally {
    await rm(f.root, { recursive: true })
  }
})

test("repair preserves unrelated config and fails closed when the other candidate exists", async () => {
  const f = await fixture()
  const repair = {
    scope: "project",
    edits: [{ type: "repair-tiers" }, { type: "set-pool", tier: "fresh", models: ["p/a"] }],
  } as const
  try {
    await writeFile(f.tierFile, '{\n  // unrelated\n  "other": true,\n  "tiers": false\n}\n')
    const previews = createPreviews(f.plan)
    const edit = () =>
      previews.preview("owner", {
        scope: repair.scope,
        edits: [repair.edits[0], { ...repair.edits[1], models: [...repair.edits[1].models] }],
      })
    const { id } = await edit()
    await previews.apply("owner", id)
    const repaired = await readFile(f.tierFile, "utf8")
    expect(repaired).toContain("// unrelated")
    expect(repaired).toContain('"other": true')
    expect(repaired).toContain('"fresh"')
    await writeFile(join(f.projectDir, "modeltier.json"), "{}")
    await expect(edit()).rejects.toThrow("Resolve the conflict")
  } finally {
    await rm(f.root, { recursive: true })
  }
})

test("expired previews and superseded requests cannot write", async () => {
  const f = await fixture()
  try {
    let time = 0
    const previews = createPreviews(f.plan, () => time)
    const { id } = await previews.preview("owner", proposal)
    time += 5 * 60_000
    await expect(previews.apply("owner", id)).rejects.toThrow("No matching")
    const old = previews.begin("owner")
    previews.begin("owner")
    await expect(previews.preview("owner", proposal, old)).rejects.toThrow("superseded")
    expect(await readFile(f.agent, "utf8")).toContain("modelTier: old")
  } finally {
    await rm(f.root, { recursive: true })
  }
})

test("an I/O failure after one file stops the write and reports exactly which file was saved", async () => {
  const f = await fixture()
  try {
    const previews = createPreviews(f.plan, Date.now, (file) => {
      if (file.path === f.agent) throw new Error("unexpected disk failure")
      applyFile(file)
    })
    const { id } = await previews.preview("owner", proposal)
    expect(await previews.apply("owner", id)).toEqual({ written: [f.tierFile], failed: f.agent })
    expect(await readFile(f.agent, "utf8")).toContain("modelTier: old")
  } finally {
    await rm(f.root, { recursive: true })
  }
})
