import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { AgentDecl } from "../src/config/agents"
import type { Logger } from "../src/log"
import { type ModelRef, markerRef, parseMarker } from "../src/marker"
import {
  applyAgentOverlay,
  applyResolvedOverlay,
  registerAgentOverlay,
  registerMarkers,
  resolveAgentDecls,
} from "../src/overlay"

const orig = { providerID: "p", id: "orig" }

function makeLogger() {
  const logs: { level: string; event: string; data?: any }[] = []
  const logger: Logger = (level, event, data) => logs.push({ level, event, data })
  return { logs, logger }
}
const events = (logs: { event: string }[]) => logs.map((l) => l.event)

function setup(decls: Record<string, AgentDecl | undefined>) {
  const items: any[] = Object.keys(decls).map((id) => ({ id, model: { ...orig } }))
  const { logs, logger } = makeLogger()
  const readDecl = async (id: string) => decls[id]
  return { editor: { list: () => items }, items, logs, logger, readDecl }
}
const some = (...tiers: string[]) => new Map<string, ModelRef>(tiers.map((t) => [t, markerRef(t)]))

describe("applyAgentOverlay", () => {
  test("tier agent gets the registered marker", async () => {
    const s = setup({ a: { tier: "fast" } })
    await applyAgentOverlay(s.editor, {
      readDecl: s.readDecl,
      tiers: { fast: ["p/x"] },
      markers: some("fast"),
      logger: s.logger,
    })
    expect(s.items[0].model).toEqual(markerRef("fast"))
  })
  test("no-tier agent untouched", async () => {
    const s = setup({ a: { model: "p/m" }, b: undefined })
    await applyAgentOverlay(s.editor, {
      readDecl: s.readDecl,
      tiers: { fast: ["p/x"] },
      markers: some("fast"),
      logger: s.logger,
    })
    expect(s.items.map((i) => i.model)).toEqual([orig, orig])
    expect(s.logs).toEqual([])
  })
  test("undefined tier untouched, warns once per agent/tier", async () => {
    const s = setup({ a: { tier: "nope" } })
    const o = {
      readDecl: s.readDecl,
      tiers: { fast: ["p/x"] },
      markers: some("fast"),
      logger: s.logger,
    }
    await applyAgentOverlay(s.editor, o)
    await applyAgentOverlay(s.editor, o)
    expect(s.items[0].model).toEqual(orig)
    expect(s.logs.filter((l) => l.event === "undefined_tier")).toHaveLength(1)
  })
  test("empty pool, no tiers, inherited names are not tiers", async () => {
    for (const [tier, tiers] of [
      ["fast", { fast: [] }],
      ["fast", {}],
      ["constructor", {}],
    ] as [string, Record<string, string[]>][]) {
      const s = setup({ a: { tier } })
      await applyAgentOverlay(s.editor, {
        readDecl: s.readDecl,
        tiers,
        markers: some("fast"),
        logger: s.logger,
      })
      expect(s.items[0].model).toEqual(orig)
      expect(events(s.logs)).toEqual(["undefined_tier"])
    }
  })
  test("defined tier without a registered marker stays untouched with its own warning", async () => {
    const s = setup({ a: { tier: "fast" } })
    await applyAgentOverlay(s.editor, {
      readDecl: s.readDecl,
      tiers: { fast: ["p/x"] },
      markers: new Map(),
      logger: s.logger,
    })
    expect(s.items[0].model).toEqual(orig)
    expect(events(s.logs)).toEqual(["tier_marker_unavailable"])
  })
  test("a throwing readDecl leaves the agent untouched", async () => {
    const s = setup({ a: { tier: "fast" } })
    await applyAgentOverlay(s.editor, {
      readDecl: async () => {
        throw new Error("boom")
      },
      tiers: { fast: ["p/x"] },
      markers: some("fast"),
      logger: s.logger,
    })
    expect(s.items[0].model).toEqual(orig)
    expect(s.logs[0]?.level).toBe("warn")
  })
})

describe("sync overlay", () => {
  test("pre-resolved decls apply synchronously", async () => {
    const s = setup({ a: { tier: "fast" }, b: { tier: "x" } })
    const decls = await resolveAgentDecls(["a", "b"], s.readDecl, s.logger)
    const r = applyResolvedOverlay(s.editor, {
      decls,
      tiers: { fast: ["p/x"] },
      markers: some("fast"),
      logger: s.logger,
    })
    expect(r).toBeUndefined()
    expect(s.items[0].model).toEqual(markerRef("fast"))
    expect(s.items[1].model).toEqual(orig)
  })
})

