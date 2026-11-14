// Terra routing probe (diagnosis only). Mirrors the dev launcher's GLOBAL shape (JSONC agents with
// modelTier, modeltier.jsonc pools, TUI --standalone) but every provider is a loopback fake and
// every path lives in one fresh run root under the approved temp directory. Nothing reads the
// user's config, credentials or session database, and no real provider is contacted.
//
// Usage: bun validation/terra-routing-probe/probe.ts [api|cli|tui|all]
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { buildPlugin } from "../../test/e2e/harness"
import { startFakeProvider, type FakeProvider } from "../../test/e2e/fake-provider"

const APPROVED = "/private/var/folders/g4/1c3drxkd7099x31fjzffcjjw0000gn/T/opencode"
const PHASE = process.argv[2] ?? "all"
const HERE = resolve(import.meta.dir)
const OPENCODE = "/opt/homebrew/bin/opencode"

// Launcher pools (scripts/dev-opencode.sh), unchanged.
const TIERS: Record<string, string[]> = {
  "low-cost": ["ollama-cloud/deepseek-v4.1-flash:1017", "ollama-cloud/glm-5.3-flash", "openai/gpt-6-luna"],
  standard: ["openai/gpt-6.1-terra", "ollama-cloud/glm-5.3"],
  premium: ["openai/gpt-6.1-sol", "openai/gpt-6-astra"],
}
const TIER_NAMES = Object.keys(TIERS)

function log(msg: string, data?: unknown) {
  console.log(`[probe] ${msg}${data === undefined ? "" : " " + JSON.stringify(data)}`)
}

// Fresh root; the name keeps removeRunRoot's RUN_PREFIX so cleanup stays scoped.
mkdirSync(APPROVED, { recursive: true })
const root = mkdtempSync(join(APPROVED, "modeltier-e2e-terra-"))
const dirs = {
  home: join(root, "home"),
  config: join(root, "config"),
  globalDir: join(root, "config", "opencode"),
  data: join(root, "data"),
  cache: join(root, "cache"),
  state: join(root, "state"),
  tmp: join(root, "tmp"),
  project: join(root, "project"),
  pluginDir: join(root, "plugin", "modeltier"),
}
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })
writeFileSync(join(root, "opencode.db"), "")

const password = randomUUID()

let fake: FakeProvider | undefined
let serveProc: ReturnType<typeof spawn> | undefined
let serveUrl = ""

function hostEnv(extra: Record<string, string> = {}): Record<string, string> {
  // Only these variables; nothing inherited (no OPENAI_*, no XDG from the user, no proxies).
  return {
    PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    HOME: dirs.home,
    PWD: dirs.project,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_CACHE_HOME: dirs.cache,
    XDG_STATE_HOME: dirs.state,
    OPENCODE_DB: join(root, "opencode.db"),
    OPENCODE_TEST_HOME: root,
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_SERVER_PASSWORD: password,
    TMPDIR: dirs.tmp,
    FAKE_API_KEY: "fake-local-only",
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
    NODE_ENV: "test",
    ...extra,
  }
}

function assertEnvIsolated(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) {
    const proxy = /proxy/i.test(k) && !/^no_/i.test(k)
    if (/^(OPENAI|ANTHROPIC|GOOGLE|GEMINI|OPENROUTER|AWS|AZURE|GITHUB|GH)_/.test(k) || proxy)
      throw new Error(`sensitive env leaked: ${k}`)
    if (k.startsWith("OPENCODE_CONFIG") || k === "OPENCODE_CLI_CONFIG_CONTENT") throw new Error(`override env leaked: ${k}`)
    if (/^(HOME|XDG_|OPENCODE_DB|TMPDIR|OPENCODE_TEST_HOME)/.test(k) && !v.startsWith(root))
      throw new Error(`${k}=${v} escapes root`)
  }
}

function writeConfig(defaultAgent: string) {
  // Global dir (XDG_CONFIG_HOME/opencode), exactly the launcher's shape plus the fake providers.
  const agents: Record<string, unknown> = {}
  for (const tier of TIER_NAMES) {
    agents[`test-${tier}`] = { mode: "primary", description: `probe primary (${tier})`, modelTier: tier }
    agents[`helper-${tier}`] = { mode: "subagent", description: `probe helper (${tier})`, modelTier: tier }
  }
  const models = (prefix: string) =>
    Object.fromEntries(
      Object.values(TIERS)
        .flat()
        .filter((m) => m.startsWith(prefix + "/"))
        .map((m) => [m.slice(prefix.length + 1), { name: m.slice(prefix.length + 1) }]),
    )
  const base = `${fake!.url}/v1`
  const provider = (id: string) => ({
    name: `probe fake ${id}`,
    env: ["FAKE_API_KEY"],
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: base },
    models: models(id),
  })
  writeFileSync(
    join(dirs.globalDir, "opencode.jsonc"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [dirs.pluginDir],
        default_agent: defaultAgent,
        agents,
        policies: [
          { action: "provider.use", resource: "*", effect: "deny" },
          { action: "provider.use", resource: "openai", effect: "allow" },
          { action: "provider.use", resource: "ollama-cloud", effect: "allow" },
        ],
        providers: { openai: provider("openai"), "ollama-cloud": provider("ollama-cloud") },
      },
      null,
      2,
    ),
  )
  writeFileSync(join(dirs.globalDir, "modeltier.jsonc"), JSON.stringify({ tiers: TIERS }, null, 2))
  writeFileSync(join(dirs.globalDir, "cli.json"), JSON.stringify({ $schema: "https://opencode.ai/v2/cli.json" }))
}

