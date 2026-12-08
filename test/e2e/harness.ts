// Isolated real-host harness. Isolation rules are ported from validation/harness: every mutable
// path lives under one fresh root inside the approved temp directory, inherited credentials and
// OPENCODE_* state are stripped, and only the loopback fake provider is allowed.
import { spawn } from "node:child_process"
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { tarballFromEnv } from "./tarball"

/**
 * Approved temp root: every run directory is created beneath it. `MODELTIER_E2E_TMP` overrides it
 * (an absolute path); otherwise `<os.tmpdir()>/opencode`.
 */
export function approvedRoot(env: Record<string, string | undefined> = process.env): string {
  const override = env.MODELTIER_E2E_TMP
  if (override) {
    if (!isAbsolute(override)) throw new Error(`MODELTIER_E2E_TMP must be absolute: ${override}`)
    return override
  }
  return join(tmpdir(), "opencode")
}

/** Host version these tests are pinned to (CI installs exactly this; Task 13). */
export const PINNED_HOST_VERSION = "2.1.4"

const FALLBACK_PATH = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
]

/** PATH for the host: the caller's PATH first, then common system locations. */
export function hostPath(path = process.env.PATH ?? ""): string {
  const parts = path.split(delimiter).filter(Boolean)
  for (const p of FALLBACK_PATH) if (!parts.includes(p)) parts.push(p)
  return parts.join(delimiter)
}

export type HostInfo = { bin: string; version: string; pinned: boolean }
let hostInfo: HostInfo | undefined

/**
 * Resolves the host binary (`MODELTIER_E2E_OPENCODE` or PATH lookup) and verifies its version.
 * The expected version is `MODELTIER_E2E_HOST_VERSION` (default: the pinned one). A mismatch is
 * an error; an explicit override that differs from the pin is allowed and reported loudly.
 */
export function resolveHost(env: Record<string, string | undefined> = process.env): HostInfo {
  if (hostInfo) return hostInfo
  const bin = env.MODELTIER_E2E_OPENCODE || Bun.which("opencode", { PATH: hostPath(env.PATH) })
  if (!bin) throw new Error("opencode not found: install it or set MODELTIER_E2E_OPENCODE")
  const out = Bun.spawnSync([bin, "--version"], {
    env: { PATH: hostPath(env.PATH), HOME: tmpdir(), OPENCODE_DISABLE_AUTOUPDATE: "true" },
    timeout: 20_000,
  })
  const version = /(\d+\.\d+\.\d+)/.exec(out.stdout.toString() + out.stderr.toString())?.[1]
  if (!version) throw new Error(`cannot determine host version from \`${bin} --version\``)
  const expected = env.MODELTIER_E2E_HOST_VERSION || PINNED_HOST_VERSION
  if (version !== expected) {
    throw new Error(
      `host ${bin} is ${version} but ${expected} is expected; set MODELTIER_E2E_HOST_VERSION=${version} to run against it explicitly`,
    )
  }
  const pinned = version === PINNED_HOST_VERSION
  hostInfo = { bin, version, pinned }
  console.warn(
    pinned
      ? `[e2e] host opencode ${version} (pinned) at ${bin}`
      : `[e2e] WARNING host opencode ${version} observed, NOT the pinned ${PINNED_HOST_VERSION}; results are not pinned-host evidence (${bin})`,
  )
  return hostInfo
}
const REPO_ROOT = resolve(import.meta.dir, "../..")
export const BUILT_PLUGIN = resolve(REPO_ROOT, "dist/server.js")

/**
 * Builds the current source into `outdir` (default dist) and returns the bundle path. Direct
 * `bun test` runs must not trust a pre-existing dist, so the harness always rebuilds.
 */
