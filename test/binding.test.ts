import { describe, expect, test } from "bun:test"
import { type Binding, createBindingStore, decidePrompt } from "../src/binding"
import { markerRef } from "../src/marker"

const tier = (current = "a/one"): Binding => ({
  sessionID: "s",
  mode: "tier",
  tier: "fast",
  pool: ["a/one", "b/two"],
  current,
  tried: [],
  createdAt: 1,
  updatedAt: 1,
})
const fixed = (model = "a/one"): Binding => ({
  sessionID: "s",
  mode: "fixed",
  model,
  reason: "adopted-unbound",
  createdAt: 1,
  updatedAt: 1,
})
const markers = new Map([["modeltier/fast", "fast"]])
const concrete = (id: string) => ({ providerID: "a", id })

describe("decidePrompt", () => {
  const cases: [string, Omit<Parameters<typeof decidePrompt>[0], "markers">, unknown][] = [
    [
      "marker, no binding",
      { managed: false, sessionModel: markerRef("fast"), sessionHasParent: false },
      { action: "resolve-marker", tier: "fast" },
    ],
    [
      "marker, managed, binding lost fails closed",
      { managed: true, sessionModel: markerRef("fast"), sessionHasParent: false },
      { action: "fail-closed", message: expect.stringContaining("binding was lost") },
    ],
    [
      "marker, fixed binding restores fixed model",
      {
        binding: fixed("a/one"),
        managed: false,
        sessionModel: markerRef("fast"),
        sessionHasParent: false,
      },
      { action: "restore", model: "a/one" },
    ],
    [
      "marker, tier binding",
      {
        binding: tier("a/one"),
        managed: true,
        sessionModel: markerRef("fast"),
        sessionHasParent: false,
      },
      { action: "restore", model: "a/one" },
    ],
    [
      "unmanaged concrete adopts",
      { managed: false, sessionModel: concrete("one"), sessionHasParent: false },
      { action: "adopt", model: "a/one" },
    ],
    [
      "unmanaged child concrete adopts (hook checks reservation first)",
      { managed: false, sessionModel: concrete("one"), sessionHasParent: true },
      { action: "adopt", model: "a/one" },
    ],
    ["unmanaged no model keeps", { managed: false, sessionHasParent: false }, { action: "keep" }],
    [
      "managed, binding lost, concrete",
      { managed: true, sessionModel: concrete("one"), sessionHasParent: false },
      {
        action: "fail-closed",
        message: expect.stringContaining(
          "start a new session or choose a concrete model explicitly",
        ),
      },
    ],
    [
      "managed, binding lost, no model",
      { managed: true, sessionHasParent: false },
      { action: "fail-closed", message: expect.any(String) },
    ],
    [
      "tier binding, model differs",
      {
        binding: tier("a/one"),
        managed: true,
        sessionModel: concrete("zzz"),
        sessionHasParent: false,
      },
      { action: "fix", model: "a/zzz", reason: "manual-override" },
    ],
    [
      "tier binding, same model",
      {
        binding: tier("a/one"),
        managed: true,
        sessionModel: concrete("one"),
        sessionHasParent: false,
      },
      { action: "keep" },
    ],
    [
      "tier binding, no model",
      { binding: tier(), managed: true, sessionHasParent: false },
      { action: "keep" },
    ],
    [
      "fixed binding, differs",
      {
        binding: fixed("a/one"),
        managed: false,
        sessionModel: concrete("two"),
        sessionHasParent: false,
      },
      { action: "fix", model: "a/two", reason: "manual-override" },
    ],
    [
      "fixed binding, same",
      {
        binding: fixed("a/one"),
        managed: false,
        sessionModel: concrete("one"),
        sessionHasParent: false,
      },
      { action: "keep" },
    ],
    [
      "tier-* id under a real provider is a concrete model, adopted",
      {
        managed: false,
        sessionModel: { providerID: "p", id: "tier-real" },
        sessionHasParent: false,
      },
      { action: "adopt", model: "p/tier-real" },
    ],
  ]
  const stale = { providerID: "modeltier", id: "gone" }
  test("stale marker absent from an empty index is not adopted", () => {
    const d = decidePrompt({
      markers: new Map(),
      managed: false,
      sessionModel: stale,
      sessionHasParent: false,
    })
    expect(d.action).toBe("fail-closed")
  })
  test("stale marker absent from an empty index is not fixed over a binding", () => {
    const d = decidePrompt({
      markers: new Map(),
      binding: fixed("a/one"),
      managed: true,
      sessionModel: stale,
      sessionHasParent: false,
    })
    expect(d).toEqual({ action: "restore", model: "a/one" })
  })
  test("knownReal cannot make a modeltier model concrete", () => {
    const knownReal = () => true
    expect(
      decidePrompt({
        markers: new Map(),
        managed: false,
        sessionModel: stale,
        sessionHasParent: false,
        knownReal,
      }).action,
    ).toBe("fail-closed")
    expect(
      decidePrompt({
        markers: new Map(),
        binding: fixed("a/one"),
        managed: true,
        sessionModel: stale,
        sessionHasParent: false,
        knownReal,
      }),
    ).toEqual({ action: "restore", model: "a/one" })
  })
  test("tier-* under a real provider with empty index is adopted, and fixed over a binding", () => {
    const real = { providerID: "p", id: "tier-gone" }
    expect(
      decidePrompt({
        markers: new Map(),
        managed: false,
        sessionModel: real,
        sessionHasParent: false,
      }),
    ).toEqual({ action: "adopt", model: "p/tier-gone" })
    expect(
      decidePrompt({
        markers: new Map(),
        binding: fixed("a/one"),
        managed: true,
        sessionModel: real,
        sessionHasParent: false,
      }),
    ).toEqual({ action: "fix", model: "p/tier-gone", reason: "manual-override" })
  })
  for (const [name, input, expected] of cases) {
    test(name, () => expect(decidePrompt({ markers, ...input })).toEqual(expected as never))
  }
})

