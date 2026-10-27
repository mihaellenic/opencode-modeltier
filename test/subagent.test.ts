import { describe, expect, test } from "bun:test"
import { createBindingStore } from "../src/binding"
import type { AgentDecl } from "../src/config/agents"
import { CHILD_PROMPT_PREFIX, createPromptHook } from "../src/hooks/prompt"
import { createReservations, wrapSubagent } from "../src/hooks/subagent"
import type { ModelRef } from "../src/marker"

const key = (parentSessionID = "p", agentID = "worker", promptText = "do it") => ({
  parentSessionID,
  agentID,
  promptText,
})
const res = (tier = "std", pool = ["a/one", "b/two"], agentID = "worker") => ({
  tier,
  pool,
  agentID,
})

function make(
  o: {
    decls?: Record<string, AgentDecl | undefined>
    tiers?: Record<string, string[]>
    unavailable?: string[]
    rng?: () => number
    fail?: Error
    /** Runs inside the spawn, like the child session of the native tool would. */
    inside?: (input: any) => Promise<void>
  } = {},
) {
  const delegated: any[] = []
  const logs: string[] = []
  const tool = {
    async execute(input: any, _context: any) {
      delegated.push(input)
      await o.inside?.(input)
      if (o.fail) throw o.fail
      return { ok: true }
    },
  }
  const reservations = createReservations()
  wrapSubagent(tool, {
    readDecl: async (id) => (o.decls ?? { worker: { tier: "std" } })[id],
    tiers: async () => o.tiers ?? { std: ["a/one", "b/two"], hi: ["c/big", "d/huge"] },
    available: async (m) => !(o.unavailable ?? []).includes(m),
    reservations,
    rng: o.rng ?? (() => 0),
    logger: (_l, e) => {
      logs.push(e)
    },
  })
  return { tool, delegated, reservations, logs }
}
const ctx = (sessionID = "p") => ({ sessionID, signal: new AbortController().signal })

describe("reservations", () => {
  test("take is undefined when empty and consumes a lone entry", () => {
    const r = createReservations()
    expect(r.take(key())).toBeUndefined()
    r.add(key(), res("std", ["a/one"]))
    r.add(key("p", "other"), res("lo", ["c/x"]))
    expect(r.take(key())?.tier).toBe("std")
    expect(r.take(key())).toBeUndefined()
    expect(r.take(key("p", "other"))?.tier).toBe("lo")
  })

  test("take declines when several unknown-model spawns share the key (ambiguous)", () => {
    const r = createReservations()
    r.add(key(), res("std"))
    r.add(key(), res("hi"))
    expect(r.take(key())).toBeUndefined()
    expect(r.size()).toBe(2)
  })

  test("claim holds; release returns it; commit consumes; both idempotent", () => {
    const r = createReservations()
    r.add(key(), res("std"))
    const c = r.claim(key())
    expect(c?.reservation.tier).toBe("std")
    expect(r.claim(key())).toBeUndefined() // held
    c?.release()
    c?.release()
    c?.commit()
    const c2 = r.claim(key())
    expect(c2?.reservation.tier).toBe("std")
    c2?.commit()
    c2?.release()
    expect(r.take(key())).toBeUndefined()
    expect(r.size()).toBe(0)
  })

  test("expired reservations are dropped", () => {
    let now = 0
    const r = createReservations({ ttlMs: 100, now: () => now })
    r.add(key(), res())
    now = 101
    expect(r.take(key())).toBeUndefined()
  })
})