export function buildPlugin(outdir = resolve(REPO_ROOT, "dist")): string {
  const r = Bun.spawnSync(["bun", "scripts/build.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, MODELTIER_BUILD_OUTDIR: outdir },
    timeout: 120_000,
  })
  if (r.exitCode !== 0) {
    throw new Error(`plugin build failed: ${r.stdout.toString()}${r.stderr.toString()}`)
  }
  return join(outdir, "server.js")
}
let built = false
let pluginSource: string | undefined
/**
 * The bundle the host loads. With MODELTIER_E2E_TARBALL(+_SHA256) it is extracted from that
 * digest-verified tarball and nothing is rebuilt; otherwise (default) the current source is rebuilt.
 */
function pluginBundle(): string {
  if (pluginSource) return pluginSource
  pluginSource = tarballFromEnv()
  if (!pluginSource) {
    if (!built) buildPlugin()
    built = true
    pluginSource = BUILT_PLUGIN
  }
  return pluginSource
}

const SENSITIVE_PREFIXES = [
  "OPENCODE_",
  "ANTHROPIC_",
  "OPENAI_",
  "GEMINI_",
  "GOOGLE_",
  "AZURE_",
  "AWS_",
  "DEEPSEEK_",
  "GLM_",
  "ZHIPU_",
  "MOONSHOT_",
  "OPENROUTER_",
  "MISTRAL_",
  "GROQ_",
  "TOGETHER_",
  "FIREWORKS_",
  "COHERE_",
  "HF_",
  "HUGGINGFACE_",
  "XAI_",
]
const SENSITIVE_NAMES = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "SSH_AUTH_SOCK",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "FTP_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "ftp_proxy",
])
const KEEP = new Set(["PATH", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "USER", "LOGNAME", "TERM"])
const PATH_KEYS = [
  "HOME",
  "PWD",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "OPENCODE_DB",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_TEST_HOME",
  "TMPDIR",
]
const ALLOWED_OPENCODE = new Set([
  "OPENCODE_DB",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_TEST_HOME",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DISABLE_FILEWATCHER",
  "OPENCODE_DISABLE_MODELS_FETCH",
  "OPENCODE_DISABLE_AUTOUPDATE",
  "OPENCODE_LOG_LEVEL",
  "OPENCODE_SERVER_PASSWORD",
])

const within = (path: string, root: string) => path === root || path.startsWith(root + sep)

/** Throws unless the environment is confined to `root` and permits only the loopback fake provider. */
export function assertIsolated(env: Record<string, string>, root: string): void {
  const approved = realpathSync(approvedRoot())
  const run = realpathSync(root)
  if (!within(run, approved) || run === approved)
    throw new Error(`run root ${run} outside ${approved}`)
  for (const key of PATH_KEYS) {
    const value = env[key]
    if (!value) throw new Error(`${key} must be set inside the run root`)
    if (!within(resolve(value), run)) throw new Error(`${key}=${value} escapes ${run}`)
  }
  for (const key of ["OPENCODE_DISABLE_MODELS_FETCH", "OPENCODE_DISABLE_AUTOUPDATE"]) {
    if (env[key] !== "true") throw new Error(`${key} must be "true"`)
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("OPENCODE_") && !ALLOWED_OPENCODE.has(key))
      throw new Error(`unknown env ${key}`)
    if (SENSITIVE_NAMES.has(key) && value) throw new Error(`sensitive env ${key}`)
  }
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as {
    policies?: { action?: string; resource?: string; effect?: string }[]
    providers?: Record<string, { settings?: { baseURL?: string } }>
    model?: string
  }
  const use = (config.policies ?? []).filter((p) => p.action === "provider.use")
  if (!use.some((p) => p.resource === "*" && p.effect === "deny"))
    throw new Error("provider.use must deny *")
  const allowed = use
    .filter((p) => p.effect === "allow")
    .map((p) => p.resource)
    .sort()
  if (allowed.join() !== "fake,modeltier")
    throw new Error(`only fake and modeltier may be allowed: ${allowed}`)
  if (Object.keys(config.providers ?? {}).join() !== "fake")
    throw new Error("only the fake provider may be declared")
  const base = new URL(config.providers?.fake?.settings?.baseURL ?? "http://invalid")
  if (
    base.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) ||
    !base.port
  ) {
    throw new Error(`fake baseURL must be explicit-port http loopback: ${base}`)
  }
}

