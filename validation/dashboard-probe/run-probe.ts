// THROWAWAY dashboard feasibility probe. Usage (from repo root):
//   bun validation/dashboard-probe/run-probe.ts [case ...]     (default: all cases)
// Everything mutable lives under a fresh run root in the approved temp dir; only the loopback fake
// provider is reachable. Raw redacted evidence is written to validation/dashboard-probe/evidence/.
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { createWorkspace, type Workspace } from "../../test/e2e/harness"
import { type Fake, startFake } from "./fake"

const HERE = import.meta.dir
const REPO = resolve(HERE, "../..")
const EVIDENCE = join(HERE, "evidence")
process.env.MODELTIER_E2E_TMP ??= "/private/var/folders/g4/1c3drxkd7099x31fjzffcjjw0000gn/T/opencode"
const BIN = process.env.PROBE_OPENCODE ?? "/opt/homebrew/bin/opencode"
const MODELS = ["m-a", "m-b", "m-c", "m-d", "m-e"]
const TIERS = { tiers: { standard: ["fake/m-b", "fake/m-c", "fake/m-d"], cheap: ["fake/m-e"] } }
const agent = (n: string, f: string) => [`.opencode/agents/${n}.md`, `---\ndescription: ${n}\n${f}\n---\nYou are ${n}.\n`] as const
const AGENTS = [agent("tiered", "mode: primary\nmodelTier: standard"), agent("worker", "mode: subagent\nmodelTier: standard")]

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const host = (() => {
  const v = /(\d+\.\d+\.\d+)/.exec(spawnSync(BIN, ["--version"], { env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", HOME: "/tmp" } }).stdout.toString())?.[1] ?? "?"
  return { bin: BIN, version: v, pinned: false }
})()

let bundle: string
function build() {
  const out = join(process.env.MODELTIER_E2E_TMP as string, "probe-build")
  mkdirSync(out, { recursive: true })
  const r = spawnSync("bun", ["scripts/build.ts"], { cwd: REPO, env: { ...process.env, MODELTIER_BUILD_OUTDIR: out } })
  if (r.status !== 0) throw new Error(`build failed ${r.stderr}`)
  bundle = join(out, "server.js")
}

type Ctx = { fake: Fake; ws: Workspace; out: string; scrub: (s: string) => string }

async function open(name: string, o: { seed?: number; env?: Record<string, string> } = {}): Promise<Ctx> {
  const fake = await startFake()
  const ws = await createWorkspace({
    label: `probe-${name}`.slice(0, 20),
    models: MODELS,
    fakeUrl: fake.url,
    seed: o.seed ?? 1,
    env: o.env,
    hooks: { host, build: () => {}, copyPlugin: (_f, to) => copyFileSync(bundle, to) },
  })
  ws.writeGlobal("opencode/modeltier.jsonc", JSON.stringify(TIERS))
  for (const [f, t] of AGENTS) ws.writeProject(f, t)
  const plugins: string[] = []
  for (const label of ["probe-a", "probe-b"]) {
    const dir = join(ws.project, ".opencode", "plugins", label)
    mkdirSync(dir, { recursive: true })
    copyFileSync(join(HERE, "probe-plugin.js"), join(dir, "server.js"))
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: label, type: "module", exports: { "./server": "./server.js" } }))
    plugins.push(dir)
  }
  const cfg = JSON.parse(ws.env.OPENCODE_CONFIG_CONTENT as string)
  cfg.plugins = [...cfg.plugins, ...plugins]
  ws.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(cfg)
  ws.env.PROBE_JOURNAL = join(ws.root, "journal.jsonl")
  const pw = ws.env.OPENCODE_SERVER_PASSWORD as string
  const scrub = (s: string) => s.split(ws.root).join("<ROOT>").split(pw).join("<PW>")
  const out = join(EVIDENCE, name)
  mkdirSync(out, { recursive: true })
  return { fake, ws, out, scrub }
}

async function finish(c: Ctx, extra: Record<string, unknown> = {}) {
  const { ws, fake, out, scrub } = c
  await sleep(1500)
  let sessions: unknown = null
  try {
    const list = (await ws.api("GET", "/api/session")).data as any[]
    sessions = []
    for (const s of list) {
      const msgs = (await ws.api("GET", `/api/session/${s.id}/message`)).data
      ;(sessions as any[]).push({ session: s, messages: msgs })
    }
  } catch (e) {
    sessions = { error: String(e) }
  }
  let openapi: any
  try {
    openapi = (await ws.api("GET", "/openapi.json")).info
  } catch {}
  await ws.stop()
  const put = (f: string, s: string) => writeFileSync(join(out, f), scrub(s))
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "")
  put("journal.jsonl", read(ws.env.PROBE_JOURNAL as string))
  put("modeltier.log.jsonl", read(ws.logFile))
  put("provider-requests.json", JSON.stringify(fake.seen, null, 1))
  put("sessions.json", JSON.stringify(sessions, null, 1))
  put("meta.json", JSON.stringify({ host, openapi, ...extra }, null, 1))
  put("server.log", read(join(ws.root, "logs", "server.log")))
  await ws.cleanup()
  await fake.stop()
  console.log(`[${out.split("/").pop()}] provider requests=${fake.seen.length} models=${fake.seen.map((r) => r.model).join(",")}`)
}

