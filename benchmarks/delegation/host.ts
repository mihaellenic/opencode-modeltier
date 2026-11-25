// Private OpenCode host lifecycle and API access for benchmark arms. No model calls from this module.

import { Database } from "bun:sqlite"
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import net from "node:net"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { type Subprocess, spawn } from "bun"
import type { Message, Session } from "./measurement"

export type ArmConfig = {
  agent: string
  model: string
  /** Top-level permission rules: they apply to every agent, subagents included, and hide a tool when the last match is `* deny`. */
  rules: unknown[]
  /** Config-defined agents (subagents). Registered lazily, so readiness waits on the first one. */
  agents: Record<string, unknown>
  /** Process-level policies, never grant. */
  policies?: unknown[]
  /** Operator skills (by directory name under ~/.config/opencode/skills) copied into the arm's own config. */
  skills?: string[]
}

export type JobInfo = { status: string; kind?: string }
/** V2 API bodies are either `{ data }` envelopes or bare values; read defensively. */
export type ApiBody<T = unknown> = { data?: T; cursor?: { next?: string } }

export type ArmHandle = {
  root: string
  project: string
  url: string
  auth: string
  env: Record<string, string>
  server?: Subprocess
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

async function ready(
  url: string,
  auth: string,
  agent: string,
  timeoutMs: number,
): Promise<boolean> {
  const end = Date.now() + timeoutMs
  const get = async (path: string): Promise<number | undefined> => {
    try {
      const r = await fetch(`${url}${path}`, { headers: { authorization: auth } })
      if (r.ok) return r.status
    } catch {}
    return undefined
  }
  let haveOpenApi = false
  // Services activate 200-500 ms after a 200 from /openapi.json; the agent list can be empty in that window.
  while (Date.now() < end) {
    if (!haveOpenApi) haveOpenApi = (await get("/openapi.json")) !== undefined
    else if ((await get(`/api/agent/${agent}`)) !== undefined) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

export async function startArm(cfg: ArmConfig): Promise<ArmHandle> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "delegation-arm-")))
  for (const d of ["config/opencode", "cache", "state", "project"])
    mkdirSync(join(root, d), { recursive: true })
  const project = join(root, "project")
  for (const skill of cfg.skills ?? []) {
    const src = join(homedir(), ".config/opencode/skills", skill)
    if (!existsSync(join(src, "SKILL.md"))) throw new Error(`skill ${skill} not found at ${src}`)
    cpSync(src, join(root, "config/opencode/skills", skill), { recursive: true })
  }
  const password = crypto.randomUUID()
  const config = JSON.stringify({
    permissions: cfg.rules,
    agents: cfg.agents,
    policies: cfg.policies,
  })
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      !k.startsWith("OPENCODE_") &&
      k !== "XDG_CONFIG_HOME" &&
      k !== "XDG_STATE_HOME" &&
      k !== "XDG_CACHE_HOME"
    )
      env[k] = v
  }
  // `tsc` is the only shell command the arms may run; make it resolvable without installing anything in the fixture.
  env.PATH = `${join(import.meta.dir, "../../node_modules/.bin")}:${env.PATH ?? ""}`
  Object.assign(env, {
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_DB: join(root, "opencode.db"),
    OPENCODE_CONFIG_CONTENT: config,
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_SERVER_PASSWORD: password,
  })
  // OPENCODE_DISABLE_MODELS_FETCH is intentionally not set: a fresh cache may fetch the public model catalog.
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const auth = `Basic ${btoa(`opencode:${password}`)}`
  const server = spawn([hostPath(), "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project,
    env,
    stdout: "ignore",
    stderr: "ignore",
  })
  const handle: ArmHandle = { root, project, url, auth, env, server }
  if (!(await ready(url, auth, Object.keys(cfg.agents)[0] ?? cfg.agent, 30_000)))
    throw new Error(`opencode serve did not become ready (arm root ${root})`)
  return handle
}

/**
 * Copy the operator's active credential for each provider into the running arm. Read-only on the
 * operator DB (found via XDG_DATA_HOME, never OPENCODE_DB); returns the integration ids seeded.
 */
export async function seedCredentials(h: ArmHandle, providerIDs: string[]): Promise<string[]> {
  if (providerIDs.length === 0) return []
  const dbPath = join(
    process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"),
    "opencode/opencode.db",
  )
  if (!existsSync(dbPath)) return []
  type Row = { integrationID: string; label: string; value: string }
  const db = new Database(dbPath, { readonly: true })
  let rows: Row[]
  try {
    // NULL `active` counts as active (observed on 2.3.2, where a key credential stores NULL).
    const marks = providerIDs.map(() => "?").join(", ")
    rows = db
      .query(
        `SELECT integration_id AS integrationID, label, value FROM credential WHERE COALESCE(active, 1) <> 0 AND integration_id IN (${marks})`,
      )
      .all(...providerIDs) as Row[]
  } finally {
    db.close()
  }
  const have = new Set(
    (await page<{ integrationID?: string }>(h.url, h.auth, "/api/credential")).map(
      (c) => c.integrationID,
    ),
  )
  const seeded: string[] = []
  for (const row of rows) {
    if (have.has(row.integrationID)) continue
    const r = await fetch(`${h.url}/api/credential`, {
      method: "POST",
      headers: { authorization: h.auth, "content-type": "application/json" },
      body: JSON.stringify({
        integrationID: row.integrationID,
        label: row.label,
        value: JSON.parse(row.value),
      }),
    })
    if (!r.ok) throw new Error(`POST /api/credential for ${row.integrationID} -> ${r.status}`)
    have.add(row.integrationID)
    seeded.push(row.integrationID)
  }
  return seeded
}