describe("reservation lifecycle edges", () => {
  test("expired entries under other keys are swept without touching those keys", () => {
    let now = 0
    const r = createReservations({ ttlMs: 100, now: () => now })
    for (let i = 0; i < 50; i++) r.add(key("p", "worker", `old${i}`), res())
    now = 101
    r.add(key("p", "worker", "fresh"), res())
    expect(r.size()).toBe(1)
    expect(r.take(key("p", "worker", "fresh"))).toBeDefined()
  })

  test("claim also sweeps other keys", () => {
    let now = 0
    const r = createReservations({ ttlMs: 100, now: () => now })
    r.add(key("p", "worker", "old"), res())
    now = 50
    r.add(key("p", "worker", "mid"), res())
    now = 120
    r.claim(key("p", "worker", "none"))
    expect(r.size()).toBe(1)
  })

  test("release after expiry drops the entry instead of resurrecting it", () => {
    let now = 0
    const r = createReservations({ ttlMs: 100, now: () => now })
    r.add(key(), res())
    const c = r.claim(key())
    now = 101
    c?.release()
    expect(r.size()).toBe(0)
    expect(r.take(key())).toBeUndefined()
  })

  test("commit after expiry stays consumed", () => {
    let now = 0
    const r = createReservations({ ttlMs: 100, now: () => now })
    r.add(key(), res())
    const c = r.claim(key())
    now = 101
    c?.commit()
    c?.release()
    expect(r.size()).toBe(0)
  })

  test("release within ttl restores", () => {
    let now = 0
    const r = createReservations({ ttlMs: 100, now: () => now })
    r.add(key(), res())
    const c = r.claim(key())
    now = 100
    c?.release()
    expect(r.take(key())).toBeDefined()
  })

  test("withdraw during an in-flight claim prevents release from resurrecting a ghost", () => {
    const r = createReservations()
    const withdraw = r.add(key(), res())
    const c = r.claim(key())
    withdraw()
    c?.release()
    expect(r.size()).toBe(0)
    expect(r.take(key())).toBeUndefined()
  })

  test("withdraw after commit without a reported model is a no-op", () => {
    const r = createReservations()
    const withdraw = r.add(key(), res())
    r.claim(key())?.commit()
    withdraw()
    expect(r.size()).toBe(0)
  })
})

describe("ambiguity-safe association", () => {
  const withModel = (model: string, pool = ["a/one", "b/two"], tier = "std") => ({
    ...res(tier, pool),
    model,
  })

  test("a completed spawn whose child consumed an entry never poisons later spawns", () => {
    const r = createReservations()
    const wa = r.add(key(), withModel("a/one"))
    const wb = r.add(key(), withModel("b/two"))
    r.claim(key(), "a/one")?.commit()
    wa() // A completes normally
    expect(r.size()).toBe(1)
    const wc = r.add(key(), withModel("a/one"))
    wc() // C fails: only C's entry goes
    expect(r.size()).toBe(1)
    expect(r.claim(key(), "b/two")?.reservation.model).toBe("b/two")
    wb()
    expect(r.size()).toBe(0)
  })

  test("withdrawing one spawn never deletes a live sibling, whatever the models", () => {
    const r = createReservations()
    const wa = r.add(key(), withModel("a/one"))
    r.add(key(), withModel("b/two"))
    r.add(key(), withModel("b/two"))
    wa() // A fails before any child arrived
    expect(r.size()).toBe(2)
    r.claim(key(), "b/two")?.commit()
    r.claim(key(), "b/two")?.commit()
    expect(r.size()).toBe(0)
  })

  test("child prefers the entry for its own model, so swapped children keep their own", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one"))
    r.add(key(), withModel("b/two"))
    const c = r.claim(key(), "b/two")
    expect(c?.reservation.model).toBe("b/two")
    c?.commit()
    expect(r.claim(key(), "a/one")?.reservation.model).toBe("a/one")
  })

  test("several entries and no entry for the child's model: declined, nothing consumed", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one"))
    r.add(key(), withModel("a/one"))
    expect(r.claim(key(), "b/two")).toBeUndefined()
    expect(r.size()).toBe(2)
  })

  test("a single entry is not claimable by a child known to run on another model", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one"))
    expect(r.claim(key(), "b/two")).toBeUndefined()
    expect(r.claim(key(), "a/one")?.reservation.model).toBe("a/one")
  })

  test("same-model entries with differing tier or pool are ambiguous: declined", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one", ["a/one", "b/two"]))
    r.add(key(), withModel("a/one", ["a/one", "c/three"]))
    expect(r.claim(key(), "a/one")).toBeUndefined()
    const q = createReservations()
    q.add(key(), withModel("a/one"))
    q.add(key(), withModel("a/one", ["a/one", "b/two"], "hi"))
    expect(q.claim(key(), "a/one")).toBeUndefined()
  })

  test("same-model entries with equal tier and pool are interchangeable, FIFO", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one"))
    r.add(key(), withModel("a/one"))
    const c = r.claim(key(), "a/one")
    expect(c).toBeDefined()
    c?.commit()
    expect(r.size()).toBe(1)
  })

  test("a child with unknown model (marker) claims only when exactly one spawn is live", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one"))
    r.add(key(), withModel("a/one"))
    expect(r.claim(key())).toBeUndefined()
    const q = createReservations()
    q.add(key(), withModel("a/one"))
    expect(q.claim(key())?.reservation.model).toBe("a/one")
  })

  test("an in-flight claim counts as a live spawn for the unknown-model rule", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one"))
    r.add(key(), withModel("b/two"))
    const first = r.claim(key(), "a/one")
    expect(r.claim(key())).toBeUndefined()
    first?.release()
    expect(r.size()).toBe(2)
  })

  test("a foreign (explicit model) spawn in flight with the same key makes claims decline", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one"))
    const exit = r.foreign(key())
    expect(r.claim(key(), "a/one")).toBeUndefined()
    expect(r.claim(key())).toBeUndefined()
    expect(r.size()).toBe(1)
    exit()
    exit()
    expect(r.claim(key(), "a/one")).toBeDefined()
  })

  test("a foreign spawn under another key does not interfere", () => {
    const r = createReservations()
    r.add(key(), withModel("a/one"))
    r.foreign(key("p", "worker", "other"))
    expect(r.claim(key(), "a/one")).toBeDefined()
  })

  test("a foreign marker expires by ttl", () => {
    let now = 0
    const r = createReservations({ ttlMs: 100, now: () => now })
    r.foreign(key())
    now = 50
    r.add(key(), withModel("a/one"))
    expect(r.claim(key(), "a/one")).toBeUndefined()
    now = 101
    r.add(key(), withModel("a/one"))
    expect(r.claim(key(), "a/one")).toBeDefined()
  })

  test("withdraw is idempotent and, once consumed, a no-op", () => {
    const r = createReservations()
    const w = r.add(key(), withModel("a/one"))
    const w2 = r.add(key("p", "worker", "z"), withModel("b/two"))
    w()
    w()
    expect(r.size()).toBe(1)
    r.claim(key("p", "worker", "z"), "b/two")?.commit()
    w2()
    expect(r.size()).toBe(0)
  })

  test("released claim keeps its place; later withdraw removes it for good", () => {
    const r = createReservations()
    const wa = r.add(key(), withModel("a/one"))
    r.add(key(), withModel("b/two"))
    const c = r.claim(key(), "a/one")
    wa()
    c?.release()
    expect(r.size()).toBe(1)
    expect(r.claim(key(), "b/two")?.reservation.model).toBe("b/two")
  })
})

