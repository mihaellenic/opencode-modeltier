// End-to-end acceptance against the real OpenCode host, the built plugin (dist/server.js) and a
// loopback fake provider. Run with `bun run build && bun run test:e2e`; no network, no paid calls.
import { afterEach, describe, expect, test } from "bun:test"
import { rngFromEnv } from "../../src/policy/select"
import {
  type FakeProvider,
  messageText,
  type RecordedRequest,
  startFakeProvider,
} from "./fake-provider"
import { createWorkspace, settleAll, throwAggregated, type Workspace } from "./harness"

// m-a is the host default (native) model; m-e only exists as the cheap tier's pool, so a cheap
// child is distinguishable from a child that merely fell back to the default model.
const MODELS = ["m-a", "m-b", "m-c", "m-d", "m-e"]
const POOL = ["m-b", "m-c", "m-d"]
const CHEAP = ["m-e"]
const GLOBAL_TIERS = {
  tiers: { standard: POOL.map((m) => `fake/${m}`), cheap: CHEAP.map((m) => `fake/${m}`) },
}
// Events that must never appear at any level during a test, with one exception below.
const BAD_EVENTS = [
  "event_subscription_failed",
  "agent_updated_loop",
  "dispose_failed",
  "event_listener_stuck",
  "agent_overlay_reregister_failed",
  "marker_on_change_failed",
  "marker_collision",
  "tier_marker_unavailable",
]
// Reservation-missing at info level is normal for unreserved concrete-model children.
// A warning is a failure unless the test intentionally spawns a child on an explicit marker.
const RESERVATION_MISSING = "child_reservation_missing"
const isFailure = (l: Record<string, unknown>) =>
  BAD_EVENTS.includes(String(l.event)) || (l.event === RESERVATION_MISSING && l.level !== "info")

const agent = (name: string, front: string) =>
  [
    `.opencode/agents/${name}.md`,
    `---\ndescription: ${name}\n${front}\n---\nYou are ${name}.\n`,
  ] as const

type Env = { fake: FakeProvider; ws: Workspace; expectedUnreservedMarkerChild?: string }
const open: Env[] = []

async function fixture(
  o: {
    seed?: number
    tiers?: unknown
    agents?: (readonly [string, string])[]
    start?: boolean
  } = {},
): Promise<Env> {
  const fake = await startFakeProvider()
  let ws: Workspace
  try {
    ws = await createWorkspace({
      label: "acc",
      models: MODELS,
      fakeUrl: fake.url,
      seed: o.seed ?? 1,
    })
  } catch (e) {
    // The workspace removed its own scratch root; do not leak the fake provider as well.
    const errors = await settleAll([() => fake.stop()])
    throwAggregated([e, ...errors], "fixture setup failed")
    throw e
  }
  const env = { fake, ws }
  open.push(env)
  ws.writeGlobal("opencode/modeltier.jsonc", JSON.stringify(o.tiers ?? GLOBAL_TIERS))
  const agents = o.agents ?? [
    agent("tiered", "mode: primary\nmodelTier: standard"),
    agent("both", "mode: primary\nmodel: fake/m-a\nmodelTier: standard"),
    agent("worker", "mode: subagent\nmodelTier: standard"),
    agent("thrifty", "mode: subagent\nmodelTier: cheap"),
    agent("ghost", "mode: primary\nmodel: fake/m-a\nmodelTier: ghost"),
    agent("dual", "mode: subagent\nmodel: fake/m-e\nmodelTier: standard"),
    agent("plain", "mode: subagent"),
    agent("lost", "mode: subagent\nmodelTier: ghost"),
  ]
  for (const [file, text] of agents) ws.writeProject(file, text)
  if (o.start !== false) await ws.start()
  return env
}

/**
 * Correlates plugin log lines per host process (pid) and per plugin instance. Each started host
 * must have readied at least one instance, and every instance must be ready and disposed exactly
 * once, with no failed setup. Aggregate counts alone could mask a missing or failed instance.
 */
function lifecycleProblems(ws: Workspace): string[] {
  const problems: string[] = []
  const lines = ws.logLines()
  const instances = new Map<string, Record<string, unknown>[]>()
  for (const l of lines) {
    if (typeof l.instance !== "string") continue
    instances.set(l.instance, [...(instances.get(l.instance) ?? []), l])
  }
  const count = (ls: Record<string, unknown>[], ev: string) =>
    ls.filter((l) => l.event === ev).length
  for (const [id, ls] of instances) {
    const pid = ls[0]?.pid
    const tag = `instance ${id} (pid ${pid})`
    if (!ws.hostPids.includes(Number(pid))) problems.push(`${tag} is not from a started host`)
    if (count(ls, "plugin_setup_failed") > 0) problems.push(`${tag} setup failed`)
    if (count(ls, "plugin_ready") !== 1) problems.push(`${tag} ready x${count(ls, "plugin_ready")}`)
    if (count(ls, "plugin_disposed") !== 1)
      problems.push(`${tag} disposed x${count(ls, "plugin_disposed")}`)
  }
  for (const pid of ws.hostPids) {
    const ready = [...instances.values()].filter(
      (ls) => ls[0]?.pid === pid && count(ls, "plugin_ready") > 0,
    )
    if (ready.length === 0) problems.push(`host pid ${pid} never readied a plugin instance`)
  }
  if (
    lines.some((l) => typeof l.instance !== "string" && l.event?.toString().startsWith("plugin_"))
  )
    problems.push("plugin lifecycle line without instance id")
  return problems
}