async function page<T>(url: string, auth: string, path: string): Promise<T[]> {
  const out: T[] = []
  let query = path
  for (;;) {
    const r = await fetch(`${url}${query}`, { headers: { authorization: auth } })
    if (!r.ok) throw new Error(`GET ${query} -> ${r.status}`)
    const body = (await r.json()) as ApiBody<T[]>
    out.push(...(body.data ?? []))
    const next = body.cursor?.next
    const joiner = query.includes("?") ? "&" : "?"
    if (!next) return out
    query = `${query}${joiner}cursor=${encodeURIComponent(next)}`
  }
}

export async function createSession(
  h: ArmHandle,
  agent: string,
  parentID?: string,
): Promise<string> {
  const r = await fetch(`${h.url}/api/session`, {
    method: "POST",
    headers: { authorization: h.auth, "content-type": "application/json" },
    body: JSON.stringify(parentID ? { agent, parentID } : { agent }),
  })
  if (!r.ok) throw new Error(`POST /api/session -> ${r.status}`)
  const body = (await r.json()) as ApiBody<{ id: string }>
  const info = (body.data ?? body) as { id: string }
  return info.id
}

export async function childrenOf(h: ArmHandle, parentID: string): Promise<Session[]> {
  const list = await page<Session>(h.url, h.auth, `/api/session?parentID=${parentID}`)
  return list
    .filter((s) => s.parentID === parentID)
    .map((s) => ({ id: s.id, parentID: s.parentID, agent: s.agent, messages: [] }))
}

/** Whether the arm can route `provider/id`: the model list only holds providers the arm has a credential for. */
export async function modelRoutable(h: ArmHandle, model: string): Promise<boolean> {
  const cut = model.indexOf("/")
  const providerID = cut < 0 ? "" : model.slice(0, cut)
  const id = cut < 0 ? model : model.slice(cut + 1)
  const list = await page<{ providerID?: string; id?: string }>(h.url, h.auth, "/api/model")
  return list.some((m) => m.providerID === providerID && m.id === id)
}

export async function messagesOf(h: ArmHandle, sessionID: string): Promise<Message[]> {
  return (await page<Message>(h.url, h.auth, `/api/session/${sessionID}/message`)).filter(
    (m) => m.type === "assistant" || m.type === "user",
  )
}

/** Resolve the arm's session tree: descendants first, then messages for every session. */
export async function collectTree(h: ArmHandle, id: string, parentID?: string): Promise<Session[]> {
  const kids = await childrenOf(h, id)
  const tree: Session[] = [
    { id, agent: await ownAgent(h, id), parentID, messages: await messagesOf(h, id) },
  ]
  for (const kid of kids) tree.push(...(await collectTree(h, kid.id, id)))
  return tree
}

async function ownAgent(h: ArmHandle, id: string): Promise<string | undefined> {
  const r = await fetch(`${h.url}/api/session/${id}`, { headers: { authorization: h.auth } })
  if (!r.ok) throw new Error(`GET /api/session/${id} -> ${r.status}`)
  const body = (await r.json()) as { data?: { agent?: string } }
  const info = body.data ?? (body as { agent?: string })
  return info.agent
}

/** Wait until the agent loop is idle and every descendant subagent job has settled. */
export async function waitSettled(
  h: ArmHandle,
  rootID: string,
  timeoutMs: number,
): Promise<{ settled: boolean; jobs: unknown[] }> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const w = await fetch(`${h.url}/api/experimental/session/${rootID}/wait`, {
      method: "POST",
      headers: { authorization: h.auth },
      signal: AbortSignal.timeout(15_000),
    })
    if (w.status === 204) break
    if (Date.now() > end) {
      await interrupt(h, rootID)
      return { settled: false, jobs: [] }
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  for (;;) {
    const r = await fetch(`${h.url}/api/experimental/job?sessionID=${rootID}&descendants=true`, {
      headers: { authorization: h.auth },
    })
    const body = (await r.json()) as ApiBody<JobInfo[]>
    const jobs: JobInfo[] = body.data ?? []
    const running = jobs.filter((j) => j.status === "running")
    if (running.length === 0) return { settled: true, jobs }
    if (Date.now() > end) {
      await interrupt(h, rootID)
      return { settled: false, jobs }
    }
    await new Promise((r) => setTimeout(r, 500))
  }
}

async function interrupt(h: ArmHandle, rootID: string): Promise<void> {
  try {
    await fetch(`${h.url}/api/session/${rootID}/interrupt`, {
      method: "POST",
      headers: { authorization: h.auth },
    })
  } catch {}
}

export async function stopArm(h: ArmHandle, { keep = false } = {}): Promise<void> {
  if (h.server) h.server.kill()
  if (!keep) rmSync(h.root, { recursive: true, force: true })
}

export const TEST_ONLY = { freePort }
/** Host CLI path: MODELTIER_BENCH_HOST overrides the pinned installed binary. Bun does not PATH-resolve on exec. */
export function hostPath(): string {
  const override = process.env.MODELTIER_BENCH_HOST
  if (override) return override
  const found = Bun.which("opencode")
  if (!found) throw new Error("opencode not found on PATH; set MODELTIER_BENCH_HOST")
  return found
}
