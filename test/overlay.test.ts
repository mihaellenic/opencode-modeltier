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
const some = (...pairs: [string, string][]) =>
  new Map<string, ModelRef>(pairs.map(([t, p]) => [t, markerRef(t, p)]))

describe("applyAgentOverlay", () => {
  test("tier agent gets the registered marker", async () => {
    const s = setup({ a: { tier: "fast" } })
    await applyAgentOverlay(s.editor, {
      readDecl: s.readDecl,
      tiers: { fast: ["p/x"] },
      markers: some(["fast", "p"]),
      logger: s.logger,
    })
    expect(s.items[0].model).toEqual(markerRef("fast", "p"))
  })
  test("no-tier agent untouched", async () => {
    const s = setup({ a: { model: "p/m" }, b: undefined })
    await applyAgentOverlay(s.editor, {
      readDecl: s.readDecl,
      tiers: { fast: ["p/x"] },
      markers: some(["fast", "p"]),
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
      markers: some(["fast", "p"]),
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
        markers: some(["fast", "p"]),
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
      markers: some(["fast", "p"]),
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
      markers: some(["fast", "p"]),
      logger: s.logger,
    })
    expect(r).toBeUndefined()
    expect(s.items[0].model).toEqual(markerRef("fast", "p"))
    expect(s.items[1].model).toEqual(orig)
  })
})

type AgentEditor = Parameters<Parameters<Plugin.Context["agent"]["transform"]>[0]>[0]
type ModelEditor = Parameters<Parameters<Plugin.Context["model"]["transform"]>[0]>[0]
test("overlay functions accept the installed host editor types", () => {
  const check = (e: AgentEditor, m: ModelEditor) => {
    applyResolvedOverlay(e, { decls: new Map(), tiers: {}, markers: new Map(), logger: () => {} })
    return m.list("x").length
  }
  expect(typeof check).toBe("function")
})

// ---- fake host with a real-ish lifecycle: callbacks may be deferred and rerun on reload ----

type Cb<E> = (e: E) => void
function fakeHost(o: {
  agents: string[]
  providers: Record<string, string[]> // active providers -> real model ids
  eager?: boolean // run a transform callback synchronously at registration
  listFails?: boolean
}) {
  const modelCbs = new Set<Cb<any>>()
  const agentCbs = new Set<Cb<any>>()
  const registry = new Map<string, any>()
  let agentOut: any[] = []
  let agentReloads = 0
  let modelReloads = 0
  let agentRegs = 0
  const runModels = () => {
    registry.clear()
    for (const [p, ids] of Object.entries(o.providers))
      for (const id of ids) registry.set(`${p}/${id}`, { id, providerID: p, name: id })
    const editor = {
      list: (p?: string) =>
        [...registry.values()].filter((m) => p === undefined || m.providerID === p),
      get: (p: string, id: string) => registry.get(`${p}/${id}`),
      update(p: string, id: string, up: (m: any) => void) {
        if (!(p in o.providers)) return // cannot create an unavailable provider
        const m = registry.get(`${p}/${id}`) ?? { id, providerID: p }
        up(m)
        registry.set(`${p}/${id}`, m)
      },
    }
    for (const cb of [...modelCbs]) cb(editor)
  }
  const runAgents = () => {
    agentOut = o.agents.map((id) => ({ id, model: { ...orig } }))
    const editor = { list: () => agentOut }
    for (const cb of [...agentCbs]) cb(editor)
  }
  const ctx = {
    model: {
      async transform(cb: Cb<any>) {
        modelCbs.add(cb)
        if (o.eager) runModels()
        return { dispose: async () => void modelCbs.delete(cb) }
      },
      async reload() {
        modelReloads++
        runModels()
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
    agentModels: () => Object.fromEntries(agentOut.map((a) => [a.id, a.model])),
    counts: () => ({
      agentReloads,
      modelReloads,
      agentRegs,
      agentCbs: agentCbs.size,
      modelCbs: modelCbs.size,
    }),
    runModels,
    runAgents,
  }
}

describe("registerMarkers lifecycle", () => {
  test("registers under the first pool provider; dispose removes and clears the index", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: ["m"], b: ["n"] }, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x", "b/y"], slow: ["b/z"] }, { logger })
    expect([...reg.index().keys()].sort()).toEqual(["a/tier-fast", "b/tier-slow"])
    expect(h.registry.has("a/tier-fast")).toBe(true)
    expect(reg.markers().get("fast")).toEqual(markerRef("fast", "a"))
    await reg.dispose()
    expect(reg.index().size).toBe(0)
    expect(h.counts().modelCbs).toBe(0)
  })
  test("deferred callback: registration triggers a reload so markers exist when it returns", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: ["m"] } })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    expect(reg.index().get("a/tier-fast")).toBe("fast")
    expect(h.counts().modelReloads).toBe(1)
  })
  test("inactive first provider falls through to the next active one", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: { b: ["n"] }, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["off/x", "b/y"] }, { logger })
    expect(reg.markers().get("fast")).toEqual(markerRef("fast", "b"))
    expect(h.registry.has("off/tier-fast")).toBe(false)
    expect(events(logs)).toContain("marker_provider_inactive")
  })
  test("no active provider: no marker, tier reported unavailable", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: {}, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["off/x"] }, { logger })
    expect(reg.markers().size).toBe(0)
    expect(reg.index().size).toBe(0)
    expect(events(logs)).toContain("marker_unavailable")
  })
  test("never overwrites an existing real model; it stays a normal model", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: ["tier-fast"], b: ["n"] }, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x", "b/y"] }, { logger })
    expect(h.registry.get("a/tier-fast").name).toBe("tier-fast") // untouched
    expect(reg.markers().get("fast")).toEqual(markerRef("fast", "b"))
    expect(parseMarker({ providerID: "a", id: "tier-fast" }, reg.index())).toBeUndefined()
    expect(events(logs)).toContain("marker_collision")
  })
  test("collision with every candidate provider leaves the tier unavailable", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: ["tier-fast"] }, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    expect(reg.markers().size).toBe(0)
    expect(h.registry.get("a/tier-fast").name).toBe("tier-fast")
  })
  test("other models sharing the prefix are not markers", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({
      agents: [],
      providers: { a: ["tier-other", "tier-fast-v2"] },
      eager: true,
    })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    expect([...reg.index().keys()]).toEqual(["a/tier-fast"])
    expect(parseMarker({ providerID: "a", id: "tier-other" }, reg.index())).toBeUndefined()
    expect(parseMarker({ providerID: "a", id: "tier-fast-v2" }, reg.index())).toBeUndefined()
  })
  test("reload reruns idempotently and does not treat its own marker as a collision", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: ["m"] }, eager: true })
    const reg = await registerMarkers(h.ctx, { fast: ["a/x"] }, { logger })
    h.runModels()
    h.runModels()
    expect(reg.index().get("a/tier-fast")).toBe("fast")
    expect(events(logs)).not.toContain("marker_collision")
  })
  test("setTiers re-registers, reports changes, and drops removed tiers", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: [], providers: { a: ["m"] }, eager: true })
    let changes = 0
    const reg = await registerMarkers(
      h.ctx,
      { fast: ["a/x"] },
      { logger, onChange: () => void changes++ },
    )
    await reg.setTiers({ slow: ["a/y"] })
    await Promise.resolve()
    expect([...reg.index().keys()]).toEqual(["a/tier-slow"])
    expect(h.registry.has("a/tier-fast")).toBe(false)
    expect(changes).toBe(1)
  })
})

