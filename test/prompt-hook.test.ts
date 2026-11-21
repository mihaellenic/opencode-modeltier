import { describe, expect, test } from "bun:test"
import { type Binding, type BindingStore, createBindingStore } from "../src/binding"
import {
  CHILD_PROMPT_PREFIX,
  createContextGuard,
  createPromptHook,
  createTitleGuard,
  type PromptDeps,
} from "../src/hooks/prompt"
import { createSessionSerial } from "../src/hooks/serial"
import type { ModelRef } from "../src/marker"

type Sess = { model?: ModelRef; parentID?: string; agent?: string }

function setup(
  o: {
    sessions?: Record<string, Sess>
    tiers?: Record<string, string[]>
    unavailable?: string[]
    reservation?: { tier: string; pool: string[]; agentID: string }
    knownReal?: (m: ModelRef) => boolean
    agentMarker?: (agentID: string) => Promise<ModelRef | undefined>
    storage?: Map<string, unknown>
    failSet?: boolean
    /** Fail writes to keys starting with this prefix (e.g. "binding:"). */
    failKey?: string
    /** Reject host model switches (read at call time, so tests may toggle it). */
    failSwitch?: boolean
  } = {},
) {
  const calls: string[] = []
  /** Writes, switches and selection logs in order (calls omits logs). */
  const seq: string[] = []
  const storage = o.storage ?? new Map<string, unknown>()
  const raw = {
    async get(k: string) {
      return storage.get(k)
    },
    async set(k: string, v: never) {
      if (o.failSet || (o.failKey && k.startsWith(o.failKey))) throw new Error("disk full")
      const label = `set:${k.split(":")[0]}`
      calls.push(label)
      seq.push(label)
      storage.set(k, v)
    },
  }
  const store: BindingStore = createBindingStore(raw)
  const sessions: Record<string, Sess> = o.sessions ?? {}
  const state = { tiers: o.tiers ?? { std: ["a/one", "b/two", "c/three"] }, rngValue: 0 }
  const switches: { sessionID: string; model: ModelRef }[] = []
  const logs: string[] = []
  const levels: Record<string, string> = {}
  const claimArgs: unknown[] = []
  const claimModels: (string | undefined)[] = []
  const claimState = { committed: 0, released: 0 }
  const events: { level: string; event: string; data: Record<string, unknown> }[] = []
  const deps: PromptDeps = {
    session: {
      async get({ sessionID }) {
        const s = sessions[sessionID]
        if (!s) throw new Error("no session")
        return s
      },
      async switchModel(a) {
        calls.push("switch")
        seq.push("switch")
        if (o.failSwitch) throw new Error("host refused switch")
        switches.push(a)
        const s = sessions[a.sessionID]
        if (s) s.model = a.model
      },
    },
    store,
    tiers: async () => state.tiers,
    markers: () => new Map([["modeltier/std", "std"]]),
    available: async (m) => !(o.unavailable ?? []).includes(m),
    claimReservation: (k, m) => {
      claimArgs.push(k)
      claimModels.push(m)
      const r = o.reservation
      o.reservation = undefined
      if (!r) return undefined
      return {
        reservation: r,
        commit: () => {
          claimState.committed++
        },
        release: () => {
          claimState.released++
          o.reservation = r
        },
      }
    },
    knownReal: o.knownReal,
    agentMarker: o.agentMarker,
    rng: () => state.rngValue,
    logger: (l, e, data) => {
      logs.push(e)
      levels[e] = l
      events.push({ level: l, event: e, data: data ?? {} })
      if (e === "selection") seq.push("selection")
    },
  }
  return {
    levels,
    hook: createPromptHook(deps),
    store,
    sessions,
    state,
    switches,
    calls,
    seq,
    logs,
    events,
    storage,
    deps,
    claimArgs,
    claimModels,
    claimState,
  }
}
const ev = (sessionID: string, text = "hi") => ({ sessionID, prompt: { text } })
const marker = { providerID: "modeltier", id: "std" }
const selections = (t: ReturnType<typeof setup>) =>
  t.events.filter((e) => e.event === "selection").map((e) => e.data)