type AgentEditor = Parameters<Parameters<Plugin.Context["agent"]["transform"]>[0]>[0]
type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]
test("overlay functions accept the installed host editor types", () => {
  const check = (e: AgentEditor, p: ProviderEditor) => {
    applyResolvedOverlay(e, { decls: new Map(), tiers: {}, markers: new Map(), logger: () => {} })
    return p.list().length
  }
  expect(typeof check).toBe("function")
})

// ---- fake host with a real-ish lifecycle: callbacks may be deferred and rerun on reload ----

type Cb<E> = (e: E) => void
type ProviderSeed = { name?: string; models?: string[] }
type ProviderRecord = {
  provider: { id: string; name: string }
  models: Map<string, { id: string; providerID: string }>
}
function fakeHost(o: {
  agents: string[]
  providers: Record<string, ProviderSeed> // pre-existing provider records, seeded once
  eager?: boolean // run a transform callback synchronously at registration
  listFails?: boolean
}) {
  const agentCbs = new Set<Cb<any>>()
  const providerCbs = new Set<Cb<any>>()
  const registry = new Map<string, ProviderRecord>()
  for (const [id, seed] of Object.entries(o.providers))
    registry.set(id, {
      provider: { id, name: seed.name ?? id },
      models: new Map((seed.models ?? []).map((m) => [m, { id: m, providerID: id }])),
    })
  let agentOut: any[] = []
  let agentReloads = 0
  let agentRegs = 0
  let providerReloads = 0
  let providerRegs = 0
  let providerLists = 0

  const providerEditor = {
    list: () => [...registry.values()],
    get: (id: string) => registry.get(id),
    add({ info, models }: { info: { id: string }; models: { modelID: string; name?: string }[] }) {
      registry.set(info.id, {
        provider: info as ProviderRecord["provider"],
        models: new Map(
          models.map((m) => [m.modelID, { id: m.modelID, providerID: info.id, name: m.name }]),
        ),
      })
    },
    remove: (id: string) => void registry.delete(id),
  }
  const runProviders = () => {
    for (const cb of [...providerCbs]) cb(providerEditor)
  }
  const runAgents = () => {
    agentOut = o.agents.map((id) => ({ id, model: { ...orig } }))
    const editor = { list: () => agentOut }
    for (const cb of [...agentCbs]) cb(editor)
  }
  const ctx = {
    provider: {
      async transform(cb: Cb<any>) {
        providerRegs++
        providerCbs.add(cb)
        if (o.eager) runProviders()
        return { dispose: async () => void providerCbs.delete(cb) }
      },
      async reload() {
        providerReloads++
        runProviders()
      },
      // Host 2.3.x runs provider transforms only on catalog reads; here reload already ran them.
      async list() {
        providerLists++
        return { data: [...registry.values()] }
      },
    },
    agent: {
      async list() {
        if (o.listFails) throw new Error("list down")
        return { location: {}, data: o.agents.map((id) => ({ id })) }
      },
      async transform(cb: Cb<any>) {
        agentRegs++
        agentCbs.add(cb)
        if (o.eager) runAgents()
        return { dispose: async () => void agentCbs.delete(cb) }
      },
      async reload() {
        agentReloads++
        runAgents()
      },
    },
  }
  return {
    ctx: ctx as never,
    registry,
    // Registered model ids of a provider record, sorted; [] when the record does not exist.
    modelsOf: (id: string) => [...(registry.get(id)?.models.keys() ?? [])].sort(),
    agentModels: () => Object.fromEntries(agentOut.map((a) => [a.id, a.model])),
    counts: () => ({
      agentReloads,
      agentRegs,
      agentCbs: agentCbs.size,
      providerReloads,
      providerRegs,
      providerCbs: providerCbs.size,
      providerLists,
    }),
    runProviders,
    runAgents,
  }
}

