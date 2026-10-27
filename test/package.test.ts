import { describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const root = fileURLToPath(new URL("..", import.meta.url))
const read = (path: string): string => readFileSync(`${root}${path}`, "utf8")
const manifest = JSON.parse(read("package.json"))

describe("package manifest", () => {
  test("names the package", () => {
    expect(manifest.name).toBe("opencode-modeltier")
  })

  test("exports only the server entrypoint", () => {
    expect(manifest.exports["./server"]).toBe("./dist/server.js")
  })

  test("publishes dist and the root entrypoint", () => {
    expect(manifest.files).toContain("dist/")
    expect(manifest.files).toContain("server.js")
  })

  test("declares a ^2 plugin peer dependency and no engines cap", () => {
    expect(manifest.peerDependencies["@opencode/plugin"]).toBe("^2")
    expect(manifest.engines).toBeUndefined()
  })

  test("publishes publicly", () => {
    expect(manifest.publishConfig.access).toBe("public")
  })

  test("exposes the standard scripts", () => {
    for (const name of ["build", "test", "typecheck", "lint", "format", "check"]) {
      expect(manifest.scripts[name]).toBeString()
    }
  })

  test("does not declare an unverified repository", () => {
    expect(manifest.repository).toBeUndefined()
  })

  test("builds a server bundle whose default export is the plugin, re-exported by server.js", async () => {
    // Isolated directory: never touches or trusts a pre-existing ./dist.
    const dir = mkdtempSync(join(tmpdir(), "modeltier-build-"))
    try {
      const result = Bun.spawnSync(["bun", "scripts/build.ts"], {
        cwd: root,
        env: { ...process.env, MODELTIER_BUILD_OUTDIR: join(dir, "dist") },
      })
      expect(result.exitCode).toBe(0)
      expect(existsSync(join(dir, "dist", "server.js"))).toBe(true)
      copyFileSync(`${root}server.js`, join(dir, "server.js"))
      const built = (await import(join(dir, "dist", "server.js"))).default
      const rootExport = (await import(join(dir, "server.js"))).default
      expect(built.id).toBe("modeltier")
      expect(built.setup).toBeFunction()
      expect(rootExport).toBe(built)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("release workflow", () => {
  const release = read(".github/workflows/release.yml")

  test("uses the published release-please-action v5", () => {
    expect(release).toContain("googleapis/release-please-action@v5")
  })

  test("validates release PRs without extra secrets", () => {
    expect(release).toContain("validate-release-pr:")
    expect(release).toContain("release-pr-quality")
    expect(release).not.toContain("secrets.")
  })

  type Step = {
    id?: string
    uses?: string
    with?: Record<string, string | boolean>
    env?: Record<string, string>
    run?: string
  }
  const doc = parse(release) as {
    jobs: Record<string, { if?: string; permissions?: Record<string, string>; steps: Step[] }>
  }
  const job = doc.jobs["validate-release-pr"]
  const prBranchExpr = ["${{", "needs.release-please.outputs.pr_branch", "}}"].join(" ")
  const shaExpr = ["${{", "steps.sha.outputs.sha", "}}"].join(" ")

  test("only validates when a release PR branch exists", () => {
    expect(job?.if).toContain("outputs.prs_created == 'true'")
    expect(job?.if).toContain("outputs.pr_branch != ''")
  })

  test("validation job has least-privilege permissions", () => {
    expect(job?.permissions).toEqual({ contents: "read", statuses: "write" })
  })

  test("checks out the release PR branch without persisting credentials", () => {
    const checkout = job?.steps.find((s) => s.uses?.startsWith("actions/checkout@"))
    expect(checkout?.with?.ref).toBe(prBranchExpr)
    expect(checkout?.with?.["persist-credentials"]).toBe(false)
  })

  test("reports status on the checked-out commit SHA", () => {
    const sha = job?.steps.find((s) => s.id === "sha")
    expect(sha?.run).toContain("git rev-parse HEAD")
    const report = job?.steps.find((s) => s.run?.includes("statuses/$SHA"))
    expect(report?.env?.SHA).toBe(shaExpr)
  })
})