describe("wrapSubagent", () => {
  test("missing context sessionID: delegated untouched, nothing reserved, logged", async () => {
    for (const c of [{}, undefined, { sessionID: "" }]) {
      const t = make()
      const input = { agent: "worker", prompt: "do it" }
      await t.tool.execute(input, c)
      expect(t.delegated[0]).toBe(input)
      expect(t.reservations.size()).toBe(0)
      expect(t.logs).toContain("subagent_session_missing")
    }
  })

  test("absent prompt: delegated untouched, nothing reserved, logged", async () => {
    const t = make()
    const input = { agent: "worker" }
    await t.tool.execute(input, ctx())
    expect(t.delegated[0]).toBe(input)
    expect(t.reservations.size()).toBe(0)
    expect(t.logs).toContain("subagent_prompt_missing")
  })

  test("invalid pool member is skipped and logged; all invalid throws", async () => {
    const t = make({ tiers: { std: ["bad", "a/one"] } })
    await t.tool.execute({ agent: "worker", prompt: "do it" }, ctx())
    expect(t.delegated[0].model).toBe("a/one")
    expect(t.logs).toContain("tier_member_invalid")
    const u = make({ tiers: { std: ["bad", "alsobad"] } })
    await expect(u.tool.execute({ agent: "worker", prompt: "do it" }, ctx())).rejects.toThrow(
      /no available model/,
    )
    expect(u.delegated).toHaveLength(0)
    expect(u.reservations.size()).toBe(0)
  })

  test("background spawn is reserved and keeps its flag", async () => {
    const t = make()
    await t.tool.execute({ agent: "worker", prompt: "do it", background: true }, ctx())
    expect(t.delegated[0].background).toBe(true)
    expect(t.reservations.size()).toBe(1)
  })

  test("explicit model untouched", async () => {
    const t = make()
    const input = { agent: "worker", prompt: "x", model: "z/z" }
    await t.tool.execute(input, ctx())
    expect(t.delegated[0]).toBe(input)
    expect(t.reservations.take(key("p", "worker", "x"))).toBeUndefined()
  })

  test("existing child sessionID untouched", async () => {
    const t = make()
    const input = { agent: "worker", prompt: "x", sessionID: "child" }
    await t.tool.execute(input, ctx())
    expect(t.delegated[0]).toBe(input)
    expect(t.reservations.take(key("p", "worker", "x"))).toBeUndefined()
  })

  test("tier agent: pool member delegated and reservation keyed by parent/agent/prompt", async () => {
    const t = make({ rng: () => 0.99 })
    await t.tool.execute({ agent: "worker", prompt: "do it", background: true }, ctx())
    expect(t.delegated[0]).toEqual({
      agent: "worker",
      prompt: "do it",
      background: true,
      model: "b/two",
    })
    const r = t.reservations.take(key())
    expect(r).toMatchObject({ tier: "std", pool: ["a/one", "b/two"], agentID: "worker" })
    expect(r?.pool).toContain(t.delegated[0].model)
  })

  test("concurrent spawns of different tiers keep their own pools", async () => {
    const seen: Record<string, unknown> = {}
    let t!: ReturnType<typeof make>
    const claimInside = (agent: string, prompt: string) => async (input: any) => {
      seen[agent] = {
        model: input.model,
        r: t.reservations.claim(key("p", agent, prompt), input.model),
      }
    }
    t = make({
      decls: { worker: { tier: "std" }, boss: { tier: "hi" } },
      inside: async (input) => {
        await claimInside(input.agent, input.prompt)(input)
      },
    })
    await Promise.all([
      t.tool.execute({ agent: "worker", prompt: "a" }, ctx()),
      t.tool.execute({ agent: "boss", prompt: "b" }, ctx()),
    ])
    const w = seen.worker as any
    const b = seen.boss as any
    expect(w.r.reservation.pool).toEqual(["a/one", "b/two"])
    expect(b.r.reservation.pool).toEqual(["c/big", "d/huge"])
    expect(w.r.reservation.pool).toContain(w.model)
    expect(b.r.reservation.pool).toContain(b.model)
  })

  test("undefined, empty or unknown tier: untouched, nothing reserved", async () => {
    for (const [decls, tiers] of [
      [{ worker: undefined }, undefined],
      [{ worker: {} }, undefined],
      [{ worker: { model: "q/q" } }, undefined],
      [{ worker: { tier: "std" } }, { std: [] }],
      [{ worker: { tier: "nope" } }, undefined],
    ] as const) {
      const t = make({ decls: decls as any, tiers: tiers as any })
      const input = { agent: "worker", prompt: "do it" }
      await t.tool.execute(input, ctx())
      expect(t.delegated[0]).toBe(input)
      expect(t.reservations.take(key())).toBeUndefined()
    }
  })

  test("all members unavailable throws before delegating", async () => {
    const t = make({ unavailable: ["a/one", "b/two"] })
    await expect(t.tool.execute({ agent: "worker", prompt: "do it" }, ctx())).rejects.toThrow(
      /no available model in tier "std"/,
    )
    expect(t.delegated).toHaveLength(0)
    expect(t.reservations.take(key())).toBeUndefined()
  })

  test("unavailable members are never selected", async () => {
    const t = make({ unavailable: ["a/one"], rng: () => 0 })
    await t.tool.execute({ agent: "worker", prompt: "do it" }, ctx())
    expect(t.delegated[0].model).toBe("b/two")
  })

  test("delegate failure does not leak the reservation", async () => {
    const t = make({ fail: new Error("boom") })
    await expect(t.tool.execute({ agent: "worker", prompt: "do it" }, ctx())).rejects.toThrow(
      "boom",
    )
    expect(t.reservations.take(key())).toBeUndefined()
  })

  test("abort after the reservation is added and before a child claims it withdraws it", async () => {
    const delegated: any[] = []
    const reservations = createReservations()
    const ac = new AbortController()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const tool = {
      async execute(input: any, _context?: any) {
        delegated.push(input)
        await gate
        return { ok: true }
      },
    }
    wrapSubagent(tool, {
      readDecl: async () => ({ tier: "std" }),
      tiers: async () => ({ std: ["a/one", "b/two"] }),
      available: async () => true,
      reservations,
      rng: () => 0,
      logger: () => {},
    })
    const p = tool.execute(
      { agent: "worker", prompt: "do it" },
      { sessionID: "p", signal: ac.signal },
    )
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    expect(reservations.size()).toBe(1)
    ac.abort()
    expect(reservations.size()).toBe(0)
    release()
    await p
    expect(reservations.take(key())).toBeUndefined()
  })

  test("abort after a child claimed the reservation (in flight) does not resurrect it", async () => {
    const reservations = createReservations()
    const ac = new AbortController()
    let claim: ReturnType<typeof reservations.claim>
    const tool = {
      async execute(_input?: any, _context?: any) {
        claim = reservations.claim(key())
        await new Promise((r) => setTimeout(r, 0))
        return { ok: true }
      },
    }
    wrapSubagent(tool, {
      readDecl: async () => ({ tier: "std" }),
      tiers: async () => ({ std: ["a/one"] }),
      available: async () => true,
      reservations,
      rng: () => 0,
      logger: () => {},
    })
    const p = tool.execute(
      { agent: "worker", prompt: "do it" } as any,
      { sessionID: "p", signal: ac.signal } as any,
    )
    await new Promise((r) => setTimeout(r, 0))
    ac.abort()
    claim!.release()
    await p
    expect(reservations.size()).toBe(0)
  })

  test("concurrent identical spawns: first fails after its entry was claimed by the other's child", async () => {
    const reservations = createReservations()
    const models = ["a/one", "b/two"]
    let n = 0
    const gates: (() => void)[] = []
    const tool = {
      async execute(input: any, _context?: any) {
        const i = n++
        await new Promise<void>((r) => gates.push(r))
        if (i === 0) throw new Error("boom")
        return input
      },
    }
    let k = 0
    wrapSubagent(tool, {
      readDecl: async () => ({ tier: "std" }),
      tiers: async () => ({ std: models }),
      available: async () => true,
      reservations,
      rng: () => (k++ === 0 ? 0 : 0.99), // spawn A -> a/one, spawn B -> b/two
      logger: () => {},
    })
    const run = () => tool.execute({ agent: "worker", prompt: "do it" }, ctx())
    const a = run().catch((e) => e)
    await new Promise((r) => setTimeout(r, 0))
    const b = run()
    await new Promise((r) => setTimeout(r, 0))
    expect(reservations.size()).toBe(2)
    reservations.claim(key(), "b/two")?.commit() // B's child takes its own entry
    gates[0]?.() // A fails
    expect((await a).message).toBe("boom")
    expect(reservations.size()).toBe(0)
    gates[1]?.()
    await b
    expect(reservations.size()).toBe(0)
  })

  test("a spawn that completes without any child claim leaves nothing behind", async () => {
    const t = make()
    await t.tool.execute({ agent: "worker", prompt: "do it" }, ctx())
    expect(t.reservations.size()).toBe(0)
  })

  test("unreserved delegations register a foreign marker only while in flight", async () => {
    const reservations = createReservations()
    const seen: (boolean | undefined)[] = []
    const tool = {
      async execute(_i?: any, _c?: any) {
        reservations.add(key(), { tier: "std", pool: ["a/one"], agentID: "worker", model: "a/one" })
        seen.push(!!reservations.claim(key(), "a/one"))
        return {}
      },
    }
    wrapSubagent(tool, {
      readDecl: async () => ({ model: "q/q" }),
      tiers: async () => ({ std: ["a/one"] }),
      available: async () => true,
      reservations,
      rng: () => 0,
      logger: () => {},
    })
    await tool.execute({ agent: "worker", prompt: "do it" }, ctx())
    expect(seen).toEqual([false]) // explicit-model-agent child ambiguity: declined
    await tool.execute({ agent: "worker", prompt: "do it", model: "z/z" }, ctx())
    expect(seen).toEqual([false, false])
    // both leftover entries (added by the fake child) are claimable: the markers are gone
    expect(reservations.claim(key(), "a/one")).toBeDefined()
  })

  test("foreign marker is also dropped on abort and on failure", async () => {
    const reservations = createReservations()
    const ac = new AbortController()
    let fail = false
    const tool = {
      async execute(_i?: any, _c?: any) {
        if (fail) throw new Error("boom")
        await new Promise((r) => setTimeout(r, 5))
        return {}
      },
    }
    wrapSubagent(tool, {
      readDecl: async () => undefined,
      tiers: async () => ({}),
      available: async () => true,
      reservations,
      rng: () => 0,
      logger: () => {},
    })
    const add = () =>
      reservations.add(key(), { tier: "std", pool: ["a/one"], agentID: "worker", model: "a/one" })
    const p = tool.execute(
      { agent: "worker", prompt: "do it" },
      { sessionID: "p", signal: ac.signal },
    )
    await new Promise((r) => setTimeout(r, 0))
    add()
    expect(reservations.claim(key(), "a/one")).toBeUndefined()
    ac.abort()
    expect(reservations.claim(key(), "a/one")).toBeDefined()
    await p
    fail = true
    await expect(tool.execute({ agent: "worker", prompt: "do it" }, ctx())).rejects.toThrow("boom")
    add()
    expect(reservations.claim(key(), "a/one")).toBeDefined()
  })

  test("already aborted signal throws before reserving or delegating", async () => {
    const t = make()
    const ac = new AbortController()
    ac.abort()
    await expect(
      t.tool.execute({ agent: "worker", prompt: "do it" }, { sessionID: "p", signal: ac.signal }),
    ).rejects.toThrow()
    expect(t.delegated).toHaveLength(0)
    expect(t.reservations.take(key())).toBeUndefined()
  })
})

