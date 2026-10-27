import { describe, expect, test } from "bun:test"
import { type Binding, createBindingStore } from "../src/binding"
import { createPromptHook } from "../src/hooks/prompt"
import { createRetryHook } from "../src/hooks/retry"
import { createSessionSerial } from "../src/hooks/serial"
import type { ModelRef } from "../src/marker"

const E429 = { status: 429, message: "rate limit" }
const ref = (s: string): ModelRef => {
  const [providerID, id] = s.split("/") as [string, string]
  return { providerID, id }
}

function tier(over: Partial<Extract<Binding, { mode: "tier" }>> = {}): Binding {
  return {
    sessionID: "s1",
    mode: "tier",
    tier: "std",
    pool: ["a/one", "b/two", "c/three"],
    current: "a/one",
    tried: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function setup(
  o: { binding?: Binding; unavailable?: string[]; failSwitch?: boolean; rng?: () => number } = {},
) {
  const storage = new Map<string, unknown>()
  const calls: string[] = []
  const store = createBindingStore({
    async get(k) {
      return storage.get(k)
    },
    async set(k, v) {
      if (k.startsWith("binding:")) calls.push("put")
      storage.set(k, v)
    },
  })
  const logs: { level: string; event: string; data?: Record<string, unknown> }[] = []
  const switches: ModelRef[] = []
  const hook = createRetryHook({
    session: {
      async switchModel(a) {
        calls.push("switch")
        if (o.failSwitch) throw new Error("switch down")
        switches.push(a.model)
      },
    },
    store,
    available: async (m) => !(o.unavailable ?? []).includes(m),
    rng: o.rng ?? (() => 0),
    logger: (level, event, data) => logs.push({ level, event, data }),
  })
  const ready = o.binding ? store.put(o.binding) : Promise.resolve()
  calls.length = 0
  const fire = async (model: string, error: unknown = E429) => {
    await ready
    calls.length = 0
    const event: any = {
      sessionID: "s1",
      model: ref(model),
      error,
      attempt: 1,
      decision: undefined,
    }
    let thrown: unknown
    try {
      await hook(event)
    } catch (e) {
      thrown = e
    }
    return { event, thrown }
  }
  return { fire, store, calls, switches, logs, storage }
}

describe("retry hook", () => {
  test("qualifying 429 switches to untried member and retries", async () => {
    const t = setup({ binding: tier() })
    const { event, thrown } = await t.fire("a/one")
    expect(thrown).toBeUndefined()
    expect(event.decision).toEqual({ retry: true, delay: 0 })
    expect(t.switches).toEqual([ref("b/two")])
    const b = (await t.store.get("s1")) as any
    expect(b.current).toBe("b/two")
    expect(b.tried).toEqual(["a/one"])
  })

  test("intent is persisted before switchModel", async () => {
    const t = setup({ binding: tier() })
    await t.fire("a/one")
    // pending persisted, switch, then acknowledgement clears pending
    expect(t.calls).toEqual(["put", "switch", "put"])
  })

  test("second failure never returns the first model", async () => {
    const t = setup({ binding: tier() })
    await t.fire("a/one")
    const { event } = await t.fire("b/two")
    expect(event.decision).toEqual({ retry: true, delay: 0 })
    expect(t.switches).toEqual([ref("b/two"), ref("c/three")])
  })

  test("duplicates in pool are never retried", async () => {
    const t = setup({ binding: tier({ pool: ["a/one", "a/one", "b/two"] }) })
    await t.fire("a/one")
    const { event, thrown } = await t.fire("b/two")
    expect(event.decision).toEqual({ retry: false })
    expect(String(thrown)).toContain("all models in tier")
    expect(t.switches).toEqual([ref("b/two")])
  })

  test("exhaustion after all members fail: retry false and message", async () => {
    const t = setup({ binding: tier() })
    await t.fire("a/one")
    await t.fire("b/two")
    const { event, thrown } = await t.fire("c/three", { status: 503, message: "boom" })
    expect(event.decision).toEqual({ retry: false })
    expect((thrown as Error).message).toBe(
      'ModelTier: all models in tier "std" failed (a/one, b/two, c/three); last error: boom',
    )
    expect(t.switches).toHaveLength(2)
    const ex = t.logs.find((l) => l.event === "exhausted")
    expect(ex?.data).toMatchObject({ tier: "std", tried: ["a/one", "b/two", "c/three"] })
  })

  test("one-member pool failing exhausts immediately with no switch", async () => {
    const t = setup({ binding: tier({ pool: ["a/one"] }) })
    const { event, thrown } = await t.fire("a/one")
    expect(event.decision).toEqual({ retry: false })
    expect(thrown).toBeInstanceOf(Error)
    expect(t.switches).toEqual([])
    expect(t.calls).not.toContain("switch")
  })

  test("non-qualifying 400 leaves everything untouched", async () => {
    const t = setup({ binding: tier() })
    const { event, thrown } = await t.fire("a/one", { status: 400, message: "bad request" })
    expect(thrown).toBeUndefined()
    expect(event.decision).toBeUndefined()
    expect(t.calls).toEqual([])
  })

  test("fixed and absent bindings are untouched", async () => {
    for (const reason of ["adopted-unbound", "explicit", "manual-override"] as const) {
      const t = setup({
        binding: {
          sessionID: "s1",
          mode: "fixed",
          model: "a/one",
          reason,
          createdAt: 1,
          updatedAt: 1,
        },
      })
      const { event, thrown } = await t.fire("a/one")
      expect(thrown).toBeUndefined()
      expect(event.decision).toBeUndefined()
      expect(t.calls).toEqual([])
    }
    const none = setup()
    const r = await none.fire("a/one")
    expect(r.event.decision).toBeUndefined()
    expect(none.switches).toEqual([])
  })

  test("catalog-missing members are skipped, recorded and listed on exhaustion", async () => {
    const t = setup({ binding: tier(), unavailable: ["b/two"] })
    const first = await t.fire("a/one")
    expect(first.event.decision).toEqual({ retry: true, delay: 0 })
    expect(t.switches).toEqual([ref("c/three")])
    const { thrown } = await t.fire("c/three")
    expect((thrown as Error).message).toContain("unavailable: b/two")
    const ex = t.logs.find((l) => l.event === "exhausted")
    expect(ex?.data).toMatchObject({ unavailable: ["b/two"] })
  })

  test("never falls back to a model outside the tier pool", async () => {
    const t = setup({ binding: tier({ pool: ["a/one"] }) })
    await t.fire("a/one")
    expect(t.switches).toEqual([])
  })

  test("switch failure after persisted intent surfaces and keeps intent", async () => {
    const t = setup({ binding: tier(), failSwitch: true })
    const { event, thrown } = await t.fire("a/one")
    expect(thrown).toBeInstanceOf(Error)
    expect(event.decision).not.toEqual({ retry: true, delay: 0 })
    expect(((await t.store.get("s1")) as any).current).toBe("b/two")
  })

  test("switch failure sets retry:false and retains pending {from,to}", async () => {
    const t = setup({ binding: tier(), failSwitch: true })
    const { event } = await t.fire("a/one")
    expect(event.decision).toEqual({ retry: false })
    expect(((await t.store.get("s1")) as any).pending).toEqual({ from: "a/one", to: "b/two" })
  })

  test("duplicate event for the already-switched-from model does nothing", async () => {
    const t = setup({ binding: tier() })
    await t.fire("a/one")
    const { event, thrown } = await t.fire("a/one")
    expect(thrown).toBeUndefined()
    expect(event.decision).toBeUndefined()
    expect(t.switches).toEqual([ref("b/two")])
    const b = (await t.store.get("s1")) as any
    expect(b.current).toBe("b/two")
    expect(b.tried).toEqual(["a/one"])
    expect(b.pending).toBeUndefined()
  })

  test("successful switch clears pending", async () => {
    const t = setup({ binding: tier() })
    await t.fire("a/one")
    expect(((await t.store.get("s1")) as any).pending).toBeUndefined()
  })

  test("event for out-of-pool model is ignored", async () => {
    const t = setup({ binding: tier() })
    const { event, thrown } = await t.fire("z/other")
    expect(thrown).toBeUndefined()
    expect(event.decision).toBeUndefined()
    expect(t.calls).toEqual([])
  })

  test("event for in-pool model that is not current is ignored", async () => {
    const t = setup({ binding: tier() })
    const { event } = await t.fire("c/three")
    expect(event.decision).toBeUndefined()
    expect(t.switches).toEqual([])
  })

  test("after failed switch, a repeated event for from re-attempts the same target", async () => {
    const storage = new Map<string, unknown>()
    const store = createBindingStore({
      async get(k) {
        return storage.get(k)
      },
      async set(k, v) {
        storage.set(k, v)
      },
    })
    await store.put(tier())
    let fail = true
    const switches: ModelRef[] = []
    const hook = createRetryHook({
      session: {
        async switchModel(a) {
          if (fail) throw new Error("down")
          switches.push(a.model)
        },
      },
      store,
      available: async () => true,
      rng: () => 0,
      logger: () => {},
    })
    const ev = () =>
      ({ sessionID: "s1", model: ref("a/one"), error: E429, decision: undefined }) as any
    await expect(hook(ev())).rejects.toThrow("down")
    fail = false
    const e2 = ev()
    await hook(e2)
    expect(e2.decision).toEqual({ retry: true, delay: 0 })
    expect(switches).toEqual([ref("b/two")])
    const b = (await store.get("s1")) as any
    expect(b.tried).toEqual(["a/one"])
    expect(b.pending).toBeUndefined()
  })

  test("manual selection of a tried model after fallback is not overridden", async () => {
    const t = setup({ binding: tier() })
    await t.fire("a/one") // switched to b/two, acknowledged
    await t.fire("b/two") // switched to c/three
    await t.fire("c/three") // exhausted
    // user manually picks a/one (tried); prompt hook must fix, not restore
    const p = promptOn(t.storage, ref("a/one"))
    await p.hook({ sessionID: "s1", prompt: { text: "hi" } })
    expect(p.switches).toEqual([])
    const b = (await t.store.get("s1")) as any
    expect(b.mode).toBe("fixed")
    expect(b.model).toBe("a/one")
  })
})

function promptOn(storage: Map<string, unknown>, model: ModelRef, serial = createSessionSerial()) {
  const store = createBindingStore({
    async get(k) {
      return storage.get(k)
    },
    async set(k, v) {
      storage.set(k, v)
    },
  })
  const session = { model }
  const switches: ModelRef[] = []
  const hook = createPromptHook({
    session: {
      async get() {
        return session
      },
      async switchModel(a) {
        switches.push(a.model)
        session.model = a.model
      },
    },
    store,
    tiers: async () => ({}),
    markers: () => new Map(),
    available: async () => true,
    claimReservation: () => undefined,
    serial,
    rng: () => 0,
    logger: () => {},
  })
  return { hook, switches, session, store }
}

describe("real prompt and retry handlers sharing a serial", () => {
  test("concurrent prompt and retry never interleave binding writes", async () => {
    const storage = new Map<string, unknown>()
    const serial = createSessionSerial()
    const p = promptOn(storage, ref("a/one"), serial)
    await p.store.put(tier())
    const order: string[] = []
    const origSet = storage.set.bind(storage)
    storage.set = (k: string, v: unknown) => {
      if (k.startsWith("binding:"))
        order.push(`put:${(v as any).current}:${(v as any).pending ? "pending" : "clear"}`)
      return origSet(k, v)
    }
    const retry = createRetryHook({
      session: {
        async switchModel(a) {
          order.push("switch")
          await new Promise((r) => setTimeout(r, 5))
          p.session.model = a.model
        },
      },
      store: p.store,
      available: async () => true,
      rng: () => 0,
      logger: () => {},
      serial,
    })
    const ev: any = { sessionID: "s1", model: ref("a/one"), error: E429, decision: undefined }
    await Promise.all([retry(ev), p.hook({ sessionID: "s1", prompt: { text: "hi" } })])
    // retry completes fully (put pending, switch, put cleared) before the prompt runs
    expect(order.slice(0, 3)).toEqual(["put:b/two:pending", "switch", "put:b/two:clear"])
    expect(p.session.model).toEqual(ref("b/two"))
    const b = (await p.store.get("s1")) as any
    expect(b.mode).toBe("tier")
    expect(b.current).toBe("b/two")
  })
})

describe("pending switch reconciliation with prompt hook", () => {
  function promptSetup(sessionModel: ModelRef, binding: Binding) {
    const storage = new Map<string, unknown>()
    const store = createBindingStore({
      async get(k) {
        return storage.get(k)
      },
      async set(k, v) {
        storage.set(k, v)
      },
    })
    const session = { model: sessionModel }
    const switches: ModelRef[] = []
    const hook = createPromptHook({
      session: {
        async get() {
          return session
        },
        async switchModel(a) {
          switches.push(a.model)
          session.model = a.model
        },
      },
      store,
      tiers: async () => ({}),
      markers: () => new Map(),
      available: async () => true,
      claimReservation: () => undefined,
      serial: createSessionSerial(),
      rng: () => 0,
      logger: () => {},
    })
    return { store, hook, switches, ready: store.put(binding) }
  }

  test("pending switch (session still on tried model) is restored, not a manual override", async () => {
    const t = promptSetup(
      ref("a/one"),
      tier({ current: "b/two", tried: ["a/one"], pending: { from: "a/one", to: "b/two" } }),
    )
    await t.ready
    await t.hook({ sessionID: "s1", prompt: { text: "hi" } })
    expect(t.switches).toEqual([ref("b/two")])
    const b = (await t.store.get("s1")) as any
    expect(b.mode).toBe("tier")
    expect(b.current).toBe("b/two")
    expect(b.tried).toEqual([])
    expect(b.pending).toBeUndefined()
  })

  test("tried model WITHOUT pending (after exhaustion/ack) is a manual override", async () => {
    const t = promptSetup(ref("a/one"), tier({ current: "c/three", tried: ["a/one", "b/two"] }))
    await t.ready
    await t.hook({ sessionID: "s1", prompt: { text: "hi" } })
    expect(t.switches).toEqual([])
    const b = (await t.store.get("s1")) as any
    expect(b.mode).toBe("fixed")
    expect(b.model).toBe("a/one")
    expect(b.reason).toBe("manual-override")
  })

  test("session already on pending.to keeps and clears pending", async () => {
    const t = promptSetup(
      ref("b/two"),
      tier({ current: "b/two", tried: ["a/one"], pending: { from: "a/one", to: "b/two" } }),
    )
    await t.ready
    await t.hook({ sessionID: "s1", prompt: { text: "hi" } })
    expect(t.switches).toEqual([])
    const b = (await t.store.get("s1")) as any
    expect(b.mode).toBe("tier")
    expect(b.pending).toBeUndefined()
  })

  test("failed restore switch retains pending for the next prompt", async () => {
    const storage = new Map<string, unknown>()
    const store = createBindingStore({
      async get(k) {
        return storage.get(k)
      },
      async set(k, v) {
        storage.set(k, v)
      },
    })
    await store.put(
      tier({ current: "b/two", tried: ["a/one"], pending: { from: "a/one", to: "b/two" } }),
    )
    let fail = true
    const hook = createPromptHook({
      session: {
        async get() {
          return { model: ref("a/one") }
        },
        async switchModel() {
          if (fail) throw new Error("down")
        },
      },
      store,
      tiers: async () => ({}),
      markers: () => new Map(),
      available: async () => true,
      claimReservation: () => undefined,
      rng: () => 0,
      logger: () => {},
    })
    await expect(hook({ sessionID: "s1", prompt: { text: "x" } })).rejects.toThrow("down")
    expect(((await store.get("s1")) as any).pending).toEqual({ from: "a/one", to: "b/two" })
    fail = false
    await hook({ sessionID: "s1", prompt: { text: "x" } })
    expect(((await store.get("s1")) as any).pending).toBeUndefined()
  })

  test("a model other than pending.from is a manual override", async () => {
    const t = promptSetup(
      ref("z/other"),
      tier({ current: "b/two", tried: ["a/one"], pending: { from: "a/one", to: "b/two" } }),
    )
    await t.ready
    await t.hook({ sessionID: "s1", prompt: { text: "hi" } })
    const b = (await t.store.get("s1")) as any
    expect(b.mode).toBe("fixed")
    expect(b.reason).toBe("manual-override")
  })

  test("shared serial: retry and prompt do not interleave", async () => {
    const serial = createSessionSerial()
    const order: string[] = []
    const a = serial("s1", async () => {
      order.push("a1")
      await new Promise((r) => setTimeout(r, 5))
      order.push("a2")
    })
    const b = serial("s1", async () => {
      order.push("b")
    })
    await Promise.all([a, b])
    expect(order).toEqual(["a1", "a2", "b"])
  })
})