const newSession = async (ws: Workspace, a: string) => {
  const r = await ws.api("POST", "/api/session", { agent: a })
  return (r.data ?? r).id as string
}

const cases: Record<string, () => Promise<void>> = {
  async normal() {
    const c = await open("normal")
    await c.ws.start()
    const r = await c.ws.run({ prompt: "alpha", agent: "tiered" })
    await finish(c, { exit: r.code, stdout: r.stdout.slice(0, 300) })
  },
  async retry_default() {
    const c = await open("retry_default")
    let first = true
    c.fake.plan = (r) => (r.lastUser === "flaky" && first ? ((first = false), "429") : "ok")
    await c.ws.start()
    const r = await c.ws.run({ prompt: "flaky", agent: "build" })
    await finish(c, { exit: r.code, stdout: r.stdout.slice(0, 300), stderr: r.stderr.slice(0, 300) })
  },
  async retry_forced() {
    const c = await open("retry_forced", { env: { PROBE_RETRY_FORCE: "1" } })
    let n = 0
    c.fake.plan = (r) => (r.lastUser === "flaky" && n++ < 2 ? "500" : "ok")
    await c.ws.start()
    const r = await c.ws.run({ prompt: "flaky", agent: "build" })
    await finish(c, { exit: r.code, stdout: r.stdout.slice(0, 300), stderr: r.stderr.slice(0, 300) })
  },
  async fallback() {
    const c = await open("fallback")
    let first = true
    c.fake.plan = (r) => (r.lastUser === "limited" && first ? ((first = false), "429") : "ok")
    await c.ws.start()
    const r = await c.ws.run({ prompt: "limited", agent: "tiered" })
    await finish(c, { exit: r.code, stdout: r.stdout.slice(0, 300), stderr: r.stderr.slice(0, 300) })
  },
  async terminal400() {
    const c = await open("terminal400")
    c.fake.plan = (r) => (r.lastUser.startsWith("bad") ? "400" : "ok")
    await c.ws.start()
    const r1 = await c.ws.run({ prompt: "bad-tiered", agent: "tiered" })
    const r2 = await c.ws.run({ prompt: "bad-build", agent: "build" })
    await finish(c, { exit: [r1.code, r2.code], stderr: [r1.stderr.slice(0, 300), r2.stderr.slice(0, 300)] })
  },
  async cancel() {
    const c = await open("cancel")
    c.fake.plan = (r) => (r.lastUser === "cancelme" ? "hang" : "ok")
    await c.ws.start()
    const id = await newSession(c.ws, "tiered")
    const t0 = Date.now()
    await c.ws.api("POST", `/api/session/${id}/prompt`, { text: "cancelme" })
    while (!c.fake.seen.some((r) => r.lastUser === "cancelme") && Date.now() - t0 < 20000) await sleep(100)
    await sleep(1500)
    let interrupt: unknown
    try {
      interrupt = await c.ws.api("POST", `/api/session/${id}/interrupt`, {})
    } catch (e) {
      interrupt = String(e)
    }
    await sleep(2000)
    await finish(c, { sessionID: id, interrupt })
  },
  async toolcall() {
    const c = await open("toolcall", { seed: 2 })
    c.fake.toolCalls.SPAWN = [{ name: "subagent", arguments: { agent: "worker", description: "d", prompt: "CHILD-A", background: false } }]
    await c.ws.start()
    const r = await c.ws.run({ prompt: "SPAWN", agent: "build" })
    await finish(c, { exit: r.code, stdout: r.stdout.slice(0, 300) })
  },
  async compaction() {
    const c = await open("compaction")
    await c.ws.start()
    const id = await newSession(c.ws, "tiered")
    await c.ws.run({ prompt: "history-one", agent: "tiered", session: id })
    await c.ws.run({ prompt: "history-two", agent: "tiered", session: id })
    const mark = c.fake.seen.length
    let res: unknown
    try {
      res = await c.ws.api("POST", `/api/session/${id}/compact`, {})
    } catch (e) {
      res = String(e)
    }
    await sleep(3000)
    await finish(c, { sessionID: id, compactResult: res, requestsBeforeCompact: mark })
  },
  async exhaust() {
    const c = await open("exhaust", { seed: 5 })
    c.fake.plan = (r) => (r.lastUser === "doomed" ? "429" : "ok")
    await c.ws.start()
    const r = await c.ws.run({ prompt: "doomed", agent: "tiered" })
    await finish(c, { exit: r.code, stderr: r.stderr.slice(0, 400) })
  },
  async aux_fail() {
    // Auxiliary (title, compaction) provider failures: do they reach retry / step events?
    const c = await open("aux_fail")
    const hit = new Set<string>()
    c.fake.plan = (r) => {
      const k = r.headers["x-probe-kind"]
      if ((k === "title" || k === "compaction") && !hit.has(k)) return hit.add(k), "500"
      return "ok"
    }
    await c.ws.start()
    const id = await newSession(c.ws, "tiered")
    await c.ws.run({ prompt: "aux-one", agent: "tiered", session: id })
    await c.ws.run({ prompt: "aux-two", agent: "tiered", session: id })
    let res: unknown
    try {
      res = await c.ws.api("POST", `/api/session/${id}/compact`, {})
    } catch (e) {
      res = String(e)
    }
    await sleep(8000)
    await finish(c, { sessionID: id, compactResult: res })
  },
  async two_serves() {
    // Two real `opencode serve` hosts (A, B) on the same project, DB and journal. A serves the first
    // prompt, B the second; the journal shows which host's plugin instances saw which session.
    const c = await open("two_serves")
    await c.ws.start()
    const port = 47000 + Math.floor(Math.random() * 1000)
    const logB = join(c.ws.root, "logs", "serverB.log")
    const b = spawn(BIN, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: c.ws.project, env: c.ws.env, stdio: ["ignore", "ignore", "ignore"], detached: true })
    let ready = false
    const auth = { authorization: `Basic ${btoa(`opencode:${c.ws.env.OPENCODE_SERVER_PASSWORD}`)}` }
    for (let i = 0; i < 100 && !ready; i++) {
      try {
        ready = (await fetch(`http://127.0.0.1:${port}/api/agent`, { headers: auth })).ok
      } catch {}
      if (!ready) await sleep(300)
    }
    const info: Record<string, unknown> = { portB: port, bReady: ready, hostPidA: c.ws.hostPids, hostPidB: b.pid, logB }
    if (ready) {
      const r1 = await c.ws.run({ prompt: "onA", agent: "tiered" })
      const rb = spawn(BIN, ["run", "--server", `http://127.0.0.1:${port}`, "--auto", "--agent", "tiered", "onB"], { cwd: c.ws.project, env: c.ws.env, stdio: ["ignore", "pipe", "pipe"] })
      let o = ""
      rb.stdout?.on("data", (d) => (o += d))
      rb.stderr?.on("data", (d) => (o += d))
      info.runB = await new Promise<number>((res) => rb.once("exit", (x) => res(x ?? -1)))
      info.runBOut = o.slice(0, 200)
      info.runA = r1.code
    }
    await sleep(1500)
    try {
      process.kill(-(b.pid as number), "SIGTERM")
    } catch {}
    await sleep(1500)
    await finish(c, info)
  },
  async two_hosts() {
    const c = await open("two_hosts")
    await c.ws.start()
    // Host B: a standalone `opencode run` (own in-process server, own plugin instances) on the same
    // project, DB and journal while host A is serving.
    const b = spawn(BIN, ["run", "--auto", "--agent", "tiered", "solo"], { cwd: c.ws.project, env: c.ws.env, stdio: ["ignore", "pipe", "pipe"] })
    let bout = ""
    b.stdout?.on("data", (d) => (bout += d))
    b.stderr?.on("data", (d) => (bout += d))
    const done = new Promise<number>((res) => b.once("exit", (code) => res(code ?? -1)))
    const timer = setTimeout(() => b.kill("SIGKILL"), 60000)
    const r = await c.ws.run({ prompt: "viaserver", agent: "tiered" })
    const bcode = await done
    clearTimeout(timer)
    await finish(c, { serverRunExit: r.code, standaloneExit: bcode, standaloneOutput: bout.slice(0, 500) })
  },
}

build()
const want = process.argv.slice(2)
for (const name of want.length ? want : Object.keys(cases)) {
  const fn = cases[name]
  if (!fn) throw new Error(`unknown case ${name}`)
  try {
    await fn()
  } catch (e) {
    console.error(`[${name}] FAILED`, e)
    mkdirSync(join(EVIDENCE, name), { recursive: true })
    writeFileSync(join(EVIDENCE, name, "BLOCKER.txt"), String((e as Error).stack ?? e))
  }
}