describe("prompt hook", () => {
  test("marker -> binding stored before one switch to a pool member", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    expect(t.switches).toEqual([{ sessionID: "s", model: { providerID: "a", id: "one" } }])
    expect(t.calls.indexOf("set:binding")).toBeGreaterThanOrEqual(0)
    expect(t.calls.indexOf("set:managed")).toBeLessThan(t.calls.indexOf("switch"))
    expect(t.calls.indexOf("set:binding")).toBeLessThan(t.calls.indexOf("switch"))
    const b = await t.store.get("s")
    expect(b).toMatchObject({ mode: "tier", tier: "std", current: "a/one", tried: [] })
  })

  test("sticky: second prompt does not switch or reroll", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    t.state.rngValue = 0.9
    await t.hook(ev("s"))
    expect(t.switches).toHaveLength(1)
    expect((await t.store.get("s"))?.mode === "tier" && (await t.store.get("s"))).toMatchObject({
      current: "a/one",
    })
  })

  test("tier edit: existing binding keeps snapshot, new session uses new pool", async () => {
    const t = setup({ sessions: { s: { model: marker }, n: { model: marker } } })
    await t.hook(ev("s"))
    t.state.tiers = { std: ["z/only"] }
    await t.hook(ev("s"))
    await t.hook(ev("n"))
    expect(await t.store.get("s")).toMatchObject({ pool: ["a/one", "b/two", "c/three"] })
    expect(await t.store.get("n")).toMatchObject({ pool: ["z/only"], current: "z/only" })
  })

  test("unavailable members are skipped and logged", async () => {
    const t = setup({ sessions: { s: { model: marker } }, unavailable: ["a/one", "b/two"] })
    await t.hook(ev("s"))
    expect(t.switches[0]?.model).toEqual({ providerID: "c", id: "three" })
    expect(t.logs).toContain("tier_member_unavailable")
  })

  test("all unavailable throws and never switches or stores", async () => {
    const t = setup({
      sessions: { s: { model: marker } },
      unavailable: ["a/one", "b/two", "c/three"],
    })
    await expect(t.hook(ev("s"))).rejects.toThrow('ModelTier: no available model in tier "std"')
    expect(t.switches).toHaveLength(0)
    expect(await t.store.get("s")).toBeUndefined()
  })

  test("unknown tier throws without switching", async () => {
    const t = setup({ sessions: { s: { model: marker } }, tiers: {} })
    await expect(t.hook(ev("s"))).rejects.toThrow('no available model in tier "std"')
    expect(t.switches).toHaveLength(0)
  })

  test("manual concrete switch becomes fixed manual-override", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    t.sessions.s = { model: { providerID: "x", id: "mine" } }
    await t.hook(ev("s"))
    expect(await t.store.get("s")).toMatchObject({
      mode: "fixed",
      model: "x/mine",
      reason: "manual-override",
    })
    expect(t.switches).toHaveLength(1)
  })

  test("unbound concrete session is adopted without a switch", async () => {
    const t = setup({ sessions: { s: { model: { providerID: "x", id: "mine" } } } })
    await t.hook(ev("s"))
    expect(await t.store.get("s")).toMatchObject({ mode: "fixed", reason: "adopted-unbound" })
    expect(t.switches).toHaveLength(0)
  })

  test("managed session with deleted binding fails closed", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    t.storage.delete("binding:s")
    t.sessions.s = { model: marker }
    await expect(t.hook(ev("s"))).rejects.toThrow("binding was lost")
    t.sessions.s = { model: { providerID: "x", id: "mine" } }
    await expect(t.hook(ev("s"))).rejects.toThrow("binding was lost")
    expect(t.switches).toHaveLength(1)
  })

  test("stale marker with tier binding restores current", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    t.sessions.s = { model: marker }
    await t.hook(ev("s"))
    expect(t.switches).toHaveLength(2)
    expect(t.switches[1]?.model).toEqual({ providerID: "a", id: "one" })
  })

  test("unregistered modeltier model is never adopted, even if knownReal claims it is real", async () => {
    const stale = { providerID: "modeltier", id: "old" }
    const t = setup({ sessions: { s: { model: stale } } })
    await expect(t.hook(ev("s"))).rejects.toThrow("stale tier marker")
    expect(await t.store.get("s")).toBeUndefined()
    const r = setup({ sessions: { s: { model: stale } }, knownReal: () => true })
    await expect(r.hook(ev("s"))).rejects.toThrow("stale tier marker")
    expect(await r.store.get("s")).toBeUndefined()
  })

  test("tier-* id under a real provider is adopted as a concrete model", async () => {
    const t = setup({ sessions: { s: { model: { providerID: "q", id: "tier-old" } } } })
    await t.hook(ev("s"))
    expect(await t.store.get("s")).toMatchObject({ mode: "fixed", model: "q/tier-old" })
  })

  test("no-tier session with no model is untouched", async () => {
    const t = setup({ sessions: { s: {} } })
    await t.hook(ev("s"))
    expect(t.calls).toEqual([])
  })

  test("keep clears tried", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    const b = (await t.store.get("s")) as Extract<Binding, { mode: "tier" }>
    await t.store.put({ ...b, tried: ["b/two"] })
    await t.hook(ev("s"))
    expect(await t.store.get("s")).toMatchObject({ tried: [] })
  })

  test("child with reservation gets tier binding with current = session model", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } } },
      reservation: { tier: "std", pool: ["a/one", "b/two"], agentID: "rev" },
    })
    await t.hook(ev("c"))
    expect(await t.store.get("c")).toMatchObject({
      mode: "tier",
      tier: "std",
      pool: ["a/one", "b/two"],
      current: "b/two",
    })
    expect(t.switches).toHaveLength(0)
  })

  test("reservation lookup receives actual args with native child prefix stripped", async () => {
    const t = setup({
      sessions: {
        c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } },
      },
      reservation: { tier: "std", pool: ["a/one", "b/two"], agentID: "rev" },
    })
    await t.hook(ev("c", `${CHILD_PROMPT_PREFIX}do the review`))
    expect(CHILD_PROMPT_PREFIX).toBe("You are a subagent spawned by another session.\n")
    expect(t.claimArgs).toEqual([
      { parentSessionID: "p", agentID: "rev", promptText: "do the review" },
    ])
    expect(t.claimModels).toEqual(["b/two"]) // the child's actual model disambiguates
    expect(t.claimState).toEqual({ committed: 1, released: 0 })
  })

  test("unprefixed child prompt is passed through unchanged", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } } },
    })
    await t.hook(ev("c", "plain"))
    expect(t.claimArgs).toEqual([{ parentSessionID: "p", agentID: "rev", promptText: "plain" }])
  })

  test("child with no matching reservation logs a diagnostic (adopt and marker paths)", async () => {
    const a = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } } },
    })
    await a.hook(ev("c"))
    expect(a.logs).toContain("child_reservation_missing")
    expect(a.levels.child_reservation_missing).toBe("info")
    const m = setup({ sessions: { c: { parentID: "p", agent: "rev", model: marker } } })
    await m.hook(ev("c"))
    expect(m.logs).toContain("child_reservation_missing")
    expect(m.levels.child_reservation_missing).toBe("warn")
  })

  test("top-level session never logs a missing reservation", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    expect(t.logs).not.toContain("child_reservation_missing")
  })

  test("child on a model outside the reserved pool logs mismatch, releases, adopts fixed", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "z", id: "other" } } },
      reservation: { tier: "std", pool: ["a/one", "b/two"], agentID: "rev" },
    })
    await t.hook(ev("c"))
    expect(t.logs).toContain("reservation_model_outside_pool")
    expect(t.claimState).toEqual({ committed: 0, released: 1 })
    expect(await t.store.get("c")).toMatchObject({ mode: "fixed", model: "z/other" })
  })

  test("failed binding write releases the reservation (no leak, no loss)", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } } },
      reservation: { tier: "std", pool: ["a/one", "b/two"], agentID: "rev" },
      failSet: true,
    })
    await expect(t.hook(ev("c"))).rejects.toThrow("disk full")
    expect(t.claimState).toEqual({ committed: 0, released: 1 })
  })

  test("adopt path: managed-first partial write consumes the reservation", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } } },
      reservation: { tier: "std", pool: ["a/one", "b/two"], agentID: "rev" },
      failKey: "binding:",
    })
    await expect(t.hook(ev("c"))).rejects.toThrow("disk full")
    expect(await t.store.isManaged("c")).toBe(true)
    expect(t.claimState).toEqual({ committed: 1, released: 0 })
  })

  test("marker path: managed-first partial write consumes the reservation", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: marker } },
      reservation: { tier: "std", pool: ["a/one"], agentID: "rev" },
      failKey: "binding:",
    })
    await expect(t.hook(ev("c"))).rejects.toThrow("disk full")
    expect(t.claimState).toEqual({ committed: 1, released: 0 })
    expect(t.switches).toHaveLength(0)
  })

  test("marker path: nothing written releases the reservation", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: marker } },
      reservation: { tier: "std", pool: ["a/one"], agentID: "rev" },
      failSet: true,
    })
    await expect(t.hook(ev("c"))).rejects.toThrow("disk full")
    expect(t.claimState).toEqual({ committed: 0, released: 1 })
  })

  test("marker path: switch failure after durable binding keeps reservation consumed", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: marker } },
      reservation: { tier: "std", pool: ["a/one"], agentID: "rev" },
    })
    t.deps.session.switchModel = async () => {
      throw new Error("switch boom")
    }
    await expect(t.hook(ev("c"))).rejects.toThrow("switch boom")
    expect(await t.store.get("c")).toMatchObject({ mode: "tier", tier: "std" })
    expect(t.claimState).toEqual({ committed: 1, released: 0 })
  })

  test("adopt path: unverifiable storage after failed put consumes the reservation", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } } },
      reservation: { tier: "std", pool: ["a/one", "b/two"], agentID: "rev" },
      failSet: true,
    })
    const get = t.store.get.bind(t.store)
    let n = 0
    t.store.get = async (id) => {
      if (n++ > 0) throw new Error("read fail")
      return get(id)
    }
    await expect(t.hook(ev("c"))).rejects.toThrow("disk full")
    expect(t.claimState).toEqual({ committed: 1, released: 0 })
  })

  test("marker child consumes its reservation and still resolves via the marker", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: marker } },
      reservation: { tier: "std", pool: ["a/one"], agentID: "rev" },
    })
    await t.hook(ev("c"))
    expect(t.claimArgs).toHaveLength(1)
    expect(t.claimState).toEqual({ committed: 1, released: 0 })
    expect(await t.store.get("c")).toMatchObject({ mode: "tier", tier: "std" })
    expect(t.switches).toHaveLength(1)
  })

  test("marker child with failed resolution releases the reservation", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: marker } },
      reservation: { tier: "std", pool: ["a/one"], agentID: "rev" },
      unavailable: ["a/one", "b/two", "c/three"],
    })
    await expect(t.hook(ev("c"))).rejects.toThrow("no available model")
    expect(t.claimState).toEqual({ committed: 0, released: 1 })
  })

  test("no claim for sessions without parent or agent, or with an existing binding", async () => {
    const t = setup({
      sessions: {
        a: { agent: "rev", model: { providerID: "b", id: "two" } },
        b: { parentID: "p", model: { providerID: "b", id: "two" } },
      },
    })
    await t.hook(ev("a"))
    await t.hook(ev("b"))
    await t.hook(ev("a"))
    expect(t.claimArgs).toEqual([])
  })

  test("invalid model refs are filtered before random selection", async () => {
    const t = setup({
      sessions: { s: { model: marker } },
      tiers: { std: ["bad", "/x", "y/", "a/one"] },
    })
    await t.hook(ev("s"))
    expect(t.switches[0]?.model).toEqual({ providerID: "a", id: "one" })
    expect(await t.store.get("s")).toMatchObject({ current: "a/one" })
    expect(t.logs).toContain("tier_member_invalid")
  })

  test("all-invalid pool throws without storing or switching", async () => {
    const t = setup({ sessions: { s: { model: marker } }, tiers: { std: ["bad"] } })
    await expect(t.hook(ev("s"))).rejects.toThrow("no available model")
    expect(t.switches).toHaveLength(0)
    expect(await t.store.get("s")).toBeUndefined()
  })

  test("partial write (managed flag only) fails closed, never rerolls", async () => {
    const t = setup({ sessions: { s: { model: marker } }, failKey: "binding:" })
    await expect(t.hook(ev("s"))).rejects.toThrow("disk full")
    expect(t.switches).toHaveLength(0)
    expect(t.storage.has("managed:s")).toBe(true)
    // Storage recovers; the session must not be silently re-resolved.
    const t2 = setup({ sessions: { s: { model: marker } }, storage: t.storage })
    await expect(t2.hook(ev("s"))).rejects.toThrow("binding was lost")
    expect(t2.switches).toHaveLength(0)
  })

  test("marker resolution writes managed exactly once, before binding and switch", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    expect(t.calls).toEqual(["set:managed", "set:binding", "switch"])
  })

  test("existing binding is retained when the session model later changes to another marker", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    t.sessions.s = { model: marker }
    await t.hook(ev("s"))
    expect(await t.store.get("s")).toMatchObject({ mode: "tier", tier: "std", current: "a/one" })
  })

  test("child without reservation is adopted", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } } },
    })
    await t.hook(ev("c"))
    expect(await t.store.get("c")).toMatchObject({ mode: "fixed", reason: "adopted-unbound" })
  })

  test("storage failure fails closed before switching", async () => {
    const t = setup({ sessions: { s: { model: marker } }, failSet: true })
    await expect(t.hook(ev("s"))).rejects.toThrow("disk full")
    expect(t.switches).toHaveLength(0)
  })

  test("concurrent prompts on one session are serialized (single switch)", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await Promise.all([t.hook(ev("s")), t.hook(ev("s")), t.hook(ev("s"))])
    expect(t.switches).toHaveLength(1)
  })

  test("a failed prompt does not poison the session queue", async () => {
    const t = setup({
      sessions: { s: { model: marker } },
      unavailable: ["a/one", "b/two", "c/three"],
    })
    await expect(t.hook(ev("s"))).rejects.toThrow()
    t.deps.available = async () => true
    await t.hook(ev("s"))
    expect(t.switches).toHaveLength(1)
  })
})