afterEach(async () => {
  const envs = open.splice(0)
  const problems: string[] = []
  const note = (what: string, errors: unknown[]) => {
    for (const e of errors) problems.push(`${what} failed: ${e instanceof Error ? e.message : e}`)
  }
  // Stop every host first: disposal warnings (dispose_failed, event_listener_stuck) are only
  // written while the plugin shuts down, so the log is scanned afterwards. A failure in one
  // step never skips the remaining steps or the remaining workspaces.
  for (const { ws } of envs) note("host stop", await settleAll([() => ws.stop()]))
  for (const { fake, ws, expectedUnreservedMarkerChild } of envs) {
    note(
      "log inspection",
      await settleAll([
        () => {
          if (ws.forcedKill) problems.push("host needed SIGKILL: it did not exit on SIGTERM")
          problems.push(...lifecycleProblems(ws))
          // The marker must never be dispatched: every provider request names a real model.
          for (const r of fake.requests) {
            if (!MODELS.includes(r.model)) problems.push(`non-real model dispatched: ${r.model}`)
          }
          let expected = expectedUnreservedMarkerChild
          for (const l of ws.logLines()) {
            if (
              expected !== undefined &&
              l.sessionID === expected &&
              l.event === RESERVATION_MISSING &&
              l.level === "warn"
            ) {
              expected = undefined
              continue
            }
            if (isFailure(l)) problems.push(`unexpected plugin event ${JSON.stringify(l)}`)
          }
          if (expected !== undefined) problems.push(`missing reservation warning for ${expected}`)
        },
      ]),
    )
  }
  for (const { fake, ws } of envs) {
    note("workspace cleanup", await settleAll([() => ws.cleanup()]))
    note("fake provider stop", await settleAll([() => fake.stop()]))
    for (const s of ws.strays)
      problems.push(`stray process killed at cleanup: ${JSON.stringify(s)}`)
  }
  expect(problems).toEqual([])
})

/**
 * Whether the undefined-tier warning reaches the log file. Host 2.1.4 reads agent definitions
 * lazily, so the overlay (and its warning) can land a moment after the first turn completes.
 */
async function undefinedTierWarned(ws: Workspace, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (ws.logLines().some((l) => l.event === "undefined_tier" && l.tier === "ghost")) return true
    if (Date.now() > deadline) return false
    await Bun.sleep(100)
  }
}

/** A seed whose first draw selects index `want` of `n`. */
function seedFor(n: number, want: number): number {
  for (let seed = 1; seed < 10_000; seed++) {
    if (Math.floor(rngFromEnv({ NODE_ENV: "test", MODELTIER_SEED: String(seed) })() * n) === want)
      return seed
  }
  throw new Error("no seed")
}

/** Structured `selection` events (initial tier bindings) from the real plugin log. */
const selections = (ws: Workspace, sessionID?: string) =>
  ws
    .logLines()
    .filter(
      (l) => l.event === "selection" && (sessionID === undefined || l.sessionID === sessionID),
    )
const poolIDs = POOL.map((m) => `fake/${m}`)

async function newSession(ws: Workspace, agentID: string): Promise<string> {
  const res = await ws.api("POST", "/api/session", { agent: agentID })
  return (res.data ?? res).id
}
const sessionModel = async (ws: Workspace, id: string) => {
  const res = await ws.api("GET", `/api/session/${id}`)
  const m = (res.data ?? res).model
  return m ? `${m.providerID}/${m.id}` : undefined
}
const turn = (fake: FakeProvider, prompt: string) =>
  fake.requests.filter((r) => r.lastUser === prompt)
const models = (rs: { model: string }[]) => rs.map((r) => r.model)
const children = async (ws: Workspace, parent: string) =>
  ((await ws.api("GET", `/api/session?parentID=${parent}`)).data as any[]).filter(
    (s) => s.parentID === parent,
  )

/** What each child session of `parent` was asked and which model answered it, keyed by exact prompt. */
async function childFacts(ws: Workspace, parent: string) {
  const prefix = "You are a subagent spawned by another session.\n"
  const out: Record<string, { agent: string; sessionModel?: string; answered: string[] }> = {}
  for (const kid of await children(ws, parent)) {
    const msgs = (await ws.api("GET", `/api/session/${kid.id}/message`)).data as any[]
    const user = msgs.find((m) => m.type === "user")
    const token = String(user?.text).replace(prefix, "")
    expect(out[token]).toBeUndefined() // prompt tokens are unique per child
    out[token] = {
      agent: kid.agent,
      // Unpinned children carry no session model: the host resolves it only per request.
      sessionModel: kid.model ? `${kid.model.providerID}/${kid.model.id}` : undefined,
      answered: msgs.filter((m) => m.type === "assistant").map((m) => m.model.id),
    }
  }
  return out
}
const parentOf = async (ws: Workspace) =>
  (await ws.api("GET", "/api/session")).data.find((s: any) => s.agent === "build").id as string
