import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import {
  expectedIntegrity,
  hostBinaryPath,
  hostLockDir,
  PINNED_HOST_INTEGRITY,
  sanitizedEnv,
  verifyLockIntegrity,
} from "../scripts/install-host"
import { PINNED_HOST_VERSION } from "./e2e/harness"

const root = fileURLToPath(new URL("..", import.meta.url))
const read = (path: string): string => readFileSync(`${root}${path}`, "utf8")

type Step = {
  id?: string
  if?: string
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}
type Job = {
  if?: string
  steps: Step[]
  "timeout-minutes"?: number
  "runs-on"?: string
  needs?: string | string[]
  environment?: string
  permissions?: Record<string, string>
}

describe("pinned host installation", () => {
  test("the pinned version and integrity are exact and consistent with the dev dependency", () => {
    const manifest = JSON.parse(read("package.json"))
    expect(PINNED_HOST_VERSION).toBe("2.1.4")
    expect(manifest.devDependencies["@opencode/plugin"]).toBe(PINNED_HOST_VERSION)
    expect(expectedIntegrity(PINNED_HOST_VERSION)).toBe(PINNED_HOST_INTEGRITY[PINNED_HOST_VERSION])
    expect(expectedIntegrity(PINNED_HOST_VERSION)).toStartWith("sha512-")
  })

  test("an unpinned version has no expected integrity and is refused", () => {
    expect(() => expectedIntegrity("9.9.9")).toThrow(/no pinned integrity/)
  })

  const lock = (version: string, integrity: string) => ({
    packages: {
      "node_modules/@opencode/cli": {
        version,
        integrity,
        resolved: "https://registry.npmjs.org/@opencode/cli/-/cli.tgz",
      },
    },
  })

  test("verifyLockIntegrity accepts the pinned artifact only", () => {
    const good = PINNED_HOST_INTEGRITY[PINNED_HOST_VERSION] as string
    expect(() => verifyLockIntegrity(lock("2.1.4", good), "2.1.4")).not.toThrow()
    expect(() => verifyLockIntegrity(lock("2.1.4", "sha512-other"), "2.1.4")).toThrow(/integrity/)
    expect(() => verifyLockIntegrity(lock("2.2.0", good), "2.1.4")).toThrow(/version/)
    expect(() => verifyLockIntegrity({ packages: {} }, "2.1.4")).toThrow(/not installed/)
  })

  test("the committed host lock pins the whole graph and passes the verifier", () => {
    const lock = JSON.parse(
      readFileSync(`${hostLockDir(PINNED_HOST_VERSION)}/package-lock.json`, "utf8"),
    )
    expect(() => verifyLockIntegrity(lock, PINNED_HOST_VERSION)).not.toThrow()
    const names = Object.keys(lock.packages).filter((k) => k !== "")
    expect(names.length).toBeGreaterThan(1)
    expect(names).toContain("node_modules/@opencode/cli-linux-x64")
  })

  test("verifyLockIntegrity rejects an unpinned transitive or platform package", () => {
    const good = PINNED_HOST_INTEGRITY[PINNED_HOST_VERSION] as string
    const root = {
      version: "2.1.4",
      integrity: good,
      resolved: "https://registry.npmjs.org/a.tgz",
    }
    const plat = {
      version: "2.1.4",
      integrity: "sha512-x",
      resolved: "https://registry.npmjs.org/b.tgz",
    }
    const mk = (p: object) => ({
      packages: { "node_modules/@opencode/cli": root, "node_modules/p": p },
    })
    expect(() => verifyLockIntegrity(mk(plat), "2.1.4")).not.toThrow()
    expect(() => verifyLockIntegrity(mk({ ...plat, integrity: undefined }), "2.1.4")).toThrow(
      /integrity/,
    )
    expect(() =>
      verifyLockIntegrity(mk({ ...plat, resolved: "https://evil.example/b.tgz" }), "2.1.4"),
    ).toThrow(/registry/)
    expect(() => verifyLockIntegrity(mk({ ...plat, version: "2.1.5" }), "2.1.4")).toThrow(/version/)
  })

  test("sanitizedEnv drops tokens, CI and npm config and sets a throwaway HOME", () => {
    const env = sanitizedEnv(
      {
        PATH: "/bin",
        GITHUB_TOKEN: "t",
        NODE_AUTH_TOKEN: "n",
        npm_config_userconfig: "/x",
        HOME: "/real",
        LANG: "C",
      },
      "/tmp/h",
      { OPENCODE_DISABLE_AUTOUPDATE: "true" },
    )
    expect(env).toEqual({
      PATH: "/bin",
      LANG: "C",
      HOME: "/tmp/h",
      USERPROFILE: "/tmp/h",
      TMPDIR: "/tmp/h",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
    })
  })

  test("hostBinaryPath is the cli package binary", () => {
    expect(hostBinaryPath("/x")).toBe("/x/node_modules/@opencode/cli/bin/opencode.exe")
  })

  test("a non-empty install directory is refused by the script", () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltier-host-"))
    try {
      writeFileSync(join(dir, "keep"), "x")
      const r = Bun.spawnSync(["bun", "scripts/install-host.ts", dir], {
        cwd: root,
      })
      expect(r.exitCode).not.toBe(0)
      expect(r.stderr.toString()).toContain("not empty")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("CI workflows run the fake-provider e2e on the exact host", () => {
  const action = parse(read(".github/actions/e2e-host/action.yml")) as {
    runs: { using: string; steps: Step[] }
  }
  const ci = parse(read(".github/workflows/ci.yml")) as {
    jobs: Record<string, Job>
  }
  const releaseText = read(".github/workflows/release.yml")
  const release = parse(releaseText) as { jobs: Record<string, Job> }

  test("the composite action installs the pinned host, then runs the e2e suite", () => {
    expect(action.runs.using).toBe("composite")
    const runs = action.runs.steps.map((s) => s.run ?? "")
    const install = runs.findIndex((r) => r.includes("scripts/install-host.ts"))
    const e2e = runs.findIndex((r) => r.includes("bun run test:e2e"))
    expect(install).toBeGreaterThanOrEqual(0)
    expect(e2e).toBeGreaterThan(install)
    const text = read(".github/actions/e2e-host/action.yml")
    expect(text).toContain("MODELTIER_E2E_OPENCODE")
    expect(text).not.toContain("secrets.")
  })

  test("CI has a dedicated e2e job on ubuntu with bun, using the action and a timeout", () => {
    const job = ci.jobs.e2e
    expect(job?.["runs-on"]).toBe("ubuntu-latest")
    expect(job?.["timeout-minutes"]).toBeGreaterThan(0)
    expect(job?.steps.some((s) => s.uses?.startsWith("oven-sh/setup-bun@"))).toBe(true)
    expect(job?.steps.some((s) => s.uses === "./.github/actions/e2e-host")).toBe(true)
    expect(ci.jobs.quality?.steps.some((s) => s.run?.includes("check:pack"))).toBe(true)
  })

  test("the release PR gate runs the e2e action and a separate job reports the status", () => {
    const gate = release.jobs["validate-release-pr"]
    const uses = gate?.steps.map((s) => s.uses ?? "") ?? []
    expect(uses.indexOf("./.github/actions/e2e-host")).toBeGreaterThan(-1)
    expect(gate?.steps.some((s) => s.run?.includes("check:pack"))).toBe(true)
    expect(JSON.stringify(gate)).not.toContain("statuses/")
  })

  test("verification and publishing are separate jobs; publish is minimal", () => {
    const verify = release.jobs["verify-release"]
    const publish = release.jobs.publish
    const vUses = verify?.steps.map((s) => s.uses ?? "") ?? []
    expect(vUses).not.toContain("./.github/actions/e2e-host")
    expect(verify?.steps.some((s) => s.run?.includes("check:pack"))).toBe(true)
    expect(verify?.steps.some((s) => s.run?.includes("npm pack"))).toBe(true)
    expect(JSON.stringify(verify)).not.toContain("npm publish")
    expect(JSON.stringify(verify)).not.toContain("id-token")
    expect(verify?.permissions).toEqual({ contents: "read" })

    expect(publish?.needs).toContain("verify-release")
    expect(publish?.needs).toContain("e2e-release")
    expect(publish?.permissions).toEqual({ "id-token": "write" })
    // matches the sibling plugins: OIDC trusted publishing bound to this workflow, no environment
    expect(publish?.environment).toBeUndefined()
    const pUses = publish?.steps.map((s) => s.uses ?? "") ?? []
    expect(pUses.some((u) => u.startsWith("actions/checkout@"))).toBe(false)
    expect(pUses).not.toContain("./.github/actions/e2e-host")
    expect(pUses.some((u) => u.startsWith("oven-sh/setup-bun@"))).toBe(false)
    const runs = publish?.steps.map((s) => s.run ?? "") ?? []
    expect(runs.some((r) => /bun |npm (install|ci)/.test(r))).toBe(false)
    const idxDigest = runs.findIndex((r) => r.includes("sha256sum --check"))
    const idxAssert = runs.findIndex((r) => r.includes("repository.url"))
    const idxPublish = runs.findIndex((r) => r.includes("npm publish"))
    expect(idxDigest).toBeGreaterThan(-1)
    expect(idxAssert).toBeGreaterThan(idxDigest)
    expect(idxPublish).toBeGreaterThan(idxAssert)
    expect(runs[idxPublish]).toContain('npm publish "$TARBALL"')
  })

  test("the artifact is packed and uploaded before, and in a different job from, the host", () => {
    const verify = release.jobs["verify-release"]
    const e2e = release.jobs["e2e-release"]
    expect(e2e?.needs).toContain("verify-release")
    expect(e2e?.permissions).toEqual({ contents: "read" })
    const vText = JSON.stringify(verify)
    expect(vText).not.toContain("e2e-host")
    expect(vText).not.toContain("test:e2e")
    const eUses = e2e?.steps.map((s) => s.uses ?? "") ?? []
    expect(eUses).toContain("./.github/actions/e2e-host")
    expect(eUses.some((u) => u.startsWith("actions/upload-artifact@"))).toBe(false)
    expect(JSON.stringify(e2e)).not.toContain("npm pack")
    expect(JSON.stringify(e2e)).not.toContain("id-token")
    // the host job tests the packed commit, downloads and verifies the artifact BEFORE the host
    // runs, hands those exact bytes to the suite, and re-checks the digest afterwards
    const host = eUses.indexOf("./.github/actions/e2e-host")
    const dl = eUses.findIndex((u) => u.startsWith("actions/download-artifact@"))
    expect(dl).toBeGreaterThan(-1)
    expect(dl).toBeLessThan(host)
    const verifyStep = e2e?.steps[dl + 1]
    expect(verifyStep?.run).toContain("sha256sum --check")
    const hostStep = e2e?.steps[host]
    expect(hostStep?.with?.tarball).toBe(
      "${{ runner.temp }}/release/${{ needs.verify-release.outputs.tarball }}",
    )
    expect(hostStep?.with?.sha256).toBe("${{ needs.verify-release.outputs.sha256 }}")
    const lastRun = e2e?.steps.at(-1)?.run ?? ""
    expect(lastRun).toContain("sha256sum --check")
    expect(e2e?.steps[0]?.with?.ref).toBe("${{ needs.verify-release.outputs.sha }}")
    // within verify, pack precedes upload
    const vRuns = verify?.steps.map((s) => s.run ?? "") ?? []
    const vu = verify?.steps.map((s) => s.uses ?? "") ?? []
    expect(vRuns.findIndex((r) => r.includes("npm pack"))).toBeLessThan(
      vu.findIndex((u) => u.startsWith("actions/upload-artifact@")),
    )
  })

  test("the action runs the tarball variant (no rebuild) only when a tarball is given", () => {
    const run = action.runs.steps.map((s) => s.run ?? "").find((r) => r.includes("test:e2e"))
    expect(run).toContain("bun run test:e2e:tarball")
    const manifest = JSON.parse(read("package.json"))
    expect(manifest.scripts["test:e2e:tarball"]).not.toContain("build")
    expect(manifest.scripts["test:e2e"]).toContain("bun run build")
    // the CI jobs keep the reproducible rebuild default
    for (const job of [ci.jobs.e2e, release.jobs["validate-release-pr"]]) {
      const step = job?.steps.find((s) => s.uses === "./.github/actions/e2e-host")
      expect(step?.with).toBeUndefined()
    }
  })

  describe("release tag binding", () => {
    const verify = release.jobs["verify-release"]
    const step = verify?.steps.find((s) => s.run?.includes("TRIGGER_SHA"))
    const dir = mkdtempSync(join(tmpdir(), "modeltier-bind-"))
    afterAll(() => rmSync(dir, { recursive: true, force: true }))
    const run = (cmd: string, cwd: string) => {
      const r = Bun.spawnSync(["bash", "-c", cmd], { cwd })
      if (r.exitCode !== 0) throw new Error(r.stderr.toString())
      return r.stdout.toString().trim()
    }
    // Real repo: base <- release <- trigger, plus an unrelated root commit on another branch.
    const repo = join(dir, "repo")
    mkdirSync(repo)
    const git = "git -c user.name=t -c user.email=t@t -c commit.gpgsign=false"
    run(`git init -q . && ${git} commit -q --allow-empty -m base`, repo)
    run(`${git} commit -q --allow-empty -m release`, repo)
    const RELEASE = run("git rev-parse HEAD", repo)
    run(`${git} commit -q --allow-empty -m later`, repo)
    const LATER = run("git rev-parse HEAD", repo)
    run(`git checkout -q --orphan other && ${git} commit -q --allow-empty -m other`, repo)
    const UNRELATED = run("git rev-parse HEAD", repo)
    const A = "a".repeat(40)
    const bind = (o: {
      tag: string
      type?: string
      release: string
      trigger: string
      checkout: string
      name?: string
    }) => {
      run(`git checkout -q --detach ${o.checkout}`, repo)
      const bin = join(dir, `bin${Math.random().toString(36).slice(2)}`)
      mkdirSync(bin)
      writeFileSync(join(bin, "gh"), `#!/bin/sh\necho ${o.type ?? "commit"} ${o.tag}\n`, {
        mode: 0o755,
      })
      const r = Bun.spawnSync(["bash", "-c", step?.run ?? "exit 99"], {
        cwd: repo,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          TAG_NAME: o.name ?? "v1.0.0",
          RELEASE_SHA: o.release,
          TRIGGER_SHA: o.trigger,
          GITHUB_REPOSITORY: "me/x",
          GH_TOKEN: "t",
        },
      })
      return { code: r.exitCode, err: r.stderr.toString() }
    }
    const ok = {
      tag: RELEASE,
      release: RELEASE,
      trigger: RELEASE,
      checkout: RELEASE,
    }

    test("checks out the resolved release commit, before building or packing", () => {
      const resolve = verify?.steps.find((s) => s.id === "release")
      const checkout = verify?.steps.find((s) => s.uses?.startsWith("actions/checkout@"))
      // On push the sha is release-please's output; on dispatch the supplied tag is resolved to a
      // commit through the API. Either way the bind check below re-reads the tag and refuses a
      // moved one, so the checkout ref is never taken on trust from the ref alone.
      expect(resolve?.env?.RELEASE_SHA).toBe("${{ needs.release-please.outputs.sha }}")
      expect(resolve?.env?.RELEASE_TAG).toBe("${{ needs.release-please.outputs.tag_name }}")
      expect(resolve?.env?.DISPATCH_TAG).toBe("${{ inputs.tag }}")
      expect(resolve?.run).toContain('if [ "$EVENT_NAME" = "workflow_dispatch" ]')
      expect(checkout?.with?.ref).toBe("${{ steps.release.outputs.sha }}")
      expect(release.jobs["release-please"]).toBeDefined()
      expect(releaseText).toContain("sha: ${{ steps.release.outputs.sha }}")
      const idx = verify?.steps.findIndex((s) => s.run?.includes("TRIGGER_SHA")) ?? -1
      const checkoutIdx =
        verify?.steps.findIndex((s) => s.uses?.startsWith("actions/checkout@")) ?? -1
      const first = verify?.steps.findIndex((s) => s.run?.includes("bun install")) ?? -1
      expect(checkoutIdx).toBeGreaterThan(-1)
      expect(idx).toBeGreaterThan(checkoutIdx)
      expect(idx).toBeLessThan(first)
      expect(step?.env?.TRIGGER_SHA).toBe("${{ github.sha }}")
    })

    test("checks out full history so ancestry can be validated", () => {
      const checkout = verify?.steps.find((s) => s.uses?.startsWith("actions/checkout@"))
      expect(checkout?.with?.["fetch-depth"]).toBe(0)
      expect(checkout?.with?.["persist-credentials"]).toBe(false)
      expect(step?.run).toContain("git/ref/tags/")
    })

    test("accepts the trigger commit itself and a later queued push (ancestor)", () => {
      expect(bind(ok).code).toBe(0)
      expect(bind({ ...ok, trigger: LATER }).code).toBe(0)
    })

    test("refuses an unrelated trigger sha", () => {
      const r = bind({ ...ok, trigger: UNRELATED })
      expect(r.code).toBe(1)
      expect(r.err).toContain("not an ancestor")
    })

    test("refuses a moved tag, a different release sha, a different checkout or non-commit tag", () => {
      expect(bind({ ...ok, tag: LATER, trigger: LATER }).err).toContain("release refused")
      expect(bind({ ...ok, release: LATER, trigger: LATER }).code).toBe(1)
      expect(bind({ ...ok, checkout: LATER, trigger: LATER }).code).toBe(1)
      expect(bind({ ...ok, type: "blob" }).code).toBe(1)
      expect(bind({ ...ok, tag: "v1.0.0" }).err).toContain("not a commit sha")
      expect(bind({ ...ok, release: "" }).err).toContain("missing")
      expect(bind({ ...ok, name: "../main" }).err).toContain("unexpected tag name")
      expect(A).toHaveLength(40)
    })
  })

  test("third-party actions are pinned to full commit SHAs and bun to an exact version", () => {
    const files = [
      read(".github/workflows/ci.yml"),
      releaseText,
      read(".github/actions/e2e-host/action.yml"),
    ]
    for (const text of files) {
      const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)]
      for (const m of uses) {
        const ref = m[1] as string
        if (ref.startsWith("./")) continue
        expect(ref).toMatch(/@[0-9a-f]{40}$/)
        expect(m[2]).toMatch(/# v\d+/)
      }
      for (const m of text.matchAll(/oven-sh\/setup-bun@[^\n]*\n\s+with:\n\s+bun-version: (\S+)/g))
        expect(m[1]).toMatch(/^\d+\.\d+\.\d+$/)
    }
    const setups = (files[0] + releaseText).match(/oven-sh\/setup-bun@/g)?.length ?? 0
    const pinned = (files[0] + releaseText).match(/bun-version: 1\.4\.4/g)?.length ?? 0
    expect(pinned).toBe(setups)
  })

  test("jobs that run third-party code do not persist checkout credentials", () => {
    for (const job of [...Object.values(ci.jobs), ...Object.values(release.jobs)]) {
      for (const s of job.steps) {
        if (s.uses?.startsWith("actions/checkout@"))
          expect(s.with?.["persist-credentials"]).toBe(false)
      }
    }
  })

  describe("publish identity assertion", () => {
    const publish = release.jobs.publish
    const step = publish?.steps.find((s) => s.run?.includes("repository.url"))
    const dir = mkdtempSync(join(tmpdir(), "modeltier-assert-"))
    const tarball = (manifest: object): string => {
      const pkgDir = join(dir, `p${Math.random().toString(36).slice(2)}`)
      mkdirSync(join(pkgDir, "package"), { recursive: true })
      writeFileSync(join(pkgDir, "package", "package.json"), JSON.stringify(manifest))
      const out = join(pkgDir, "x.tgz")
      expect(Bun.spawnSync(["tar", "-czf", out, "-C", pkgDir, "package"]).exitCode).toBe(0)
      return out
    }
    const assertRun = (manifest: object, tag = "v1.0.0", repo = "me/opencode-modeltier") => {
      const r = Bun.spawnSync(["bash", "-c", step?.run ?? "exit 99"], {
        env: {
          PATH: process.env.PATH ?? "",
          TARBALL: tarball(manifest),
          TAG_NAME: tag,
          GITHUB_REPOSITORY: repo,
        },
      })
      return { code: r.exitCode, err: r.stderr.toString() }
    }
    const base = { name: "opencode-modeltier", version: "1.0.0" }
    afterAll(() => rmSync(dir, { recursive: true, force: true }))

    test("refuses a package without a repository, with another repo, name or version", () => {
      expect(assertRun(base).err).toContain("no repository.url")
      expect(
        assertRun({
          ...base,
          repository: { url: "git+https://github.com/other/x.git" },
        }).code,
      ).toBe(1)
      expect(
        assertRun({
          ...base,
          name: "evil",
          repository: { url: "https://github.com/me/opencode-modeltier" },
        }).code,
      ).toBe(1)
      expect(
        assertRun(
          {
            ...base,
            repository: { url: "https://github.com/me/opencode-modeltier" },
          },
          "v1.0.1",
        ).code,
      ).toBe(1)
    })

    test("accepts the repository the workflow runs in, however the URL is spelled", () => {
      for (const url of [
        "git+https://github.com/me/opencode-modeltier.git",
        "https://github.com/Me/Opencode-Modeltier",
      ])
        expect(assertRun({ ...base, repository: { url } }).code).toBe(0)
    })
  })

  test("dispatch recovery requires a GitHub Release and a version not behind the registry", () => {
    const verify = release.jobs["verify-release"]
    const steps = verify?.steps.filter((s) => s.run !== undefined) ?? []
    const gate = steps.find(
      (s) => s.if?.includes("workflow_dispatch") && s.run?.includes("releases/tags/"),
    )
    expect(gate).toBeDefined()
    expect(gate?.env?.GH_TOKEN).toBe("${{ github.token }}")
    expect(gate?.env?.TAG_NAME).toBe("${{ steps.release.outputs.tag }}")
    expect(gate?.run).toContain("npm view opencode-modeltier versions --json")
    expect(gate?.run).toContain("E404")
    expect(gate?.run).toContain("cmp(target, highest) < 0")
    // the tag and its version reach the script through env, never interpolated into the run block
    expect(gate?.run).not.toContain("${{")
  })

  test("publish skips only identical bytes and fails when the registry lookup errors", () => {
    const step = release.jobs.publish?.steps.find((s) => s.run?.includes("npm publish"))
    expect(step?.run).toContain("dist.integrity")
    expect(step?.run).toContain('openssl dgst -sha512 -binary "$TARBALL"')
    expect(step?.run).toContain("sha512-")
    expect(step?.run).toContain("E404")
    expect(step?.run).toContain("already published, identical bytes")
    const at = (needle: string) => step?.run?.indexOf(needle) ?? -1
    expect(at("dist.integrity")).toBeGreaterThan(-1)
    expect(at("dist.integrity")).toBeLessThan(at('npm publish "$TARBALL"'))
    expect(at("publish refused: ")).toBeLessThan(at('npm publish "$TARBALL"'))
  })

  test("e2e-release and publish only run from main, like release-please", () => {
    expect(release.jobs["release-please"]?.if).toBe("github.event_name == 'push'")
    for (const name of ["e2e-release", "publish"]) {
      const cond = release.jobs[name]?.if ?? ""
      expect(cond).toContain("!cancelled()")
      expect(cond).toContain("github.ref == 'refs/heads/main'")
      expect(cond).toContain("needs.verify-release.result == 'success'")
    }
    expect(release.jobs.publish?.if).toContain("needs.e2e-release.result == 'success'")
  })

  test("the gate job keeps a timeout so a hung host cannot stall release PR validation", () => {
    expect(release.jobs["validate-release-pr"]?.["timeout-minutes"]).toBeGreaterThan(0)
  })
})