describe("prompt hook: selection evidence", () => {
  const FIELDS = ["agentID", "model", "pool", "sessionID", "source", "tier"]

  test("marker resolution logs one selection after the switch, with marker source", async () => {
    const t = setup({ sessions: { s: { agent: "test-standard", model: marker } } })
    await t.hook(ev("s"))
    expect(selections(t)).toEqual([
      {
        sessionID: "s",
        agentID: "test-standard",
        tier: "std",
        model: "a/one",
        pool: ["a/one", "b/two", "c/three"],
        source: "marker",
      },
    ])
    expect(t.seq).toEqual(["set:managed", "set:binding", "switch", "selection"])
    expect(t.events.find((e) => e.event === "selection")?.level).toBe("info")
  })

  test("selection omits agentID when the session has no agent", async () => {
    const t = setup({ sessions: { s: { model: marker } } })
    await t.hook(ev("s"))
    expect(selections(t)).toHaveLength(1)
    expect(selections(t)[0]).not.toHaveProperty("agentID")
  })

  test("adopted reservation logs one selection after the commit, with reservation source", async () => {
    const t = setup({
      sessions: {
        c: { parentID: "p", agent: "helper-standard", model: { providerID: "b", id: "two" } },
      },
      reservation: { tier: "std", pool: ["a/one", "b/two"], agentID: "helper-standard" },
    })
    await t.hook(ev("c"))
    expect(selections(t)).toEqual([
      {
        sessionID: "c",
        agentID: "helper-standard",
        tier: "std",
        model: "b/two",
        pool: ["a/one", "b/two"],
        source: "reservation",
      },
    ])
    expect(t.claimState).toEqual({ committed: 1, released: 0 })
    expect(t.switches).toHaveLength(0)
    expect(t.seq.at(-1)).toBe("selection")
    expect(t.seq.indexOf("set:binding")).toBeLessThan(t.seq.indexOf("selection"))
  })

  test("a reserved marker child logs a marker selection from its reserved pool", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: marker } },
      reservation: { tier: "std", pool: ["b/two"], agentID: "rev" },
    })
    await t.hook(ev("c"))
    expect(selections(t)).toEqual([
      {
        sessionID: "c",
        agentID: "rev",
        tier: "std",
        model: "b/two",
        pool: ["b/two"],
        source: "marker",
      },
    ])
  })

  test("subsequent prompts on a bound session log no new selection", async () => {
    const t = setup({ sessions: { s: { agent: "test-standard", model: marker } } })
    await t.hook(ev("s"))
    await t.hook(ev("s", "second prompt"))
    await t.hook(ev("s", "third prompt"))
    expect(selections(t)).toHaveLength(1)
    expect(t.switches).toHaveLength(1)
  })

  test("a failed switch logs no selection; the next prompt restores without one", async () => {
    const opts: NonNullable<Parameters<typeof setup>[0]> = {
      sessions: { s: { agent: "test-standard", model: marker } },
      failSwitch: true,
    }
    const t = setup(opts)
    await expect(t.hook(ev("s"))).rejects.toThrow("host refused switch")
    expect(selections(t)).toEqual([])
    expect(await t.store.get("s")).toMatchObject({ mode: "tier", current: "a/one" })
    opts.failSwitch = false
    await t.hook(ev("s", "retry"))
    expect(t.switches).toEqual([{ sessionID: "s", model: { providerID: "a", id: "one" } }])
    expect(selections(t)).toEqual([])
  })

  test("a failed binding write on the marker path logs no selection and no switch", async () => {
    const t = setup({ sessions: { s: { model: marker } }, failKey: "binding:" })
    await expect(t.hook(ev("s"))).rejects.toThrow("disk full")
    expect(selections(t)).toEqual([])
    expect(t.switches).toHaveLength(0)
  })

  test("a failed binding write on the adopt path logs no selection", async () => {
    const t = setup({
      sessions: { c: { parentID: "p", agent: "rev", model: { providerID: "b", id: "two" } } },
      reservation: { tier: "std", pool: ["a/one", "b/two"], agentID: "rev" },
      failKey: "binding:",
    })
    await expect(t.hook(ev("c"))).rejects.toThrow("disk full")
    expect(selections(t)).toEqual([])
    expect(t.claimState.committed + t.claimState.released).toBe(1)
  })

  test("manual concrete sessions and unreserved children log no selection", async () => {
    const other = { providerID: "z", id: "other" }
    const t = setup({
      sessions: {
        m: { model: other },
        n: { parentID: "p", agent: "rev", model: other },
      },
    })
    await t.hook(ev("m"))
    await t.hook(ev("n"))
    expect(await t.store.get("m")).toMatchObject({ mode: "fixed" })
    expect(await t.store.get("n")).toMatchObject({ mode: "fixed", reason: "adopted-unbound" })
    expect(selections(t)).toEqual([])
  })

  test("selection fields are exactly the documented set and never carry prompt text", async () => {
    const t = setup({ sessions: { s: { agent: "test-standard", model: marker } } })
    await t.hook(ev("s", "SECRET PROMPT TEXT"))
    const [sel] = selections(t)
    expect(Object.keys(sel ?? {}).sort()).toEqual(FIELDS)
    expect(JSON.stringify(t.events)).not.toContain("SECRET PROMPT TEXT")
  })
})