function memory() {
  const m = new Map<string, unknown>()
  return {
    m,
    get: async (k: string) => m.get(k),
    set: async (k: string, v: never) => {
      m.set(k, v)
    },
  }
}

describe("binding store", () => {
  test("round-trips bindings", async () => {
    const store = createBindingStore(memory())
    expect(await store.get("s")).toBeUndefined()
    await store.put(tier())
    expect(await store.get("s")).toEqual(tier())
  })
  test("unknown session is not managed", async () => {
    expect(await createBindingStore(memory()).isManaged("x")).toBe(false)
  })
  test("markManaged survives loss of the binding", async () => {
    const mem = memory()
    const store = createBindingStore(mem)
    await store.put(tier())
    await store.markManaged("s")
    mem.m.delete("binding:s")
    expect(await store.get("s")).toBeUndefined()
    expect(await store.isManaged("s")).toBe(true)
  })
  test("markManaged without any put", async () => {
    const store = createBindingStore(memory())
    await store.markManaged("s")
    expect(await store.isManaged("s")).toBe(true)
    expect(await store.get("s")).toBeUndefined()
  })
  test("putting a tier binding marks the session managed", async () => {
    const mem = memory()
    const store = createBindingStore(mem)
    await store.put(tier())
    mem.m.delete("binding:s")
    expect(await store.isManaged("s")).toBe(true)
  })
  test("putting a fixed binding marks managed so loss fails closed", async () => {
    const mem = memory()
    const store = createBindingStore(mem)
    await store.put(fixed())
    mem.m.delete("binding:s")
    expect(await store.get("s")).toBeUndefined()
    const managed = await store.isManaged("s")
    expect(managed).toBe(true)
    for (const sessionModel of [markerRef("fast"), concrete("one"), undefined]) {
      expect(decidePrompt({ managed, sessionModel, markers, sessionHasParent: false }).action).toBe(
        "fail-closed",
      )
    }
  })
  test("null is not a missing sentinel (only undefined is) and is rejected", async () => {
    const mem = memory()
    mem.m.set("binding:s", null)
    await expect(createBindingStore(mem).get("s")).rejects.toThrow("corrupted binding")
    const mem2 = memory()
    mem2.m.set("managed:s", null)
    await expect(createBindingStore(mem2).isManaged("s")).rejects.toThrow("corrupted managed")
  })
  test("sessions are isolated", async () => {
    const store = createBindingStore(memory())
    await store.put(tier())
    expect(await store.get("other")).toBeUndefined()
  })

  test("corrupted binding records throw", async () => {
    const bad: unknown[] = [
      "x",
      42,
      {},
      { ...tier(), sessionID: "other" },
      { ...tier(), mode: "weird" },
      { ...tier(), pool: [] },
      { ...tier(), pool: [1] },
      { ...tier(), current: 3 },
      { ...tier(), tried: "a" },
      { ...tier(), createdAt: "1" },
      { ...fixed(), model: "" },
      { ...fixed(), reason: "nope" },
      { ...fixed(), updatedAt: Number.NaN },
    ]
    for (const v of bad) {
      const mem = memory()
      mem.m.set("binding:s", v)
      await expect(createBindingStore(mem).get("s")).rejects.toThrow("corrupted binding")
    }
  })
  test("corrupted managed flag throws", async () => {
    for (const v of [false, "true", 1, {}]) {
      const mem = memory()
      mem.m.set("managed:s", v)
      await expect(createBindingStore(mem).isManaged("s")).rejects.toThrow("corrupted managed")
    }
  })
  test("storage rejection propagates", async () => {
    const boom = new Error("disk")
    const store = createBindingStore({
      get: async () => {
        throw boom
      },
      set: async () => {
        throw boom
      },
    })
    await expect(store.get("s")).rejects.toBe(boom)
    await expect(store.isManaged("s")).rejects.toBe(boom)
    await expect(store.put(tier())).rejects.toBe(boom)
    await expect(store.markManaged("s")).rejects.toBe(boom)
  })
  test("partial tier write leaves session managed so loss is diagnosed", async () => {
    const mem = memory()
    const store = createBindingStore({
      get: mem.get,
      set: async (k, v) => {
        if (k.startsWith("binding:")) throw new Error("partial")
        await mem.set(k, v)
      },
    })
    await expect(store.put(tier())).rejects.toThrow("partial")
    expect(await store.get("s")).toBeUndefined()
    expect(await store.isManaged("s")).toBe(true)
    expect(
      decidePrompt({
        managed: true,
        sessionModel: markerRef("fast"),
        markers,
        sessionHasParent: false,
      }).action,
    ).toBe("fail-closed")
  })
})