function sanitizedEnv(root: string, project: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SENSITIVE_NAMES.has(key)) continue
    if (SENSITIVE_PREFIXES.some((p) => key.startsWith(p))) continue
    if (KEEP.has(key) || key.startsWith("LC_")) env[key] = value
  }
  return {
    ...env,
    PATH: hostPath(),
    HOME: join(root, "home"),
    PWD: project,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_DB: join(root, "opencode.db"),
    OPENCODE_CONFIG_DIR: join(root, "config"),
    OPENCODE_TEST_HOME: root,
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_SERVER_PASSWORD: crypto.randomUUID(),
    TMPDIR: join(root, "tmp"),
    FAKE_API_KEY: "fake-local-only",
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
    // The plugin reads its random-source override only under NODE_ENV=test.
    NODE_ENV: "test",
  }
}

export type RunResult = { code: number; stdout: string; stderr: string }

export type Workspace = {
  root: string
  project: string
  env: Record<string, string>
  url: string
  logFile: string
  /** True if any stop() needed SIGKILL, i.e. the host did not exit on SIGTERM. */
  forcedKill: boolean
  /** Number of host processes spawned by start(). */
  startCount: number
  /** Pid of every host process spawned by start(), in order (the plugin runs in-process). */
  hostPids: number[]
  /**
   * Processes still naming the run root after the tracked children were killed, found and killed by
   * cleanup(). Only meaningful after cleanup(); non-empty means a child escaped normal teardown.
   */
  strays: { pid: number; command: string }[]
  start(): Promise<void>
  stop(): Promise<void>
  restart(): Promise<void>
  /** Runs `opencode run` against the private server. */
  run(o: {
    prompt: string
    agent?: string
    model?: string
    session?: string
    timeout?: number
  }): Promise<RunResult>
  api(method: string, path: string, body?: unknown): Promise<any>
  writeProject(rel: string, text: string): void
  writeGlobal(rel: string, text: string): void
  logLines(): Record<string, unknown>[]
  cleanup(): Promise<void>
}

export type WorkspaceOptions = {
  label: string
  models: string[]
  fakeUrl: string
  seed?: number
  /** Extra process env for the host (e.g. MODELTIER_SEED). */
  env?: Record<string, string>
  /** Test seams for failure-path tests; production callers leave these unset. */
  hooks?: {
    host?: HostInfo
    build?: () => void
    copyPlugin?: (from: string, to: string) => void
  }
}

const RUN_PREFIX = "modeltier-e2e-"

/**
 * Removes a run root, but only if it is a strict descendant of the approved temp root whose name is
 * a harness-created run directory. Anything else is refused instead of being deleted.
 */
export function removeRunRoot(root: string, approved = approvedRoot()): void {
  if (!isAbsolute(root)) throw new Error(`refusing to remove non-absolute path ${root}`)
  if (!existsSync(dirname(root))) return
  // Compare real paths so symlinked temp roots (macOS /var) cannot defeat or fool the scope check.
  const base = realpathSync(approved)
  const target = join(realpathSync(dirname(root)), basename(root))
  if (dirname(target) !== base || !basename(target).startsWith(RUN_PREFIX))
    throw new Error(`refusing to remove ${target}: not a run directory directly under ${base}`)
  rmSync(target, { recursive: true, force: true })
}

/** Runs every step even if earlier ones throw; returns all errors in order. */
export async function settleAll(steps: (() => unknown | Promise<unknown>)[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (e) {
      errors.push(e)
    }
  }
  return errors
}