describe("createSessionSerial", () => {
  test("runs same-session tasks in order and isolates failures", async () => {
    const run = createSessionSerial()
    const order: string[] = []
    const a = run("s", async () => {
      await new Promise((r) => setTimeout(r, 10))
      order.push("a")
      throw new Error("boom")
    })
    const b = run("s", async () => {
      order.push("b")
      return 2
    })
    const other = run("t", async () => {
      order.push("t")
    })
    await expect(a).rejects.toThrow("boom")
    expect(await b).toBe(2)
    await other
    expect(order).toEqual(["t", "a", "b"])
  })

  test("prompt hook uses an injected shared serial", async () => {
    const seen: string[] = []
    const base = createSessionSerial()
    const t = setup({ sessions: { s: { model: { providerID: "x", id: "m" } } } })
    const hook = createPromptHook({
      ...t.deps,
      serial: (id, fn) => {
        seen.push(id)
        return base(id, fn)
      },
    })
    await hook(ev("s"))
    expect(seen).toEqual(["s"])
  })
})

describe("prompt hook: session without a resolved model", () => {
  // The real host (CLI `run --agent X`) creates the session with no model; it resolves the
  // agent's overlaid marker only when the request is built, after the prompt hook.
  test("tier agent's marker is resolved and switched when the session has no model", async () => {
    const h = setup({
      sessions: { s: { agent: "tiered" } },
      agentMarker: async (a) => (a === "tiered" ? marker : undefined),
    })
    await h.hook(ev("s"))
    expect(h.switches).toHaveLength(1)
    expect(h.switches[0]?.model).toEqual({ providerID: "a", id: "one" })
    expect(await h.store.get("s")).toMatchObject({ mode: "tier", tier: "std", current: "a/one" })
  })
  test("no model and no tier agent stays untouched", async () => {
    const h = setup({
      sessions: { s: { agent: "plain" } },
      agentMarker: async () => undefined,
    })
    await h.hook(ev("s"))
    expect(h.switches).toHaveLength(0)
    expect(await h.store.get("s")).toBeUndefined()
  })
  test("an explicit session model wins over the agent marker lookup", async () => {
    const h = setup({
      sessions: { s: { agent: "tiered", model: { providerID: "a", id: "one" } } },
      agentMarker: async () => marker,
    })
    await h.hook(ev("s"))
    expect(h.switches).toHaveLength(0)
    expect(await h.store.get("s")).toMatchObject({ mode: "fixed", model: "a/one" })
  })
})