/** Models of provider requests whose final user message is exactly the child prompt. */
const childRequests = (fake: FakeProvider, token: string) =>
  models(
    fake.requests.filter(
      (q) =>
        q.lastUser === token ||
        q.lastUser === `You are a subagent spawned by another session.\n${token}`,
    ),
  )

describe("ModelTier acceptance (real host, fake provider)", () => {
  test("(a) main agent with a tier: only pool members are dispatched, never the marker", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 1) })
    const r = await ws.run({ prompt: "alpha", agent: "tiered" })
    expect(r.code).toBe(0)
    expect(models(turn(fake, "alpha"))).toEqual(["m-c"]) // seeded: index 1 of the pool
    // auxiliary requests (title) are covered too: everything is a pool member
    expect(fake.requests.length).toBeGreaterThan(0)
    for (const m of models(fake.requests)) expect(POOL).toContain(m)
    // the host really holds the marker: it was registered, and still never reached the provider
    const registry = (await ws.api("GET", "/api/model")).data.map(
      (m: any) => `${m.providerID}/${m.id}`,
    )
    expect(registry).toContain("modeltier/standard")
    expect(registry.filter((id: string) => id.startsWith("fake/tier-"))).toEqual([])
    // the one initial binding is logged once, with the marker source and the full pool
    const sel = selections(ws)
    expect(sel).toHaveLength(1)
    expect(sel[0]).toMatchObject({
      agentID: "tiered",
      tier: "standard",
      model: "fake/m-c",
      pool: poolIDs,
      source: "marker",
    })
  })

  test("(b) subagent spawn gets a pool member; native child identity and reservation line up", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 2) })
    fake.toolCalls.SPAWN = [
      {
        name: "subagent",
        arguments: { agent: "worker", description: "d", prompt: "CHILD-A", background: false },
      },
    ]
    const r = await ws.run({ prompt: "SPAWN", agent: "build" })
    expect(r.code).toBe(0)
    const child = fake.requests.filter((q) => q.lastUser.includes("CHILD-A"))
    expect(models(child)).toEqual(["m-d"]) // parent runs on the native model; child on the tier
    expect(models(turn(fake, "SPAWN"))).toEqual(["m-a"])
    const [kid] = await children(
      ws,
      (await ws.api("GET", "/api/session")).data.find((s: any) => s.agent === "build").id,
    )
    expect(kid.agent).toBe("worker")
    expect(`${kid.model.providerID}/${kid.model.id}`).toBe("fake/m-d") // child session model == dispatched model
    // only the child adopts a tier binding; the parent (no tier) logs no selection
    const sel = selections(ws)
    expect(sel).toHaveLength(1)
    expect(sel[0]).toMatchObject({
      sessionID: kid.id,
      agentID: "worker",
      tier: "standard",
      model: "fake/m-d",
      pool: poolIDs,
      source: "reservation",
    })
  })

  test("(b2) concurrent sibling spawns of different tiers each stay inside their own pool", async () => {
    const { fake, ws } = await fixture({ seed: 3 })
    const spawn = (agentID: string, prompt: string) => ({
      name: "subagent",
      arguments: { agent: agentID, description: "d", prompt, background: false },
    })
    fake.toolCalls.SPAWN2 = [
      spawn("worker", "TOKEN-W1"),
      spawn("thrifty", "TOKEN-T1"),
      spawn("worker", "TOKEN-W2"),
    ]
    const r = await ws.run({ prompt: "SPAWN2", agent: "build" })
    expect(r.code).toBe(0)
    // The cheap pool is disjoint from both the standard pool and the host default (m-a).
    expect(CHEAP).not.toContain("m-a")
    for (const t of ["TOKEN-W1", "TOKEN-W2"]) {
      const seen = childRequests(fake, t)
      expect(seen).toHaveLength(1)
      expect(POOL).toContain(seen[0] as string)
    }
    expect(childRequests(fake, "TOKEN-T1")).toEqual(CHEAP)
    // Each child session is mapped to its own request by its exact prompt token.
    const parent = await parentOf(ws)
    const facts = await childFacts(ws, parent)
    expect(Object.keys(facts).sort()).toEqual(["TOKEN-T1", "TOKEN-W1", "TOKEN-W2"])
    expect(facts["TOKEN-T1"]).toEqual({
      agent: "thrifty",
      sessionModel: "fake/m-e",
      answered: CHEAP,
    })
    for (const t of ["TOKEN-W1", "TOKEN-W2"]) {
      const seen = childRequests(fake, t)
      expect(facts[t]).toEqual({
        agent: "worker",
        sessionModel: `fake/${seen[0]}`,
        answered: seen,
      })
    }
    const query = new URLSearchParams({ "location[directory]": ws.project })
    const counts = async (sessionID: string) =>
      (await ws.api("POST", `/api/rpc/modeltier-routes/counts?${query}`, { input: { sessionID } }))
        .output
    expect(selections(ws, parent)).toHaveLength(0)
    expect(await counts(parent)).toEqual({
      counts: [
        { tier: "standard", count: 2 },
        { tier: "cheap", count: 1 },
      ],
    })
    const thrifty = (await children(ws, parent)).find((child) => child.agent === "thrifty")
    expect(await counts(thrifty.id)).toEqual({ counts: [{ tier: "cheap", count: 1 }] })
  })

  test("(c) a second prompt in the same session keeps the model", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 0) })
    const id = await newSession(ws, "tiered")
    expect((await ws.run({ prompt: "one", agent: "tiered", session: id })).code).toBe(0)
    expect((await ws.run({ prompt: "two", agent: "tiered", session: id })).code).toBe(0)
    expect(models(turn(fake, "one"))).toEqual(["m-b"])
    expect(models(turn(fake, "two"))).toEqual(["m-b"])
    expect(await sessionModel(ws, id)).toBe("fake/m-b")
    // one selection for the session, from the first prompt; the second prompt logs none
    const sel = selections(ws, id)
    expect(sel).toHaveLength(1)
    expect(sel[0]).toMatchObject({
      agentID: "tiered",
      tier: "standard",
      model: "fake/m-b",
      source: "marker",
    })
  })

  test("(d) an explicit -m model beats the tier", async () => {
    const { fake, ws } = await fixture()
    const r = await ws.run({ prompt: "explicit", agent: "tiered", model: "fake/m-a" })
    expect(r.code).toBe(0)
    expect(models(turn(fake, "explicit"))).toEqual(["m-a"])
    // an explicit model is not a tier binding, so no selection is logged
    expect(selections(ws)).toHaveLength(0)
  })

  test("(e) an agent with both modelTier and model uses the tier", async () => {
    const { fake, ws } = await fixture()
    expect((await ws.run({ prompt: "both", agent: "both" })).code).toBe(0)
    const seen = models(turn(fake, "both"))
    expect(seen).toHaveLength(1)
    expect(POOL).toContain(seen[0] as string)
  })

  test("(e2) `model: modeltier/<tier>` on an agent routes like modelTier", async () => {
    const { fake, ws } = await fixture({
      agents: [agent("selector", "mode: primary\nmodel: modeltier/standard")],
    })
    expect((await ws.run({ prompt: "selector", agent: "selector" })).code).toBe(0)
    const seen = models(turn(fake, "selector"))
    expect(seen).toHaveLength(1)
    expect(POOL).toContain(seen[0] as string)
    expect(selections(ws)[0]).toMatchObject({ agentID: "selector", tier: "standard" })
    // the same selector given at invocation
    expect((await ws.run({ prompt: "invoked", model: "modeltier/standard" })).code).toBe(0)
    expect(POOL).toContain(models(turn(fake, "invoked"))[0] as string)
  })

  test("(f0) a 429 never changes the session's model", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 0) })
    let n = 0
    fake.intercept = (r) => (r.lastUser === "sticky" && n++ < 1 ? "429" : undefined)
    expect((await ws.run({ prompt: "sticky", agent: "tiered" })).code).toBe(0)
    expect(models(turn(fake, "sticky"))).toEqual(["m-b", "m-b"])
  })

  test("(f1) a #variant entry sends that effort, in a primary session and a subagent", async () => {
    const { fake, ws } = await fixture({ tiers: { tiers: { standard: ["fake/m-b#high"] } } })
    fake.toolCalls.SPAWN = [
      {
        name: "subagent",
        arguments: { agent: "worker", description: "d", prompt: "CHILD-V", background: false },
      },
    ]
    expect((await ws.run({ prompt: "primary", agent: "tiered" })).code).toBe(0)
    expect((await ws.run({ prompt: "SPAWN", agent: "build" })).code).toBe(0)
    const child = fake.requests.filter((q) => q.lastUser.includes("CHILD-V"))
    for (const seen of [turn(fake, "primary"), child]) {
      expect(seen.map((q) => [q.model, q.effort])).toEqual([["m-b", "high"]])
    }
    expect(selections(ws).map((s) => [s.model, s.source])).toEqual([
      ["fake/m-b#high", "marker"],
      ["fake/m-b#high", "reservation"],
    ])
  })

  // Fallback is disabled (FALLBACK_ENABLED in src/server.ts); re-enable these with it.
  test.skip("(f) a 429 falls back to another untried member within the same turn", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 0) })
    const failed = new Set<string>()
    fake.intercept = (r) => {
      if (r.lastUser !== "limited" || failed.size > 0) return undefined
      failed.add(r.model)
      return "429"
    }
    const r = await ws.run({ prompt: "limited", agent: "tiered" })
    expect(r.code).toBe(0)
    const seen = models(turn(fake, "limited"))
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe("m-b")
    expect(POOL).toContain(seen[1] as string)
    expect(seen[1]).not.toBe(seen[0])
    expect(r.stdout).toContain(`FAKE_OK from ${seen[1]}`)
  })

  test.skip("(f2) two consecutive failures still never repeat a member", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 1) })
    let n = 0
    fake.intercept = (r) => (r.lastUser === "twice" && n++ < 2 ? "429" : undefined)
    expect((await ws.run({ prompt: "twice", agent: "tiered" })).code).toBe(0)
    const seen = models(turn(fake, "twice"))
    expect(seen).toHaveLength(3)
    expect(new Set(seen).size).toBe(3)
  })

  test.skip("(g) every member failing exhausts the tier: non-zero exit, names tier and models, no outside request", async () => {
    const { fake, ws } = await fixture({ seed: 5 })
    for (const m of POOL) fake.behavior[m] = "429"
    const r = await ws.run({ prompt: "doomed", agent: "tiered" })
    expect(r.code).not.toBe(0)
    const order = models(turn(fake, "doomed"))
    const seen = [...order].sort()
    expect(seen).toEqual([...POOL]) // each exactly once, and nothing outside the tier
    for (const m of fake.requests) expect(POOL).toContain(m.model)
    const text = r.stdout + r.stderr
    expect(text).toContain("standard")
    for (const m of POOL) expect(text).toContain(`fake/${m}`)
    // The reported last error is the one from the final attempt, not an earlier member.
    const last = order[order.length - 1]
    expect(text).toContain(`last error: fake 429 for ${last}`)
    const exhausted = ws.logLines().find((l) => l.event === "exhausted")
    expect(exhausted).toMatchObject({ tier: "standard", error: `fake 429 for ${last}` })
    expect(exhausted?.tried).toEqual(order.map((m) => `fake/${m}`))
  })

  test("(g2) a non-qualifying error (404 on the picked model) is surfaced, not retried across the tier", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 0) })
    fake.behavior["m-b"] = "404"
    const r = await ws.run({ prompt: "missing", agent: "tiered" })
    expect(r.code).not.toBe(0)
    expect(models(turn(fake, "missing"))).toEqual(["m-b"]) // exactly one attempt, no fallback
    const text = r.stdout + r.stderr
    expect(text).toContain("fake 404 for m-b")
    expect(text).not.toContain("all models in tier")
    expect(ws.logLines().some((l) => l.event === "exhausted")).toBe(false)
  })

  test("(h) restarting the server and continuing the session keeps the model", async () => {
    const first = seedFor(3, 0)
    const { fake, ws } = await fixture({ seed: first })
    const id = await newSession(ws, "tiered")
    await ws.run({ prompt: "before", agent: "tiered", session: id })
    expect(models(turn(fake, "before"))).toEqual(["m-b"])
    // A reseeded plugin would now pick m-d, so a same-model result proves the stored binding.
    ws.env.MODELTIER_SEED = String(seedFor(3, 2))
    await ws.restart()
    expect((await ws.run({ prompt: "after", agent: "tiered", session: id })).code).toBe(0)
    expect(models(turn(fake, "after"))).toEqual(["m-b"])
  })

  test("(h2) a new session after restart makes a fresh selection", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 0) })
    await ws.run({ prompt: "s1", agent: "tiered" })
    ws.env.MODELTIER_SEED = String(seedFor(3, 2))
    await ws.restart()
    await ws.run({ prompt: "s2", agent: "tiered" })
    expect(models(turn(fake, "s1"))).toEqual(["m-b"])
    expect(models(turn(fake, "s2"))).toEqual(["m-d"])
  })

  test("(i) an undefined tier uses the native model and warns in the log file", async () => {
    const { fake, ws } = await fixture()
    const r = await ws.run({ prompt: "ghostly", agent: "ghost" })
    expect(r.code).toBe(0)
    expect(models(turn(fake, "ghostly"))).toEqual(["m-a"])
    expect(await undefinedTierWarned(ws)).toBe(true)
  })

  test("(j) a project tier replaces the global one", async () => {
    const { fake, ws } = await fixture({ start: false })
    ws.writeProject(
      ".opencode/modeltier.jsonc",
      JSON.stringify({ tiers: { standard: ["fake/m-d"] } }),
    )
    await ws.start()
    await ws.run({ prompt: "proj", agent: "tiered" })
    expect(models(turn(fake, "proj"))).toEqual(["m-d"])
  })

  test("(j2) an empty project tier does not fall back to the global pool", async () => {
    const { fake, ws } = await fixture({ start: false })
    ws.writeProject(".opencode/modeltier.jsonc", JSON.stringify({ tiers: { standard: [] } }))
    await ws.start()
    // Neither agent may reach a global pool member; both keep the native model m-a.
    for (const [prompt, agentID] of [
      ["emptied-both", "both"],
      ["emptied-tiered", "tiered"],
    ] as const) {
      const r = await ws.run({ prompt, agent: agentID })
      expect(r.code).toBe(0)
      expect(models(turn(fake, prompt))).toEqual(["m-a"])
    }
    expect(ws.logLines().some((l) => l.event === "undefined_tier" && l.tier === "standard")).toBe(
      true,
    )
  })

  test("(k) a config edit between sessions leaves the old session on its snapshot", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 0) })
    const old = await newSession(ws, "tiered")
    await ws.run({ prompt: "old-1", agent: "tiered", session: old })
    expect(models(turn(fake, "old-1"))).toEqual(["m-b"])
    ws.writeProject(
      ".opencode/modeltier.jsonc",
      JSON.stringify({ tiers: { standard: ["fake/m-d"] } }),
    )
    await ws.run({ prompt: "new-1", agent: "tiered" })
    await ws.run({ prompt: "old-2", agent: "tiered", session: old })
    expect(models(turn(fake, "new-1"))).toEqual(["m-d"])
    expect(models(turn(fake, "old-2"))).toEqual(["m-b"])
  })
})