/** Throws the single error as is, several as an AggregateError, nothing for none. */
export function throwAggregated(errors: unknown[], message: string): void {
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, message)
}

type Child = ReturnType<typeof spawn>

function kill(child: Child, signal: NodeJS.Signals) {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {}
  }
}

async function exited(child: Child, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return await Promise.race([
    new Promise<boolean>((r) => child.once("exit", () => r(true))),
    new Promise<boolean>((r) => setTimeout(() => r(false), ms)),
  ])
}

async function reservePort(): Promise<number> {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = s.port as number
  await s.stop(true)
  return port
}

export async function createWorkspace(o: WorkspaceOptions): Promise<Workspace> {
  const host = o.hooks?.host ?? resolveHost()
  const approved = approvedRoot()
  mkdirSync(approved, { recursive: true })
  const created = mkdtempSync(join(approved, `${RUN_PREFIX}${o.label}-`))
  // Everything from here on must not leak the scratch root if construction fails.
  try {
    return await buildWorkspace(o, host, approved, realpathSync(created))
  } catch (e) {
    const errors: unknown[] = [e]
    try {
      removeRunRoot(created, approved)
    } catch (c) {
      errors.push(c)
    }
    throwAggregated(errors, `createWorkspace failed (${errors.length} errors)`)
    throw e
  }
}

