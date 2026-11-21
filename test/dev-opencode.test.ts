import { afterAll, describe, expect, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "jsonc-parser"
import { parseTierFile } from "../src/config/tiers"
import { markerRef, modelString } from "../src/marker"

const SCRIPT = fileURLToPath(new URL("../scripts/dev-opencode.sh", import.meta.url))
const sandboxes: string[] = []

// Approved fixture table (docs/superpowers/specs/2026-10-27-seeded-dev-testing-design.md).
const FIXTURE_POOLS: Record<string, string[]> = {
  "low-cost": [
    "ollama-cloud/deepseek-v4.1-flash:1017",
    "ollama-cloud/glm-5.3-flash",
    "openai/gpt-6-luna",
  ],
  standard: ["openai/gpt-6.1-terra", "ollama-cloud/glm-5.3"],
  premium: ["openai/gpt-6.1-sol", "openai/gpt-6-astra"],
}
const FIXTURE_AGENTS: Record<string, { mode: string; modelTier: string }> = {
  "test-low-cost": { mode: "primary", modelTier: "low-cost" },
  "helper-low-cost": { mode: "subagent", modelTier: "low-cost" },
  "test-standard": { mode: "primary", modelTier: "standard" },
  "helper-standard": { mode: "subagent", modelTier: "standard" },
  "test-premium": { mode: "primary", modelTier: "premium" },
  "helper-premium": { mode: "subagent", modelTier: "premium" },
}
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true })
})

type Fixture = {
  top: string
  checkout: string
  script: string
  tmp: string
  out: string
  stubs: string
}

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/bin/bash\n${body}\n`)
  chmodSync(path, 0o755)
}

// A fake checkout (path contains spaces) holding a copy of the script, with stub `bun` and
// `opencode` binaries first on PATH. Nothing here can reach a provider.
function fixture(
  o: { deps?: boolean; dist?: boolean; missingTui?: boolean; buildFails?: boolean } = {},
): Fixture {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "mt-dev-")))
  sandboxes.push(top)
  const checkout = join(top, "my check out")
  const stubs = join(top, "stubs")
  const tmp = join(top, "tmp dir")
  const out = join(top, "out")
  for (const d of [join(checkout, "scripts"), stubs, tmp, out]) mkdirSync(d, { recursive: true })
  const script = join(checkout, "scripts", "dev-opencode.sh")
  copyFileSync(SCRIPT, script)
  if (o.deps !== false)
    mkdirSync(join(checkout, "node_modules", "@opencode", "plugin"), { recursive: true })
  if (o.dist) {
    mkdirSync(join(checkout, "dist"), { recursive: true })
    writeFileSync(join(checkout, "dist", "server.js"), "export {}\n")
    if (!o.missingTui) writeFileSync(join(checkout, "dist", "tui.js"), "export {}\n")
  }
  // bun stub: records calls; fakes install/build/import smoke; runs real bun for config generation.
  executable(
    join(stubs, "bun"),
    `echo "$PWD :: $*" >> "${out}/bun.calls"
case "$1" in
  --version) echo 9.9.9; exit 0;;
  install) exit 0;;
  scripts/build.ts)
    ${o.buildFails ? "echo build exploded >&2; exit 3" : 'mkdir -p dist && echo "export {}" > dist/server.js && echo "export {}" > dist/tui.js; exit 0'};;
  -e)
    case "$2" in
      *"dist/server.js"*) echo "  imports ok"; exit 0;;
      *) exec "${process.execPath}" "$@";;
    esac;;
esac
exit 0`,
  )
  executable(
    join(stubs, "opencode"),
    `if [ "$1" = "--version" ]; then echo "opencode vTEST"; exit 0; fi