describe("marker guards (real host)", () => {
  /** A session with real history, switched onto `model` through the host API. */
  async function sessionOn(env: Env, model: { providerID: string; id: string }) {
    const { ws } = env
    const id = await newSession(ws, "build")
    expect(
      (await ws.run({ prompt: "history", agent: "build", session: id, model: "fake/m-a" })).code,
    ).toBe(0)
    await ws.api("POST", `/api/session/${id}/model`, { model })
    return id
  }
  const compactions = async (ws: Workspace, id: string) =>
    ((await ws.api("GET", `/api/session/${id}/message`)).data as any[]).filter(
      (m) => m.type === "compaction",
    )
  async function compactionOutcome(ws: Workspace, id: string) {
    await ws.api("POST", `/api/session/${id}/compact`, {})
    for (let i = 0; i < 40; i++) {
      const [c] = await compactions(ws, id)
      if (c && c.status !== "running" && c.status !== undefined) return c
      await Bun.sleep(250)
    }
    throw new Error("compaction did not settle")
  }

  test("compaction on a registered marker is refused and never dispatched", async () => {
    const env = await fixture()
    const { fake, ws } = env
    const id = await sessionOn(env, { providerID: "modeltier", id: "standard" })
    const before = fake.requests.length
    const c = await compactionOutcome(ws, id)
    expect(c.status).toBe("failed")
    // Host 2.3.x initializes the (route-less) marker model before the plugin hook runs and
    // refuses it itself; older hosts reach the plugin guard. Either way nothing is dispatched.
    expect(c.error.message).toMatch(
      /ModelTier: tier marker modeltier\/standard cannot be used as a model|Cannot initialize modeltier\/standard/,
    )
    expect(fake.requests.length).toBe(before)
  })

  test("generate on a registered marker is refused and never dispatched; a real model succeeds", async () => {
    const env = await fixture()
    const { fake, ws } = env
    // Control: the same endpoint works on a real model, so the refusal below is model-specific.
    const real = await sessionOn(env, { providerID: "fake", id: "m-b" })
    const beforeReal = fake.requests.length
    await ws.api("POST", `/api/session/${real}/generate`, { prompt: "x" })
    expect(models(fake.requests.slice(beforeReal))).toEqual(["m-b"])

    const id = await sessionOn(env, { providerID: "modeltier", id: "standard" })
    const before = fake.requests.length
    // A plugin hook failure is a bare 500; host 2.3.x refuses the route-less marker itself (503).
    await expect(ws.api("POST", `/api/session/${id}/generate`, { prompt: "x" })).rejects.toThrow(
      /generate -> (500: $|503: .*Cannot initialize modeltier\/standard)/,
    )
    expect(fake.requests.length).toBe(before)
  })

  test("a stale (unregistered) reserved id is refused by the host and never dispatched", async () => {
    const env = await fixture()
    const { fake, ws } = env
    const id = await sessionOn(env, { providerID: "modeltier", id: "gone" })
    const before = fake.requests.length
    // The host has no route for the id and refuses before any ModelTier hook runs; the plugin's
    // own stale-id guard is covered by unit tests (createContextGuard).
    const c = await compactionOutcome(ws, id)
    expect(c.status).toBe("failed")
    expect(c.error).toEqual({
      type: "provider.no-route",
      message: "Model unavailable: modeltier/gone",
    })
    await expect(ws.api("POST", `/api/session/${id}/generate`, { prompt: "x" })).rejects.toThrow(
      /generate -> 503: .*Model unavailable: modeltier\/gone/,
    )
    expect(fake.requests.length).toBe(before)

    // `run` re-selects the default model on the session, so drive the prompt through the API and
    // wait for the turn's real outcome (the assistant reply), not a fixed delay.
    await ws.api("POST", `/api/session/${id}/prompt`, { text: "stale-prompt" })
    let reply: any
    for (let i = 0; i < 40 && !reply; i++) {
      const msgs = (await ws.api("GET", `/api/session/${id}/message`)).data as any[]
      const user = msgs.findIndex((m) => m.type === "user" && m.text === "stale-prompt")
      // Messages are newest first: the reply to the prompt sits before it.
      reply = user > 0 ? msgs.slice(0, user).find((m) => m.type === "assistant") : undefined
      if (!reply) await Bun.sleep(250)
    }
    expect(reply).toBeDefined()
    expect(reply.model).toMatchObject({ providerID: "fake", id: "m-a" })
    // The host replaced the stale id by its default; exactly one request, on that real model.
    expect(models(fake.requests.slice(before))).toEqual(["m-a"])
    expect(await sessionModel(ws, id)).toBe("fake/m-a")
  })

  test("title and prompt on a marker-started session are answered by a real pool member", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 2) })
    const id = await newSession(ws, "tiered")
    await ws.api("POST", `/api/session/${id}/prompt`, { text: "titled" })
    let title = ""
    for (let i = 0; i < 40 && !title.startsWith("FAKE_OK"); i++) {
      title = (await ws.api("GET", `/api/session/${id}`)).data.title ?? ""
      await Bun.sleep(250)
    }
    expect(models(turn(fake, "titled"))).toEqual(["m-d"])
    expect(title).toBe("FAKE_OK from m-d") // the title request used the resolved real model
    for (const q of fake.requests) expect(MODELS).toContain(q.model)
  })
})