describe("wrapper + prompt hook protocol", () => {
  /** Child sessions run INSIDE the spawn (the native tool awaits its child). */
  function world(
    o: {
      childModel?: (delegated: string) => ModelRef
      childPrompt?: string
      hold?: (input: any) => Promise<void> | undefined
    } = {},
  ) {
    const storage = new Map<string, unknown>()
    const store = createBindingStore({
      async get(k: string) {
        return storage.get(k)
      },
      async set(k: string, v: never) {
        storage.set(k, v)
      },
    })
    const sessions: Record<string, any> = {}
    const switches: ModelRef[] = []
    let reservations!: ReturnType<typeof createReservations>
    const hookRef: { run?: ReturnType<typeof createPromptHook> } = {}
    let n = 0
    const children: string[] = []
    const parse = (m: string): ModelRef => {
      const [providerID, id] = m.split("/") as [string, string]
      return { providerID, id }
    }
    const t = make({
      rng: () => 0.99,
      inside: async (input) => {
        await o.hold?.(input)
        const c = `c${++n}`
        children.push(c)
        sessions[c] = {
          parentID: "p",
          agent: input.agent,
          model: o.childModel ? o.childModel(input.model) : parse(input.model),
        }
        await hookRef.run?.({
          sessionID: c,
          prompt: { text: CHILD_PROMPT_PREFIX + (o.childPrompt ?? input.prompt) },
        })
      },
    })
    reservations = t.reservations
    hookRef.run = createPromptHook({
      session: {
        async get({ sessionID }) {
          return sessions[sessionID]
        },
        async switchModel(a) {
          switches.push(a.model)
          sessions[a.sessionID].model = a.model
        },
      },
      store,
      tiers: async () => ({ std: ["a/one", "b/two"] }),
      markers: () => new Map([["a/tier-std", "std"]]),
      available: async () => true,
      claimReservation: (k, m) => reservations.claim(k, m),
      rng: () => 0,
      logger: () => {},
    })
    return { t, store, sessions, switches, children }
  }
  const spawn = (w: ReturnType<typeof world>, prompt = "do it") =>
    w.t.tool.execute({ agent: "worker", prompt }, ctx("p"))

  test("child on the reserved model gets tier binding; nothing is left behind", async () => {
    const w = world()
    await spawn(w)
    expect(await w.store.get("c1")).toMatchObject({
      mode: "tier",
      tier: "std",
      current: "b/two",
      pool: ["a/one", "b/two"],
    })
    expect(w.t.reservations.size()).toBe(0)
  })

  test("child on a model outside the reservation pool is adopted fixed; the spawn still cleans up", async () => {
    const w = world({ childModel: () => ({ providerID: "z", id: "other" }) })
    await spawn(w)
    expect(await w.store.get("c1")).toMatchObject({ mode: "fixed", model: "z/other" })
    expect(w.t.reservations.size()).toBe(0)
  })

  test("marker child (identity unobservable) uses the lone reserved selection, not a reroll", async () => {
    const w = world({ childModel: () => ({ providerID: "a", id: "tier-std" }) })
    await spawn(w)
    expect(w.switches).toEqual([{ providerID: "b", id: "two" }])
    expect(await w.store.get("c1")).toMatchObject({ tier: "std", current: "b/two" })
    expect(w.t.reservations.size()).toBe(0)
  })

  test("marker child with a foreign spawn of the same key in flight declines the reservation", async () => {
    const w = world({ childModel: () => ({ providerID: "a", id: "tier-std" }) })
    const exit = w.t.reservations.foreign(key())
    await spawn(w)
    // fresh resolution from the tier file (rng 0 -> first member), not the reserved b/two
    expect(await w.store.get("c1")).toMatchObject({ tier: "std", current: "a/one" })
    exit()
  })

  test("explicit-model child with the same key never receives a tier binding", async () => {
    let open!: () => void
    const gate = new Promise<void>((r) => {
      open = r
    })
    let held = false
    const w = world({
      hold: () => {
        if (held) return undefined
        held = true
        return gate
      },
    })
    // Tier spawn (rng 0.99 -> b/two) is pending while an explicit spawn on b/two runs its child.
    const tier = spawn(w)
    await new Promise((r) => setTimeout(r, 0))
    expect(w.t.reservations.size()).toBe(1)
    await w.t.tool.execute({ agent: "worker", prompt: "do it", model: "b/two" }, ctx("p"))
    expect(await w.store.get("c1")).toMatchObject({ mode: "fixed", model: "b/two" })
    expect(w.t.reservations.size()).toBe(1) // the tier spawn's entry is intact
    open()
    await tier
  })

  test("two identical spawns each bind their own child", async () => {
    const w = world()
    await spawn(w)
    await spawn(w)
    for (const c of ["c1", "c2"]) {
      expect(await w.store.get(c)).toMatchObject({ mode: "tier", tier: "std" })
    }
    expect(w.t.reservations.size()).toBe(0)
  })
})