printf '%s\\n' "$@" > "${out}/argv"
pwd -P > "${out}/cwd"
env > "${out}/env"
echo "opencode stub launched"`,
  )
  return { top, checkout, script, tmp, out, stubs }
}

function run(f: Fixture, args: string[] = [], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(["bash", f.script, ...args], {
    cwd: f.top,
    env: {
      PATH: `${f.stubs}:/usr/bin:/bin`,
      HOME: join(f.top, "home"),
      TMPDIR: f.tmp,
      ...env,
    },
  })
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
}

const launched = (f: Fixture) => existsSync(join(f.out, "argv"))
const launchEnv = (f: Fixture): Record<string, string> =>
  Object.fromEntries(
    readFileSync(join(f.out, "env"), "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  )
const argv = (f: Fixture) => readFileSync(join(f.out, "argv"), "utf8").split("\n").filter(Boolean)
const calls = (f: Fixture) =>
  existsSync(join(f.out, "bun.calls")) ? readFileSync(join(f.out, "bun.calls"), "utf8") : ""
const json = (path: string) => parse(readFileSync(path, "utf8"))

describe("scripts/dev-opencode.sh", () => {
  test("syntax is valid bash", () => {
    const p = Bun.spawnSync(["bash", "-n", SCRIPT])
    expect(p.exitCode).toBe(0)
  })

  test("--help prints usage and does nothing else", () => {
    const f = fixture()
    const r = run(f, ["--help"])
    expect(r.code).toBe(0)
    expect(r.out).toContain("MODELTIER_DEV_MODELS")
    expect(r.out).toContain("MODELTIER_SKIP_BUILD")
    expect(calls(f)).toBe("")
    expect(launched(f)).toBe(false)
  })

  test("--doctor builds, import-smokes, and never launches opencode", () => {
    const f = fixture()
    const r = run(f, ["--doctor"])
    expect(r.code).toBe(0)
    expect(r.out).toContain("imports ok")
    expect(r.out).toContain("doctor done")
    expect(calls(f)).toContain("scripts/build.ts")
    expect(launched(f)).toBe(false)
  })

  test("installs dependencies frozen with scripts disabled only when missing", () => {
    const missing = fixture({ deps: false })
    expect(run(missing, ["--doctor"]).code).toBe(0)
    expect(calls(missing)).toContain("install --frozen-lockfile --ignore-scripts")
    const present = fixture()
    run(present, ["--doctor"])
    expect(calls(present)).not.toContain("install")
  })

  test("MODELTIER_SKIP_BUILD=1 reuses dist and skips the build", () => {
    const f = fixture({ dist: true })
    const r = run(f, ["--doctor"], { MODELTIER_SKIP_BUILD: "1" })
    expect(r.code).toBe(0)
    expect(calls(f)).not.toContain("scripts/build.ts")
  })

  test("MODELTIER_SKIP_BUILD=1 fails clearly when only dist/tui.js is missing", () => {
    const f = fixture({ dist: true, missingTui: true })
    const r = run(f, [], { MODELTIER_SKIP_BUILD: "1" })
    expect(r.code).toBe(1)
    expect(r.err).toContain("dist/tui.js is missing")
    expect(launched(f)).toBe(false)
  })

  test("MODELTIER_SKIP_BUILD=1 with a missing build fails clearly", () => {
    const f = fixture()
    const r = run(f, [], { MODELTIER_SKIP_BUILD: "1" })
    expect(r.code).toBe(1)
    expect(r.err).toContain("dist/server.js is missing")
    expect(launched(f)).toBe(false)
  })

  test("a failing build stops before launch", () => {
    const f = fixture({ buildFails: true })
    const r = run(f)
    expect(r.code).not.toBe(0)
    expect(launched(f)).toBe(false)
  })

  test("fails when opencode is not on PATH", () => {
    const f = fixture()
    rmSync(join(f.stubs, "opencode"))
    const r = run(f)
    expect(r.code).toBe(1)
    expect(r.err).toContain("opencode not on PATH")
  })

  test("standalone launch uses an isolated config with exactly this checkout as plugin", () => {
    const f = fixture()
    const r = run(f)
    expect(r.code).toBe(0)
    const env = launchEnv(f)
    expect(argv(f)).toEqual(["--standalone"])
    const configRoot = env.XDG_CONFIG_HOME as string
    expect(configRoot.startsWith(join(f.tmp, "opencode"))).toBe(true)
    const server = json(join(configRoot, "opencode", "opencode.jsonc"))
    expect(server.plugins).toEqual([f.checkout])
    expect(json(join(configRoot, "opencode", "cli.json")).plugins).toBeUndefined()
    expect(env.XDG_CACHE_HOME?.startsWith(join(f.tmp, "opencode"))).toBe(true)
    // default project is a scratch dir inside the retained temp root
    const cwd = readFileSync(join(f.out, "cwd"), "utf8").trim()
    expect(cwd.startsWith(join(f.tmp, "opencode"))).toBe(true)
    expect(cwd.startsWith(f.checkout)).toBe(false)
  })

  test("seeds the approved three tier pools in the temporary config", () => {
    const f = fixture()
    expect(run(f).code).toBe(0)
    const dir = join(launchEnv(f).XDG_CONFIG_HOME as string, "opencode")
    expect(json(join(dir, "modeltier.jsonc")).tiers).toEqual(FIXTURE_POOLS)
  })

  test("seeds exactly six agents with approved modes and tiers, default test-standard", () => {
    const f = fixture()
    expect(run(f).code).toBe(0)
    const dir = join(launchEnv(f).XDG_CONFIG_HOME as string, "opencode")
    const server = json(join(dir, "opencode.jsonc"))
    expect(Object.keys(server.agents).sort()).toEqual(Object.keys(FIXTURE_AGENTS).sort())
    for (const [name, want] of Object.entries(FIXTURE_AGENTS)) {
      expect(server.agents[name]).toMatchObject(want)
    }
    expect(server.default_agent).toBe("test-standard")
  })

  test("fixture tiers parse cleanly and derive distinct marker refs (no live registry resolution)", () => {
    const f = fixture()
    expect(run(f).code).toBe(0)
    const file = join(launchEnv(f).XDG_CONFIG_HOME as string, "opencode", "modeltier.jsonc")
    const { tiers, diagnostics, order } = parseTierFile(readFileSync(file, "utf8"), file)
    expect(diagnostics).toEqual([])
    expect(order).toEqual(["premium", "standard", "low-cost"])
    const markers = Object.keys(tiers).map((tier) => modelString(markerRef(tier)))
    expect(new Set(markers).size).toBe(3)
    expect(markers).toContain("modeltier/premium")
  })

  test("MODELTIER_DEV_MODELS overrides only the standard pool", () => {
    const f = fixture()
    const r = run(f, [], { MODELTIER_DEV_MODELS: "a/b, c/d-1 ,e/f" })
    expect(r.code).toBe(0)
    const dir = join(launchEnv(f).XDG_CONFIG_HOME as string, "opencode")
    const tiers = json(join(dir, "modeltier.jsonc")).tiers
    expect(tiers.standard).toEqual(["a/b", "c/d-1", "e/f"])
    expect(tiers["low-cost"]).toEqual(FIXTURE_POOLS["low-cost"])
    expect(tiers.premium).toEqual(FIXTURE_POOLS.premium)
    expect(Object.keys(json(join(dir, "opencode.jsonc")).agents).sort()).toEqual(
      Object.keys(FIXTURE_AGENTS).sort(),
    )
    expect(r.out).toContain("(MODELTIER_DEV_MODELS override)")
  })

  test("prints tier pools, agent mappings, the default agent and the external-model warning", () => {
    const f = fixture()
    const r = run(f)
    const lines = r.out.split("\n")
    for (const [tier, pool] of Object.entries(FIXTURE_POOLS)) {
      const line = lines.find((l) => l.includes(`test-${tier}`) && l.includes(`helper-${tier}`))
      expect(line).toBeDefined()
      for (const m of pool) expect(line).toContain(m)
    }
    expect(r.out).toContain("default agent: test-standard")
    expect(r.out.toLowerCase()).toContain("may not expose")
    expect(r.out).not.toContain("(MODELTIER_DEV_MODELS override)")
  })

  test.each(["nomodel", "a/b,,c/d", "a/", "/b", "a/b c"])(
    "rejects bad MODELTIER_DEV_MODELS %p",
    (bad) => {
      const f = fixture()
      const r = run(f, [], { MODELTIER_DEV_MODELS: bad })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain("MODELTIER_DEV_MODELS")
      expect(launched(f)).toBe(false)
    },
  )

  test("models with JSON-special characters cannot break the generated files", () => {
    const f = fixture()
    const r = run(f, [], { MODELTIER_DEV_MODELS: 'p/m"x' })
    // either safely encoded or rejected, never malformed
    if (r.code === 0) {
      const dir = join(launchEnv(f).XDG_CONFIG_HOME as string, "opencode")
      expect(json(join(dir, "modeltier.jsonc")).tiers.standard).toEqual(['p/m"x'])
    } else {
      expect(launched(f)).toBe(false)
    }
  })

  test("leaves XDG_DATA_HOME alone, isolates state, and warns about real data and paid calls", () => {
    const f = fixture()
    const r = run(f, [], { XDG_DATA_HOME: "/real/data", XDG_STATE_HOME: "/real/state" })
    const env = launchEnv(f)
    expect(env.XDG_DATA_HOME).toBe("/real/data")
    expect(env.XDG_STATE_HOME).not.toBe("/real/state")
    expect(env.XDG_STATE_HOME?.startsWith(join(f.tmp, "opencode"))).toBe(true)
    expect(r.out).toContain("XDG_DATA_HOME")
    expect(r.out.toLowerCase()).toContain("credentials")
    expect(r.out.toLowerCase()).toContain("paid")
    expect(r.out).toContain(join(env.XDG_STATE_HOME as string, "opencode", "modeltier.log"))
    expect(r.out).toContain(join(env.XDG_CONFIG_HOME as string, "opencode", "modeltier.jsonc"))
    expect(r.out.toLowerCase()).toContain("retained")
  })

  test("does not touch the real data env when it is unset", () => {
    const f = fixture()
    run(f)
    expect("XDG_DATA_HOME" in launchEnv(f)).toBe(false)
  })

  test("clears inherited config overrides", () => {
    const f = fixture()
    run(f, [], {
      OPENCODE_CONFIG: "/x/evil.json",
      OPENCODE_CONFIG_CONTENT: '{"plugins":["evil"]}',
      OPENCODE_CONFIG_DIR: "/x/dir",
      OPENCODE_CLI_CONFIG_CONTENT: '{"plugins":["evil"]}',
    })
    const env = launchEnv(f)
    for (const k of [
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_CLI_CONFIG_CONTENT",
    ]) {
      expect(k in env).toBe(false)
    }
  })

  test("an existing target directory (with spaces) becomes the project", () => {
    const f = fixture()
    const target = join(f.top, "my project")
    mkdirSync(target)
    const r = run(f, [target])
    expect(r.code).toBe(0)
    expect(readFileSync(join(f.out, "cwd"), "utf8").trim()).toBe(target)
    expect(argv(f)).toEqual(["--standalone"])
  })

  test("a missing target directory is rejected before building", () => {
    const f = fixture()
    const r = run(f, [join(f.top, "nope")])
    expect(r.code).toBe(1)
    expect(r.err).toContain("not a directory")
    expect(launched(f)).toBe(false)
  })

  test("forwards supported flags and OPENCODE_PRINT_LOGS", () => {
    const f = fixture()
    run(f, ["--log-level", "debug", "-c", "--session", "ses 1"], { OPENCODE_PRINT_LOGS: "1" })
    expect(argv(f)).toEqual([
      "--standalone",
      "--log-level",
      "debug",
      "--continue",
      "--session",
      "ses 1",
      "--print-logs",
    ])
  })

  test.each([
    [["--standalone"]],
    [["--server", "http://x"]],
    [["--bogus"]],
    [["--log-level"]],
    [["--doctor", "--print-logs"]],
    [["a", "b"]],
    [["--"]],
  ])("rejects ambiguous or bad arguments %p", (args) => {
    const f = fixture()
    // directories "a" and "b" must exist so only argument count is at fault
    mkdirSync(join(f.top, "a"))
    mkdirSync(join(f.top, "b"))
    const r = run(f, args)
    expect(r.code).toBe(2)
    expect(launched(f)).toBe(false)
    expect(calls(f)).toBe("")
  })
})