describe("registerMarkers lifecycle", () => {
  test("registers a marker for every non-empty tier under the modeltier provider; dispose clears", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({
      agents: [],
      providers: { a: { models: ["m"] }, b: { models: ["n"] } },
      eager: true,
    })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x", "b/y"], slow: ["b/z"] }, { logger })
    expect([...reg.index().keys()].sort()).toEqual(["modeltier/fast", "modeltier/slow"])
    expect(reg.markers().get("fast")).toEqual(markerRef("fast"))
    expect(reg.markers().get("slow")).toEqual(markerRef("slow"))
    const marker = h.registry.get("modeltier")
    expect(marker?.provider.name).toBe("ModelTier")
    expect(h.modelsOf("modeltier")).toEqual(["fast", "slow"])
    expect(marker?.models.get("fast")?.providerID).toBe("modeltier")
    // the real providers keep only their own models; an applied registration needs no catalog read
    expect(h.modelsOf("a")).toEqual(["m"])
    expect(h.counts().providerLists).toBe(0)
    await reg.dispose()
    expect(reg.markers().size).toBe(0)
    expect(reg.index().size).toBe(0)
    expect(h.counts().providerCbs).toBe(0)
  })
  test("model names are prettified tier names; the provider keeps the ModelTier name", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: [], providers: {}, eager: true })
    await registerMarkers(
      h.ctx,
      { "low-cost": ["a/x"], standard: ["a/x"], frontier: ["a/x"], lowCost: ["a/x"] },
      { logger },
    )
    const m = h.registry.get("modeltier")
    expect(m?.provider.name).toBe("ModelTier")
    expect(
      ["low-cost", "standard", "frontier", "lowCost"].map(
        (t) => (m?.models.get(t) as { name?: string } | undefined)?.name,
      ),
    ).toEqual(["Low-Cost", "Standard", "Frontier", "Low-Cost"])
  })
  test("markers exist for every non-empty tier; an empty pool gets none and warns", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: { models: ["m"] } }, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: [], slow: ["a/x"] }, { logger })
    expect([...reg.index().keys()]).toEqual(["modeltier/slow"])
    expect(reg.markers().has("fast")).toBe(false)
    expect(h.registry.get("modeltier")?.models.has("fast")).toBe(false)
    const warn = logs.find((l) => l.event === "marker_unavailable")
    expect(warn?.data.tier).toBe("fast")
  })
  test("all pools empty: nothing registered, tier reported unavailable", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: {}, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: [] }, { logger })
    expect(reg.markers().size).toBe(0)
    expect(reg.index().size).toBe(0)
    expect(h.registry.has("modeltier")).toBe(false)
    expect(events(logs)).toContain("marker_unavailable")
  })
  test("a foreign modeltier provider collides: nothing registered, provider untouched", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({
      agents: [],
      providers: { modeltier: { name: "Someone Else", models: ["x"] } },
      eager: true,
    })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    expect(reg.markers().size).toBe(0)
    expect(reg.index().size).toBe(0)
    expect(h.registry.get("modeltier")?.provider.name).toBe("Someone Else")
    expect(h.modelsOf("modeltier")).toEqual(["x"])
    expect(events(logs)).toContain("marker_provider_collision")
    // warnOnce: a later reload neither repeats the warning nor registers anything
    await reg.refresh()
    expect(logs.filter((l) => l.event === "marker_provider_collision")).toHaveLength(1)
    expect(reg.index().size).toBe(0)
  })
  test("deferred host: registration triggers a reload so markers exist when it returns", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: { models: ["m"] } } })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    expect(reg.index().get("modeltier/fast")).toBe("fast")
    expect(h.counts().providerReloads).toBe(1)
    expect(h.counts().providerLists).toBe(0)
    expect(events(logs)).not.toContain("marker_registration_not_applied")
  })
  test("pool providers are irrelevant now: the marker registers without any pool provider", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: {}, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["off/x"] }, { logger })
    expect(reg.markers().get("fast")).toEqual(markerRef("fast"))
    expect(reg.index().get("modeltier/fast")).toBe("fast")
    expect(events(logs)).not.toContain("marker_unavailable")
  })
  test("only registered ids parse as markers; lookalike models do not", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({
      agents: [],
      providers: { a: { models: ["tier-fast", "tier-fast-v2"] } },
      eager: true,
    })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    expect([...reg.index().keys()]).toEqual(["modeltier/fast"])
    expect(parseMarker(markerRef("fast"), reg.index())).toBe("fast")
    expect(parseMarker({ providerID: "modeltier", id: "fast-v2" }, reg.index())).toBeUndefined()
    expect(parseMarker({ providerID: "modeltier", id: "tier-fast" }, reg.index())).toBeUndefined()
    expect(parseMarker({ providerID: "a", id: "tier-fast" }, reg.index())).toBeUndefined()
  })
  test("reload reruns idempotently and does not treat our own provider as a collision", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: { models: ["m"] } }, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    h.runProviders()
    h.runProviders()
    expect(reg.index().get("modeltier/fast")).toBe("fast")
    expect(h.registry.get("modeltier")?.provider.name).toBe("ModelTier")
    expect(h.modelsOf("modeltier")).toEqual(["fast"])
    expect(events(logs)).not.toContain("marker_provider_collision")
  })
  test("setTiers re-registers, reports changes, and drops removed tiers", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: { models: ["m"] } }, eager: true })
    let changes = 0
    const reg = await registerMarkers(
      h.ctx,
      { fast: ["a/x"] },
      { logger, onChange: () => void changes++ },
    )
    expect(changes).toBe(0) // the first run only establishes the signature
    await reg.setTiers({ slow: ["a/y"] })
    await new Promise((r) => setTimeout(r, 0))
    expect([...reg.index().keys()]).toEqual(["modeltier/slow"])
    expect(h.modelsOf("modeltier")).toEqual(["slow"])
    expect(changes).toBe(1)
  })
  test("refresh and an unchanged tier set keep the signature: onChange does not fire", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: { models: ["m"] } }, eager: true })
    let changes = 0
    const reg = await registerMarkers(
      h.ctx,
      { fast: ["a/x"] },
      { logger, onChange: () => void changes++ },
    )
    await reg.refresh()
    await reg.setTiers({ fast: ["a/x"] }) // same signature, fresh object
    await new Promise((r) => setTimeout(r, 0))
    expect(changes).toBe(0)
    expect(h.counts().providerReloads).toBe(2)
    expect(reg.index().get("modeltier/fast")).toBe("fast")
  })
  test("dispose is idempotent and later refresh/setTiers are no-ops", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: { models: ["m"] } }, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    await reg.dispose()
    await reg.dispose()
    expect(reg.markers().size).toBe(0)
    expect(reg.index().size).toBe(0)
    expect(h.counts().providerCbs).toBe(0)
    const before = h.counts().providerReloads
    await reg.refresh()
    await reg.setTiers({ slow: ["a/z"] })
    expect(h.counts().providerReloads).toBe(before)
  })
})

