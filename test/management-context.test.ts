import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createManagementContext, review } from "../src/management/context"

test("reports effective pools, provenance and missing models without exposing config contents", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "mt-context-"))
  const globalDir = join(root, "global")
  const projectDir = join(root, "project", ".opencode")
  async function put(path: string, text: string) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text)
  }
  try {
    await put(join(globalDir, "modeltier.jsonc"), '{"tiers":{"cheap":["p/old"],"premium":["p/b"]}}')
    await put(
      join(projectDir, "modeltier.json"),
      '{"tiers":{"cheap":["p/a","p/missing",{"password":"CANARY_TIER"}]}}',
    )
    await put(
      join(globalDir, "opencode.json"),
      '{"secret":"CANARY_CONFIG","agents":{"reviewer":{"modelTier":"premium","model":"p/b"}}}',
    )
    await put(
      join(projectDir, "agents/reviewer.md"),
      "---\nmodelTier: cheap\n---\nCANARY_AGENT_BODY\n",
    )
    const load = createManagementContext({
      globalDir,
      projectDir,
      listModels: async () => ["p/a", "p/b", "modeltier/cheap"],
      listAgents: async () => ["reviewer"],
    })
    const snapshot = await load()
    expect(snapshot.tiers).toEqual([
      { name: "cheap", scope: "project", models: ["p/a", "p/missing"], replacesGlobal: true },
      { name: "premium", scope: "global", models: ["p/b"], replacesGlobal: false },
    ])
    expect(review(snapshot)).toContain("p/missing (unavailable)")
    expect(review(snapshot)).toContain("reviewer → cheap")
    expect(review(snapshot)).toContain("p/b overridden")
    expect(JSON.stringify(snapshot)).not.toContain("CANARY")
    expect(snapshot.models).toEqual(["p/a", "p/b"])
    await put(join(projectDir, "modeltier.jsonc"), '{"tiers":{}}')
    expect(review(await load())).toContain("project config blocks all tiers")
  } finally {
    await rm(root, { recursive: true })
  }
})