describe("ModelTier routing guidance (real host)", () => {
  const heading = "ModelTier: routing new subagents"
  const guidance = (req: RecordedRequest | undefined) =>
    (req?.messages ?? [])
      .filter((m) => ["system", "developer"].includes((m as { role: string }).role))
      .map(messageText)
      .join("\n")
      .split(heading)

  test("guidance describes both routes and reflects reloads without accumulating", async () => {
    const { fake, ws } = await fixture({
      tiers: { tiers: { ...GLOBAL_TIERS.tiers, empty: [], unavailable: ["fake/missing"] } },
    })
    expect((await ws.run({ prompt: "show-guidance", agent: "build" })).code).toBe(0)
    const [first] = turn(fake, "show-guidance")
    const firstBlocks = guidance(first)
    expect(firstBlocks).toHaveLength(2)
    const text = firstBlocks[1] as string
    expect(text).toContain("Leave `model` unset")
    expect(text).toContain("`modeltier/<tier>`")
    expect(text).toContain("Available tier selectors: `modeltier/cheap`, `modeltier/standard`")
    expect(text).toContain("`thrifty` → `cheap`, `worker` → `standard`")
    expect(text).not.toContain("`tiered` →")
    expect(text).not.toContain("`lost` →")
    expect(text).not.toContain("modeltier/empty")
    expect(text).not.toContain("modeltier/unavailable")
    expect(text).not.toContain("fake/m-b")

    const session = await parentOf(ws)
    ws.writeGlobal("opencode/modeltier.jsonc", '{"tiers":{"fresh":["fake/m-b"]}}')
    ws.writeProject(...agent("worker", "mode: subagent\nmodelTier: fresh"))
    await ws.api("POST", "/api/location/reload")
    expect((await ws.run({ prompt: "show-reloaded-guidance", agent: "build", session })).code).toBe(
      0,
    )
    const [second] = turn(fake, "show-reloaded-guidance")
    const secondBlocks = guidance(second)
    expect(secondBlocks).toHaveLength(2)
    const updated = secondBlocks[1] as string
    expect(updated).toContain("Available tier selectors: `modeltier/fresh`")
    expect(updated).toContain("Configured subagent defaults: `worker` → `fresh`")
    expect(updated).not.toContain("modeltier/standard")
    expect(second?.messages.filter((m) => messageText(m).includes(heading))).toHaveLength(1)
    const history = await ws.api("GET", `/api/session/${session}/message`)
    expect(JSON.stringify(history.data)).not.toContain(heading)
  })

  test("omits guidance when subagent spawning is denied", async () => {
    const { fake, ws } = await fixture({ start: false })
    ws.writeProject(
      ...agent(
        "solo",
        'mode: primary\npermissions:\n  - { action: subagent, resource: "*", effect: deny }',
      ),
    )
    await ws.start()
    expect((await ws.run({ prompt: "no-delegation-guidance", agent: "solo" })).code).toBe(0)
    const [request] = turn(fake, "no-delegation-guidance")
    expect(request).toBeDefined()
    expect(guidance(request)).toHaveLength(1)
  })
})