describe("round 5", () => {
  test("lone reservation declines a known child model different from the chosen model", () => {
    const r = createReservations()
    r.add(key(), { ...res("std", ["a/one", "b/two"]), model: "a/one" })
    expect(r.claim(key(), "b/two")).toBeUndefined()
    expect(r.take(key(), "b/two")).toBeUndefined()
    expect(r.size()).toBe(1)
    expect(r.claim(key(), "a/one")).toBeDefined() // matching model still claims
  })

  test("lone reservation with unknown child model (marker) or unknown chosen model still claims", () => {
    const r = createReservations()
    r.add(key(), { ...res(), model: "a/one" })
    const c = r.claim(key())
    expect(c).toBeDefined()
    c?.release()
    const r2 = createReservations()
    r2.add(key(), res())
    expect(r2.claim(key(), "b/two")).toBeDefined()
  })

  test("wrapSubagent is idempotent: double wrap neither double-reserves nor self-conflicts", async () => {
    const delegated: any[] = []
    const reservations = createReservations()
    const tool = {
      async execute(input: any, _c: any) {
        delegated.push(input)
        return {}
      },
    }
    const deps = {
      readDecl: async () => ({ tier: "std" }) as AgentDecl,
      tiers: async () => ({ std: ["a/one", "b/two"] }),
      available: async () => true,
      reservations,
      rng: () => 0,
      logger: () => {},
    }
    wrapSubagent(tool, deps)
    const first = tool.execute
    wrapSubagent(tool, deps)
    expect(tool.execute).toBe(first)
    // a copy of the wrapped execute on a fresh tool object is also recognised
    const copy = { execute: tool.execute }
    wrapSubagent(copy, deps)
    expect(copy.execute).toBe(first)
    let seen = -1
    const probe = {
      async execute(_i: any, _c: any) {
        seen = reservations.size()
        return {}
      },
    }
    wrapSubagent(probe, deps)
    wrapSubagent(probe, deps)
    await probe.execute({ agent: "worker", prompt: "do it" }, ctx())
    expect(seen).toBe(1)
    expect(reservations.claim(key())).toBeUndefined() // nothing left behind
    await tool.execute({ agent: "worker", prompt: "do it" }, ctx())
    expect(delegated).toHaveLength(1)
    expect(delegated[0].model).toBe("a/one")
  })

  test("foreground tier spawn finishing unclaimed warns once", async () => {
    const t = make()
    await t.tool.execute({ agent: "worker", prompt: "do it" }, ctx())
    expect(t.logs.filter((e) => e === "subagent_reservation_unclaimed")).toHaveLength(1)
  })

  test("claimed foreground spawn does not warn; failed spawn does not warn", async () => {
    const claimed = make({
      inside: async () => {
        claimed.reservations.take(key(), "a/one")
      },
    })
    await claimed.tool.execute({ agent: "worker", prompt: "do it" }, ctx())
    expect(claimed.logs).not.toContain("subagent_reservation_unclaimed")
    const failed = make({ fail: new Error("boom") })
    await failed.tool.execute({ agent: "worker", prompt: "do it" }, ctx()).catch(() => {})
    expect(failed.logs).not.toContain("subagent_reservation_unclaimed")
  })

  test("background spawn warns once only when its reservation expires unclaimed", async () => {
    let t = 0
    const logs: string[] = []
    const reservations = createReservations({ ttlMs: 100, now: () => t })
    const tool = { execute: async (_i: any, _c: any) => ({}) }
    wrapSubagent(tool, {
      readDecl: async () => ({ tier: "std" }) as AgentDecl,
      tiers: async () => ({ std: ["a/one"] }),
      available: async () => true,
      reservations,
      rng: () => 0,
      logger: (_l, e) => {
        logs.push(e)
      },
    })
    await tool.execute({ agent: "worker", prompt: "do it", background: true }, ctx())
    expect(logs).not.toContain("subagent_reservation_unclaimed")
    t = 500
    expect(reservations.size()).toBe(0)
    expect(reservations.size()).toBe(0)
    expect(logs.filter((e) => e === "subagent_reservation_unclaimed")).toHaveLength(1)
  })

  test("background spawn claimed by its child never warns", async () => {
    let t = 0
    const logs: string[] = []
    const reservations = createReservations({ ttlMs: 100, now: () => t })
    const tool = { execute: async (_i: any, _c: any) => ({}) }
    wrapSubagent(tool, {
      readDecl: async () => ({ tier: "std" }) as AgentDecl,
      tiers: async () => ({ std: ["a/one"] }),
      available: async () => true,
      reservations,
      rng: () => 0,
      logger: (_l, e) => {
        logs.push(e)
      },
    })
    await tool.execute({ agent: "worker", prompt: "do it", background: true }, ctx())
    reservations.take(key(), "a/one")
    t = 500
    expect(reservations.size()).toBe(0)
    expect(logs).not.toContain("subagent_reservation_unclaimed")
  })

  test("foreign passthrough is protected on every path with a determinable key", async () => {
    const cases: [string, any, AgentDecl | undefined, Record<string, string[]>][] = [
      ["explicit-model agent", { agent: "worker", prompt: "do it" }, { model: "q/q" }, {}],
      ["no decl", { agent: "worker", prompt: "do it" }, undefined, {}],
      ["empty pool", { agent: "worker", prompt: "do it" }, { tier: "std" }, { std: [] }],
      ["unknown tier", { agent: "worker", prompt: "do it" }, { tier: "zz" }, {}],
      ["explicit input model", { agent: "worker", prompt: "do it", model: "z/z" }, undefined, {}],
      ["resumed session", { agent: "worker", prompt: "do it", sessionID: "s" }, undefined, {}],
    ]
    for (const [name, input, decl, tiers] of cases) {
      const reservations = createReservations()
      let during: boolean | undefined
      const tool = {
        async execute(_i: any, _c: any) {
          reservations.add(key(), {
            tier: "std",
            pool: ["a/one"],
            agentID: "worker",
            model: "a/one",
          })
          during = !!reservations.claim(key(), "a/one")
          return {}
        },
      }
      wrapSubagent(tool, {
        readDecl: async () => decl,
        tiers: async () => tiers,
        available: async () => true,
        reservations,
        rng: () => 0,
        logger: () => {},
      })
      await tool.execute(input, ctx())
      expect([name, during]).toEqual([name, false])
    }
  })

  describe("background foreign protection", () => {
    const wrapBg = (decl: AgentDecl | undefined, o: { fail?: boolean } = {}) => {
      let t = 0
      const reservations = createReservations({ ttlMs: 100, now: () => t })
      const tool = {
        async execute(_i: any, _c: any) {
          if (o.fail) throw new Error("boom")
          return {}
        },
      }
      wrapSubagent(tool, {
        readDecl: async () => decl,
        tiers: async () => ({}),
        available: async () => true,
        reservations,
        rng: () => 0,
        logger: () => {},
      })
      const tierSpawnClaim = () => {
        reservations.add(key(), { tier: "std", pool: ["a/one"], agentID: "worker", model: "a/one" })
        return !!reservations.claim(key(), "a/one")
      }
      return { tool, tierSpawnClaim, advance: (ms: number) => (t += ms) }
    }

    test("background explicit-model spawn stays foreign after it returns, until ttl", async () => {
      const w = wrapBg(undefined)
      await w.tool.execute(
        { agent: "worker", prompt: "do it", model: "z/z", background: true },
        ctx(),
      )
      expect(w.tierSpawnClaim()).toBe(false)
      w.advance(101)
      expect(w.tierSpawnClaim()).toBe(true)
    })

    test("background passthrough without a tier keeps protection on the other passthrough paths", async () => {
      for (const decl of [{ model: "q/q" }, undefined, { tier: "zz" }]) {
        const w = wrapBg(decl)
        await w.tool.execute({ agent: "worker", prompt: "do it", background: true }, ctx())
        expect(w.tierSpawnClaim()).toBe(false)
      }
    })

    test("foreground passthrough still exits on return", async () => {
      const w = wrapBg(undefined)
      await w.tool.execute({ agent: "worker", prompt: "do it", model: "z/z" }, ctx())
      expect(w.tierSpawnClaim()).toBe(true)
    })

    test("failed background passthrough drops protection", async () => {
      const w = wrapBg(undefined, { fail: true })
      await w.tool
        .execute({ agent: "worker", prompt: "do it", model: "z/z", background: true }, ctx())
        .catch(() => {})
      expect(w.tierSpawnClaim()).toBe(true)
    })
  })
})