describe("registerAgentOverlay lifecycle", () => {
  const decls: Record<string, AgentDecl | undefined> = { a: { tier: "fast" }, b: { model: "p/m" } }
  const base = () => ({
    readDecl: async (id: string) => decls[id],
    tiers: { fast: ["p/x"] },
    markers: () => some(["fast", "p"]),
  })

  test("eager host: decls are pre-read via list(); one registration, no probe", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: ["a", "b"], providers: {}, eager: true })
    const ov = await registerAgentOverlay(h.ctx, { ...base(), logger })
    expect(h.agentModels()).toEqual({ a: markerRef("fast", "p"), b: orig })
    expect(h.counts().agentRegs).toBe(1)
    await ov.dispose()
    expect(h.counts().agentCbs).toBe(0)
  })
  test("deferred host: callback is not required to run during registration", async () => {
    const { logger } = makeLogger()
    const h = fakeHost({ agents: ["a", "b"], providers: {} })
    const ov = await registerAgentOverlay(h.ctx, { ...base(), logger })
    // registration made sure the overlay is applied (one reload), without any probe
    expect(h.agentModels()).toEqual({ a: markerRef("fast", "p"), b: orig })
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
      markers: () => some(["fast", "p"]),
      logger,
    })
    await ov.refresh({ reread: false }) // drains pending sync
    expect(h.agentModels()).toEqual({ a: markerRef("fast", "p"), late: markerRef("fast", "p") })
  })
  test("list() failure is logged and the callback still discovers agents", async () => {
    const { logger, logs } = makeLogger()
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true, listFails: true })
    const ov = await registerAgentOverlay(h.ctx, { ...base(), logger })
    await ov.refresh({ reread: false })
    expect(events(logs)).toContain("agent_list_failed")
    expect(h.agentModels().a).toEqual(markerRef("fast", "p"))
  })
  test("refresh({reread:true}) picks up changed declarations", async () => {
    const { logger } = makeLogger()
    const d: Record<string, AgentDecl> = { a: { tier: "fast" } }
    const h = fakeHost({ agents: ["a"], providers: {}, eager: true })
    const ov = await registerAgentOverlay(h.ctx, {
      readDecl: async (id) => d[id],
      tiers: { fast: ["p/x"] },
      markers: () => some(["fast", "p"]),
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
      markers: () => some(["fast", "p"]),
      logger,
    })
    expect(h.agentModels().a).toEqual(markerRef("fast", "p"))
    fail = true
    await ov.refresh({ reread: true })
    expect(h.agentModels().a).toEqual(markerRef("fast", "p"))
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
      markers: () => some(["fast", "p"]),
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
        markers: () => some(["fast", "p"]),
        logger,
      })
      expect(h.agentModels().a).toEqual(markerRef("fast", "p"))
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
    markers = some(["fast", "p"])
    await ov.refresh({ reread: false })
    expect(h.agentModels().a).toEqual(markerRef("fast", "p"))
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
      markers: () => some(["fast", "p"]),
      logger,
    })
    expect(h.agentModels().a).toEqual(orig)
    expect(events(logs)).toContain("agent_decl_unreadable")
  })
})