describe("subagent model precedence (real host)", () => {
  const spawnOne = (fake: FakeProvider, trigger: string, extra: Record<string, unknown>) => {
    fake.toolCalls[trigger] = [
      {
        name: "subagent",
        arguments: { description: "d", background: false, ...extra },
      },
    ]
  }
  const reservationLogs = (ws: Workspace) =>
    ws.logLines().filter((l) => l.event === RESERVATION_MISSING)

  test("an explicit model on the spawn beats the subagent's tier", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 0) }) // the tier would pick m-b
    spawnOne(fake, "SPAWNX", { agent: "worker", prompt: "TOKEN-X", model: "fake/m-d" })
    expect((await ws.run({ prompt: "SPAWNX", agent: "build" })).code).toBe(0)
    expect(childRequests(fake, "TOKEN-X")).toEqual(["m-d"])
    const facts = await childFacts(ws, await parentOf(ws))
    expect(facts["TOKEN-X"]).toEqual({
      agent: "worker",
      sessionModel: "fake/m-d",
      answered: ["m-d"],
    })
    // Normal, not a failure: the explicit-model child is unreserved, logged at info only. Any
    // warn-level occurrence would fail the afterEach invariant.
    expect(reservationLogs(ws).map((l) => l.level)).toEqual(["info"])
  })

  test("a subagent with both model and modelTier uses the tier", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 1) })
    spawnOne(fake, "SPAWND", { agent: "dual", prompt: "TOKEN-D" })
    expect((await ws.run({ prompt: "SPAWND", agent: "build" })).code).toBe(0)
    expect(childRequests(fake, "TOKEN-D")).toEqual(["m-c"]) // pool member, not the declared m-e
    const facts = await childFacts(ws, await parentOf(ws))
    expect(facts["TOKEN-D"]).toEqual({ agent: "dual", sessionModel: "fake/m-c", answered: ["m-c"] })
    expect(reservationLogs(ws)).toEqual([])
  })

  test("an explicit modeltier/standard marker routes a subagent assigned to cheap", async () => {
    const env = await fixture({ seed: seedFor(3, 0) })
    const { fake, ws } = env
    const token = "TOKEN-MARKER"
    spawnOne(fake, "SPAWN-MARKER", { agent: "thrifty", prompt: token, model: "modeltier/standard" })

    const result = await ws.run({ prompt: "SPAWN-MARKER", agent: "build" })
    expect(result.code).toBe(0)
    const seen = childRequests(fake, token)
    expect(seen).toEqual(["m-b"])
    const parent = await parentOf(ws)
    const kids = await children(ws, parent)
    expect(kids).toHaveLength(1)
    const [kid] = kids
    // An explicit model skips the spawn reservation; the first child prompt resolves the marker.
    env.expectedUnreservedMarkerChild = kid.id
    expect(await sessionModel(ws, kid.id)).toBe("fake/m-b")
    const facts = await childFacts(ws, parent)
    expect(facts[token]?.answered).toContain("m-b")
    const picks = selections(ws)
    expect(picks).toHaveLength(1)
    expect(picks[0]).toMatchObject({
      sessionID: kid.id,
      agentID: "thrifty",
      tier: "standard",
      model: "fake/m-b",
      pool: poolIDs,
      source: "marker",
    })
  })

  test("a subagent with neither model nor tier gets a real default model, unreserved", async () => {
    const { fake, ws } = await fixture()
    spawnOne(fake, "SPAWNP", { agent: "plain", prompt: "TOKEN-P" })
    expect((await ws.run({ prompt: "SPAWNP", agent: "build" })).code).toBe(0)
    expect(childRequests(fake, "TOKEN-P")).toEqual(["m-a"])
    const facts = await childFacts(ws, await parentOf(ws))
    expect(facts["TOKEN-P"]).toEqual({
      agent: "plain",
      sessionModel: undefined,
      answered: ["m-a"],
    })
    expect(reservationLogs(ws)).toEqual([]) // no model to adopt, so no reservation lookup
  })

  test("a subagent with an undefined tier warns and uses the default model", async () => {
    const { fake, ws } = await fixture()
    spawnOne(fake, "SPAWNL", { agent: "lost", prompt: "TOKEN-L" })
    expect((await ws.run({ prompt: "SPAWNL", agent: "build" })).code).toBe(0)
    expect(childRequests(fake, "TOKEN-L")).toEqual(["m-a"])
    const facts = await childFacts(ws, await parentOf(ws))
    expect(facts["TOKEN-L"]).toEqual({ agent: "lost", sessionModel: undefined, answered: ["m-a"] })
    expect(await undefinedTierWarned(ws)).toBe(true)
    expect(reservationLogs(ws)).toEqual([])
  })
})