async function buildWorkspace(
  o: WorkspaceOptions,
  host: HostInfo,
  approved: string,
  root: string,
): Promise<Workspace> {
  const project = join(root, "project")
  for (const d of ["home", "config/opencode", "data", "cache", "state", "tmp", "logs", project]) {
    mkdirSync(join(root, d), { recursive: true })
  }
  writeFileSync(join(root, "opencode.db"), "")

  // The built plugin, packaged as a directory plugin exposing ./server.
  const pluginDir = join(project, ".opencode", "plugins", "modeltier")
  mkdirSync(pluginDir, { recursive: true })
  if (o.hooks?.build) o.hooks.build()
  ;(o.hooks?.copyPlugin ?? copyFileSync)(
    o.hooks?.build ? BUILT_PLUGIN : pluginBundle(),
    join(pluginDir, "server.js"),
  )
  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify({
      name: "modeltier-e2e",
      type: "module",
      exports: { "./server": "./server.js" },
    }),
  )

  const config = {
    model: `fake/${o.models[0]}`,
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "fake", effect: "allow" },
      { action: "provider.use", resource: "modeltier", effect: "allow" },
    ],
    providers: {
      fake: {
        name: "ModelTier local fake",
        env: ["FAKE_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `${o.fakeUrl}/v1` },
        models: Object.fromEntries(
          o.models.map((m) => [
            m,
            { name: m, variants: [{ id: "high", body: { reasoning_effort: "high" } }] },
          ]),
        ),
      },
    },
    plugins: [pluginDir],
  }
  const env = sanitizedEnv(root, project)
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
  if (o.seed !== undefined) env.MODELTIER_SEED = String(o.seed)
  Object.assign(env, o.env)
  assertIsolated(env, root)

  const children = new Set<Child>()
  let server: Child | undefined
  const ws: Workspace = {
    root,
    project,
    env,
    url: "",
    logFile: join(root, "state", "opencode", "modeltier.log"),
    forcedKill: false,
    startCount: 0,
    hostPids: [],
    strays: [],
    async start() {
      if (server) return
      assertIsolated(env, root)
      const port = await reservePort()
      const out = join(root, "logs", "server.log")
      const fd = openSync(out, "a")
      const child = spawn(host.bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
        cwd: project,
        env,
        stdio: ["ignore", fd, fd],
        detached: true,
      })
      closeSync(fd)
      ws.startCount++
      if (child.pid !== undefined) ws.hostPids.push(child.pid)
      server = child
      children.add(child)
      ws.url = `http://127.0.0.1:${port}`
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        if (child.exitCode !== null)
          throw new Error(`opencode serve exited early (${child.exitCode}); see ${out}`)
        try {
          const r = await fetch(`${ws.url}/openapi.json`, { headers: auth() })
          if (r.ok) break
        } catch {}
        await Bun.sleep(100)
      }
      // /openapi.json is served before location/plugin activation; listing agents forces it.
      for (;;) {
        try {
          const r = await fetch(`${ws.url}/api/agent`, { headers: auth() })
          if (r.ok) return
        } catch {}
        if (Date.now() > deadline) throw new Error("host did not activate within 30s")
        await Bun.sleep(100)
      }
    },
    async stop() {
      const child = server
      server = undefined
      ws.url = ""
      if (!child) return
      kill(child, "SIGTERM")
      if (!(await exited(child, 5_000))) {
        ws.forcedKill = true
        kill(child, "SIGKILL")
        await exited(child, 5_000)
      }
      children.delete(child)
    },
    async restart() {
      await ws.stop()
      await ws.start()
    },
    async run(r) {
      assertIsolated(env, root)
      const args = ["run", "--server", ws.url, "--auto"]
      if (r.agent) args.push("--agent", r.agent)
      if (r.model) args.push("--model", r.model)
      if (r.session) args.push("--session", r.session)
      args.push(r.prompt)
      const child = spawn(host.bin, args, {
        cwd: project,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      })
      children.add(child)
      let stdout = ""
      let stderr = ""
      child.stdout?.on("data", (d) => (stdout += d))
      child.stderr?.on("data", (d) => (stderr += d))
      const timer = setTimeout(() => kill(child, "SIGKILL"), r.timeout ?? 60_000)
      const code = await new Promise<number>((res) =>
        child.once("exit", (c, s) => res(c ?? (s ? 128 : 1))),
      )
      clearTimeout(timer)
      children.delete(child)
      return { code, stdout, stderr }
    },
    async api(method, path, body) {
      const r = await fetch(`${ws.url}${path}`, {
        method,
        headers: {
          ...auth(),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await r.text()
      if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 300)}`)
      return text ? JSON.parse(text) : {}
    },
    writeProject(rel, text) {
      const file = join(project, rel)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text)
    },
    writeGlobal(rel, text) {
      const file = join(root, "config", rel)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text)
    },
    logLines() {
      try {
        return readFileSync(ws.logFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      } catch {
        return []
      }
    },
    async cleanup() {
      // Every step runs even if an earlier one fails; failures are aggregated and rethrown.
      const errors = await settleAll([
        () => ws.stop(),
        async () => {
          for (const c of children) {
            kill(c, "SIGKILL")
            await exited(c, 2_000)
          }
          children.clear()
        },
        () => {
          // Any stray process still naming the root (including detached grandchildren) is killed
          // and recorded in ws.strays. Matching is by the unique per-run root path only.
          const ps = Bun.spawnSync(["ps", "eww", "-ww", "-axo", "pid=,command="])
          for (const line of ps.stdout.toString().split("\n")) {
            const m = line.match(/^\s*(\d+)\s+(.*)$/)
            if (m && Number(m[1]) !== process.pid && m[2]?.includes(root)) {
              ws.strays.push({ pid: Number(m[1]), command: m[2].slice(0, 120) })
              try {
                process.kill(Number(m[1]), "SIGKILL")
              } catch {}
            }
          }
        },
        () => removeRunRoot(root, approved),
      ])
      throwAggregated(errors, `workspace cleanup failed (${errors.length} errors)`)
    },
  }
  function auth() {
    return { authorization: `Basic ${btoa(`opencode:${env.OPENCODE_SERVER_PASSWORD}`)}` }
  }
  return ws
}

/** Convenience wrapper matching the planned interface. */
export async function runOpencode(
  ws: Workspace,
  o: { prompt: string; agent?: string; args?: string[] },
): Promise<RunResult> {
  return ws.run({ prompt: o.prompt, agent: o.agent })
}