function installPlugin() {
  const out = join(root, "plugin-build")
  const built = buildPlugin(out)
  copyFileSync(built, join(dirs.pluginDir, "server.js"))
  writeFileSync(
    join(dirs.pluginDir, "package.json"),
    JSON.stringify({ name: "modeltier-probe", type: "module", exports: { "./server": "./server.js" } }),
  )
}

function auth() {
  return { authorization: `Basic ${btoa(`opencode:${password}`)}` }
}

async function getJSON(path: string): Promise<any> {
  const r = await fetch(`${serveUrl}${path}`, { headers: auth() })
  const t = await r.text()
  if (!r.ok) throw new Error(`GET ${path} -> ${r.status}: ${t.slice(0, 200)}`)
  return JSON.parse(t)
}

async function startServe() {
  const p = await reservePort()
  serveUrl = `http://127.0.0.1:${p}`
  const fd = openSync(join(root, "serve.log"), "a")
  serveProc = spawn(OPENCODE, ["serve", "--hostname", "127.0.0.1", "--port", String(p), "--print-logs"], {
    cwd: dirs.project,
    env: hostEnv(),
    stdio: ["ignore", fd, fd],
    detached: true,
  })
  closeSync(fd)
  const deadline = Date.now() + 40_000
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${serveUrl}/api/agent`, { headers: auth() })
      if (r.ok) return
    } catch {}
    await Bun.sleep(150)
  }
  throw new Error("serve did not come up")
}

async function reservePort(): Promise<number> {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = s.port as number
  await s.stop(true)
  return port
}

function stopServe() {
  if (serveProc?.pid) {
    try {
      process.kill(-serveProc.pid, "SIGKILL")
    } catch {}
  }
  serveProc = undefined
}

function modelLog(): Record<string, unknown>[] {
  const f = join(dirs.state, "opencode", "modeltier.log")
  if (!existsSync(f)) return []
  return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
}

async function apiPhase() {
  const agents = await getJSON("/api/agent")
  const list = (agents.data ?? agents) as any[]
  log("agents", list.map((a) => ({ id: a.id, model: a.model ?? null, mode: a.mode })))
  const models = await getJSON("/api/model")
  const rows = ((models.data ?? models) as any[]).map((m) => ({
    ref: `${m.providerID}/${m.id}`,
    name: m.name,
    enabled: m.enabled,
  }))
  for (const id of ["test-premium", "test-low-cost", "test-standard"]) {
    log(`raw /api/agent/${id}`, await getJSON(`/api/agent/${id}`))
  }
  log("models", rows.slice(0, 3))
  log("GET /api/model/default", await getJSON("/api/model/default"))
  log("modeltier.log events", modelLog().map((e) => e.event))
}

function fakeRequests(): string[] {
  return fake!.requests.map((r) => r.model)
}

async function cliPhase() {
  for (const tier of TIER_NAMES) {
    const before = fakeRequests().length
    const r = spawnSync(OPENCODE, ["run", "--server", serveUrl, "--auto", "--agent", `test-${tier}`, `hello ${tier}`], {
      cwd: dirs.project,
      env: hostEnv(),
      timeout: 90_000,
      encoding: "utf8",
    })
    log(`run test-${tier}`, {
      exit: r.status,
      stderr: (r.stderr ?? "").slice(0, 300),
      newFakeModels: fakeRequests().slice(before),
    })
  }
}

async function tuiPhase() {
  for (const tier of ["premium", "low-cost"]) {
    writeConfig(`test-${tier}`)
    const before = fakeRequests().length
    const envFile = join(root, `tui-env-${tier}.json`)
    writeFileSync(envFile, JSON.stringify(hostEnv()))
    const out = join(root, `tui-${tier}.txt`)
    const r = spawnSync(
      "python3",
      ["-I", join(HERE, "tui_drive.py"), dirs.project, envFile, out, "20"],
      { encoding: "utf8", timeout: 120_000 },
    )
    log(`tui test-${tier}`, {
      driver: (r.stdout ?? "").trim().slice(0, 400),
      stderr: (r.stderr ?? "").slice(0, 300),
      newFakeModels: fakeRequests().slice(before),
      modelLogSinceStart: modelLog().map((e) => e.event),
    })
  }
}

async function main() {
  const env = hostEnv()
  assertEnvIsolated(env)
  fake = await startFakeProvider()
  installPlugin()
  writeConfig("test-standard")
  log("run root", { root, fake: fake.url })
  try {
    await startServe()
    if (PHASE === "api" || PHASE === "all" || PHASE === "cli" || PHASE === "tui") await apiPhase()
    if (PHASE === "cli" || PHASE === "all") await cliPhase()
    stopServe()
    stopServe()
    if (PHASE === "tui" || PHASE === "all") await tuiPhase()
  } finally {
    stopServe()
    await fake.stop()
  }
  log("fake requests", fakeRequests())
}

main()
  .catch((e) => {
    console.error("[probe] FAILED", e)
    process.exitCode = 1
  })
  .finally(async () => {
    // Keep evidence for inspection: the root is retained (scoped, under the approved root).
    log("root retained for inspection", { root })
  })