describe("host lifecycle", () => {
  test("an agent added while the host runs is overlaid after agent.updated", async () => {
    const { fake, ws } = await fixture({ seed: seedFor(3, 2) })
    ws.writeProject(...agent("late", "mode: primary\nmodelTier: standard"))
    // File watching is disabled for isolation, so ask the host to reload the location; the plugin
    // must pick the new agent up from the resulting agent.updated event.
    await ws.api("POST", "/api/location/reload")
    let ok = false
    for (let i = 0; i < 20 && !ok; i++) {
      const res = await ws.api("GET", "/api/agent")
      ok = res.data.some((a: any) => a.id === "late")
      if (!ok) await Bun.sleep(250)
    }
    expect(ok).toBe(true)
    const r = await ws.run({ prompt: "late-run", agent: "late" })
    expect(r.code).toBe(0)
    expect(models(turn(fake, "late-run"))).toEqual(["m-d"])
  })

  test("setup and shutdown are clean: no error events across a restart", async () => {
    const { ws } = await fixture()
    await ws.run({ prompt: "x", agent: "tiered" })
    await ws.restart()
    await ws.run({ prompt: "y", agent: "tiered" })
    await ws.stop()
    // Real host behavior: SIGTERM must reach plugin disposal, once per host lifetime.
    expect(ws.hostPids).toHaveLength(2)
    expect(lifecycleProblems(ws)).toEqual([])
    expect(ws.forcedKill).toBe(false)
    const errors = ws.logLines().filter((l) => l.level === "error")
    expect(errors).toEqual([])
  })
})
