import { describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { checkPackFiles } from "../scripts/check-pack"

const root = fileURLToPath(new URL("..", import.meta.url))
const read = (path: string): string => readFileSync(`${root}${path}`, "utf8")
const manifest = JSON.parse(read("package.json"))

describe("package manifest", () => {
  test("names the package", () => {
    expect(manifest.name).toBe("opencode-modeltier")
  })

  test("exports the server and tui entrypoints and nothing else", () => {
    expect(manifest.exports).toEqual({
      "./server": "./dist/server.js",
      "./tui": "./dist/tui.js",
    })
  })

  test("publishes dist and the root entrypoints", () => {
    expect(manifest.files).toContain("dist/")
    expect(manifest.files).toContain("server.js")
    expect(manifest.files).toContain("tui.js")
  })

  test("root tui.js shim exists", () => {
    expect(existsSync(`${root}tui.js`)).toBe(true)
  })

  test("declares a ^2 plugin peer dependency and no engines cap", () => {
    expect(manifest.peerDependencies["@opencode/plugin"]).toBe("^2")
    expect(manifest.engines).toBeUndefined()
  })

  test("marks the host-provided tui peers optional, but not the plugin", () => {
    expect(manifest.peerDependenciesMeta["@opentui/solid"]).toEqual({ optional: true })
    expect(manifest.peerDependenciesMeta["solid-js"]).toEqual({ optional: true })
    expect(manifest.peerDependenciesMeta["@opencode/plugin"]).toBeUndefined()
  })

  test("publishes publicly", () => {
    expect(manifest.publishConfig.access).toBe("public")
  })

  test("exposes the standard scripts", () => {
    for (const name of ["build", "test", "typecheck", "lint", "format", "check"]) {
      expect(manifest.scripts[name]).toBeString()
    }
  })

  test("declares the verified repository, homepage and issue tracker", () => {
    expect(manifest.repository).toEqual({
      type: "git",
      url: "git+https://github.com/mihaellenic/opencode-modeltier.git",
    })
    expect(manifest.homepage).toBe("https://github.com/mihaellenic/opencode-modeltier#readme")
    expect(manifest.bugs.url).toBe("https://github.com/mihaellenic/opencode-modeltier/issues")
  })

  test("builds server and tui bundles into a fresh outdir; the server default export is the plugin, re-exported by server.js", async () => {
    // Isolated directory: never touches or trusts a pre-existing ./dist.
    // The TUI bundle is only checked for existence: it imports host-provided deps.
    const dir = mkdtempSync(join(tmpdir(), "modeltier-build-"))
    try {
      const result = Bun.spawnSync(["bun", "scripts/build.ts"], {
        cwd: root,
        env: { ...process.env, MODELTIER_BUILD_OUTDIR: join(dir, "dist") },
      })
      expect(result.exitCode).toBe(0)
      expect(existsSync(join(dir, "dist", "server.js"))).toBe(true)
      expect(existsSync(join(dir, "dist", "tui.js"))).toBe(true)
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

describe("documentation", () => {
  const readme = read("README.md")

  test("README has the required headings", () => {
    for (const heading of ["Known limitations", "Tier files", "modelTier"]) {
      expect(readme).toMatch(new RegExp(`^#{1,4} .*${heading}`, "m"))
    }
  })

  test("README documents the real configuration, limits and versions", () => {
    for (const needle of [
      "modeltier.jsonc",
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "modeltier.log",
      "2.1.4",
      "2.2.0",
      "tier-<name>",
      "marker",
      "ambiguous",
      "10",
    ]) {
      expect(readme).toContain(needle)
    }
  })

  test("README does not invent a repository URL", () => {
    expect(readme).not.toMatch(/github\.com\/(?!anomalyco\/opencode)/)
  })

  test("README discloses project overrides, cross-provider data, the unrotated log and CI status", () => {
    const text = readme.replace(/\s+/g, " ")
    expect(readme).toMatch(/^## Security and trust/m)
    for (const needle of [
      "override your global tiers",
      "sent to another provider",
      "never rotated",
      "have not run on GitHub yet",
      "Debian 12",
    ]) {
      expect(text).toContain(needle)
    }
  })

  test("CONTRIBUTING and CHANGELOG exist", () => {
    expect(read("CONTRIBUTING.md")).toContain("bun run check")
    expect(read("CHANGELOG.md")).toStartWith("# Changelog")
  })
})

describe("npm pack", () => {
  test("ships only the allowed files", () => {
    const r = Bun.spawnSync(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: root,
    })
    expect(r.exitCode).toBe(0)
    const files = (JSON.parse(r.stdout.toString())[0].files as { path: string }[]).map(
      (f) => f.path,
    )
    expect(checkPackFiles(files, { requireBuilt: false })).toEqual([])
    for (const f of ["README.md", "LICENSE", "package.json", "server.js", "tui.js"])
      expect(files).toContain(f)
  })

  test("checkPackFiles rejects stray files, requires the root shims always and both dist outputs when built", () => {
    const base = [
      "README.md",
      "LICENSE",
      "package.json",
      "server.js",
      "tui.js",
      "dist/server.js",
      "dist/tui.js",
    ]
    expect(checkPackFiles(base, { requireBuilt: true })).toEqual([])
    expect(checkPackFiles(base, { requireBuilt: false })).toEqual([])
    expect(checkPackFiles([...base, "src/server.ts"], { requireBuilt: true })).toHaveLength(1)
    expect(checkPackFiles([...base, "dist/server.js.map"], { requireBuilt: true })).toHaveLength(1)
    expect(checkPackFiles([...base, "dist/tui.js.map"], { requireBuilt: true })).toHaveLength(1)
    expect(
      checkPackFiles(
        base.filter((f) => f !== "dist/server.js"),
        { requireBuilt: true },
      ),
    ).toHaveLength(1)
    expect(
      checkPackFiles(
        base.filter((f) => f !== "dist/tui.js"),
        { requireBuilt: true },
      ),
    ).toHaveLength(1)
    expect(
      checkPackFiles(
        base.filter((f) => f !== "tui.js"),
        { requireBuilt: true },
      ),
    ).toHaveLength(1)
    expect(
      checkPackFiles(
        base.filter((f) => f !== "tui.js"),
        { requireBuilt: false },
      ),
    ).toHaveLength(1)
    expect(checkPackFiles(base.slice(1), { requireBuilt: false })).toHaveLength(1)
  })
})

describe("release workflow", () => {
  const release = read(".github/workflows/release.yml")

  test("uses the published release-please-action v5", () => {
    expect(release).toMatch(/googleapis\/release-please-action@[0-9a-f]{40} # v5/)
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

  test("only validates when a release PR branch exists", () => {
    expect(job?.if).toContain("outputs.prs_created == 'true'")
    expect(job?.if).toContain("outputs.pr_branch != ''")
  })

  test("validation job is read-only; only the report job can write statuses", () => {
    expect(job?.permissions).toEqual({ contents: "read" })
    expect(doc.jobs["report-release-pr"]?.permissions).toEqual({ statuses: "write" })
  })

  test("checks out the release PR branch without persisting credentials", () => {
    const checkout = job?.steps.find((s) => s.uses?.startsWith("actions/checkout@"))
    expect(checkout?.with?.ref).toBe(prBranchExpr)
    expect(checkout?.with?.["persist-credentials"]).toBe(false)
  })

  test("reports status on the checked-out commit SHA", () => {
    const sha = job?.steps.find((s) => s.id === "sha")
    expect(sha?.run).toContain("git rev-parse HEAD")
    const report = doc.jobs["report-release-pr"]?.steps.find((s) =>
      s.run?.includes("statuses/$SHA"),
    )
    expect(report?.env?.SHA).toBe("${{ needs.validate-release-pr.outputs.sha }}")
  })
})