describe("createContextGuard", () => {
  test("throws for legacy and registered markers, passes real models", () => {
    const guard = createContextGuard({ markers: () => new Map([["modeltier/std", "std"]]) })
    expect(() =>
      guard({ sessionID: "s", model: { providerID: "modeltier", id: "standard" } }),
    ).toThrow()
    expect(() => guard({ sessionID: "s", model: marker })).toThrow(/ModelTier/)
    expect(() => guard({ sessionID: "s", model: { providerID: "a", id: "one" } })).not.toThrow()
    expect(() => guard({ sessionID: "s" })).not.toThrow()
  })
  test("unregistered modeltier model throws; tier-* under a real provider passes", () => {
    const stale = { providerID: "modeltier", id: "old" }
    expect(() => createContextGuard()({ sessionID: "s", model: stale })).toThrow()
    const g = createContextGuard({ knownReal: () => true })
    expect(() => g({ sessionID: "s", model: stale })).toThrow()
    expect(() => g({ sessionID: "s", model: { providerID: "q", id: "tier-old" } })).not.toThrow()
  })
  // Cases the real host cannot reach (it rejects or rewrites them before any hook runs).
  test("error text names the exact refused model", () => {
    const guard = createContextGuard({ markers: () => new Map([["modeltier/std", "std"]]) })
    expect(() => guard({ sessionID: "s", model: marker })).toThrow(
      "ModelTier: tier marker modeltier/std cannot be used as a model",
    )
    expect(() =>
      createContextGuard()({ sessionID: "s", model: { providerID: "modeltier", id: "old" } }),
    ).toThrow("ModelTier: tier marker modeltier/old cannot be used as a model")
  })
  test("a registered marker is refused even if knownReal claims it is real", () => {
    const guard = createContextGuard({
      markers: () => new Map([["modeltier/std", "std"]]),
      knownReal: () => true,
    })
    expect(() => guard({ sessionID: "s", model: marker })).toThrow(/tier marker modeltier\/std/)
  })
  test("the legacy modeltier provider is refused even if knownReal claims it is real", () => {
    const guard = createContextGuard({ knownReal: () => true })
    expect(() =>
      guard({ sessionID: "s", model: { providerID: "modeltier", id: "standard" } }),
    ).toThrow(/tier marker modeltier\/standard/)
  })
  test("knownReal does not affect the reserved provider; other providers always pass", () => {
    const g = createContextGuard({ knownReal: (m) => m.id === "tier-real" })
    expect(() => g({ sessionID: "s", model: { providerID: "q", id: "tier-real" } })).not.toThrow()
    expect(() => g({ sessionID: "s", model: { providerID: "q", id: "tier-fake" } })).not.toThrow()
    expect(() =>
      g({ sessionID: "s", model: { providerID: "modeltier", id: "tier-real" } }),
    ).toThrow(/modeltier\/tier-real/)
  })
  test("a model that merely contains the prefix is a real model", () => {
    const g = createContextGuard({})
    expect(() => g({ sessionID: "s", model: { providerID: "q", id: "my-tier-x" } })).not.toThrow()
  })
})

describe("createTitleGuard", () => {
  // Auxiliary title requests run on the session model and bypass the primary context hook.
  const guard = createContextGuard({ markers: () => new Map([["modeltier/std", "std"]]) })
  test("a marker model gets a placeholder title so no request is made", () => {
    const hook = createTitleGuard(guard, "New session")
    const e: { sessionID: string; model: ModelRef; result?: string } = {
      sessionID: "s",
      model: marker,
    }
    hook(e)
    expect(e.result).toBe("New session")
  })
  test("a real model is left alone", () => {
    const hook = createTitleGuard(guard, "New session")
    const e: { sessionID: string; model: ModelRef; result?: string } = {
      sessionID: "s",
      model: { providerID: "a", id: "one" },
    }
    hook(e)
    expect(e.result).toBeUndefined()
  })
})