describe("registerAgentOverlay lifecycle", () => {
  const decls: Record<string, AgentDecl | undefined> = { a: { tier: "fast" }, b: { model: "p/m" } }
  const base = () => ({
    readDecl: async (id: string) => decls[id],
    tiers: { fast: ["p/x"] },
    markers: () => some("fast"),
  })

  test("eager host: decls are pre-read via list(); one registration, no probe", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: ["a", "b"], providers: {}, eager: true })
    const ov = await registerAgentOverlay(h.ctx, { ...base(), logger })
    expect(h.agentModels()).toEqual({ a: markerRef("fast"), b: orig })
    expect(h.counts().agentRegs).toBe(1)
    await ov.dispose()
    expect(h.counts().agentCbs).toBe(0)
  })
  test("deferred host: callback is not required to run during registration", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: ["a", "b"], providers: {} })
    const ov = await registerAgentOverlay(h.ctx, { ...base(), logger })
    // registration made sure the overlay is applied (one reload), without any probe
    expect(h.agentModels()).toEqual({ a: markerRef("fast"), b: orig })
    expect(h.counts().agentRegs).toBe(1)
    await ov.dispose()
  })
  test("agent unknown to list() is resolved on sight and applied via reload", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: ["a", "late"], providers: {}, eager: true })
    const list = h.ctx as any
    list.agent.list = async () => ({ data: [{ id: "a" }] })
    const d: Record<string, AgentDecl> = { a: { tier: "fast" }, late: { tier: "fast" } }
    const ov = await registerAgentOverlay(h.ctx, {
      readDecl: async (id) => d[id],
      tiers: { fast: ["p/x"] },
      markers: () => some("fast"),
      logger,
    })
    await ov.refresh({ reread: false }) // drains pending sync
    expect(h.agentModels()).toEqual({ a: markerRef("fast"), late: markerRef("fast") })
  })
  test("list() failure is logged and the callback still discovers agents", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true, listFails: true })
    const ov = await registerAgentOverlay(h.ctx, { ...base(), logger })
    await ov.refresh({ reread: false })
    expect(events(logs)).toContain("agent_list_failed")
    expect(h.agentModels().a).toEqual(markerRef("fast"))
  })
  test("refresh({reread:true}) picks up changed declarations", async () => {
    const { logger } = makeLogger()
    const d: Record<string, AgentDecl> = { a: { tier: "fast" } }
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true })
    const ov = await registerAgentOverlay(h.ctx, {
      readDecl: async (id) => d[id],
      tiers: { fast: ["p/x"] },
      markers: () => some("fast"),
      logger,
    })
    d.a = {}
    await ov.refresh({ reread: true })
    expect(h.agentModels().a).toEqual(orig)
  })
  test("thrown readDecl on refresh preserves the previous declaration and logs", async () => {
    const { logger, logs } = makeLogger()
    let fail = false
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true })
    const ov = await registerAgentOverlay(h.ctx, {
      readDecl: async () => {
        if (fail) throw new Error("EIO")
        return { tier: "fast" }
      },
      tiers: { fast: ["p/x"] },
      markers: () => some("fast"),
      logger,
    })
    expect(h.agentModels().a).toEqual(markerRef("fast"))
    fail = true
    await ov.refresh({ reread: true })
    expect(h.agentModels().a).toEqual(markerRef("fast"))
    const log = logs.find((l) => l.event === "agent_decl_unreadable")
    expect(log?.data.preserved).toBe(true)
  })
  test("readDecl returning undefined on refresh intentionally removes the overlay", async () => {
    const { logger } = makeLogger()
    let present = true
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true })
    const ov = await registerAgentOverlay(h.ctx, {
      readDecl: async () => (present ? { tier: "fast" } : undefined),
      tiers: { fast: ["p/x"] },
      markers: () => some("fast"),
      logger,
    })
    present = false
    await ov.refresh({ reread: true })
    expect(h.agentModels().a).toEqual(orig)
  })
  test("explicitly malformed declaration fails closed (overlay dropped), not preserved", async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { readAgentDecl } = await import("../src/config/agents")
    const root = await mkdtemp(join(tmpdir(), "mt-decl-"))
    try {
      const project = join(root, "project")
      await mkdir(join(project, "agent"), { recursive: true })
      const file = join(project, "agent", "a.md")
      await writeFile(file, "---\nmodelTier: fast\n---\n")
      const { logger, logs } = makeLogger()
      const h = fakeHost({ agents: ["a"], providers: {}, eager: true })
      const ov = await registerAgentOverlay(h.ctx, {
        readDecl: (agentID) =>
          readAgentDecl({ agentID, projectDir: project, globalDir: join(root, "g"), logger }),
        tiers: { fast: ["p/x"] },
        markers: () => some("fast"),
        logger,
      })
      expect(h.agentModels().a).toEqual(markerRef("fast"))
      await writeFile(file, "---\nmodelTier: 5\n---\n")
      await ov.refresh({ reread: true })
      expect(h.agentModels().a).toEqual(orig)
      expect(events(logs)).toContain("agent_decl_invalid")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  test("setTiers and marker changes take effect on the next reload", async () => {
    const { logger } = makeLogger()
    let markers = new Map<string, ModelRef>()
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true })
    const ov = await registerAgentOverlay(h.ctx, {
      readDecl: async () => ({ tier: "fast" }),
      tiers: { fast: ["p/x"] },
      markers: () => markers,
      logger,
    })
    expect(h.agentModels().a).toEqual(orig) // marker not registered yet
    markers = some("fast")
    await ov.refresh({ reread: false })
    expect(h.agentModels().a).toEqual(markerRef("fast"))
    await ov.setTiers({})
    expect(h.agentModels().a).toEqual(orig)
  })
  test("dispose is idempotent and later refresh is a no-op", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true })
    const ov = await registerAgentOverlay(h.ctx, { ...base(), logger })
    await ov.dispose()
    await ov.dispose()
    const before = h.counts().agentReloads
    await ov.refresh({ reread: true })
    expect(h.counts().agentReloads).toBe(before)
  })
  test("unreadable declaration leaves the agent untouched", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true })
    await registerAgentOverlay(h.ctx, {
      readDecl: async () => {
        throw new Error("boom")
      },
      tiers: { fast: ["p/x"] },
      markers: () => some("fast"),
      logger,
    })
    expect(h.agentModels().a).toEqual(orig)
    expect(events(logs)).toContain("agent_decl_unreadable")
  })
})
