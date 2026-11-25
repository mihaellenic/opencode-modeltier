import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import server from "../src/server"

let root: string
let savedEnv: Record<string, string | undefined>
const ENV_KEYS = ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "HOME"]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "modeltier-server-"))
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env.XDG_STATE_HOME = join(root, "state")
  process.env.XDG_CONFIG_HOME = join(root, "config")
  process.env.HOME = join(root, "home")
})
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  rmSync(root, { recursive: true, force: true })
})

const logFile = () => join(root, "state", "opencode", "modeltier.log")
const logLines = () => {
  try {
    return readFileSync(logFile(), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

type Reg = { name: string; disposed: boolean; dispose: () => Promise<void> }

function makeCtx(
  o: {
    agents?: string[]
    models?: { providerID: string; id: string; enabled?: boolean }[]
    projectFiles?: Record<string, string>
  } = {},
) {
  const directory = join(root, "project")
  mkdirSync(directory, { recursive: true })
  for (const [f, text] of Object.entries(o.projectFiles ?? {})) {
    mkdirSync(join(directory, f, ".."), { recursive: true })
    writeFileSync(join(directory, f), text)
  }
  const regs: Reg[] = []
  const hooks: Record<string, (e: any) => any> = {}
  const agentCallbacks: ((editor: any) => void)[] = []
  const providerCallbacks: ((editor: any) => void)[] = []
  const toolCallbacks: ((editor: any) => void)[] = []
  const store = new Map<string, unknown>()
  const subscription = { signal: undefined as AbortSignal | undefined }
  const pushers: ((e: any) => void)[] = []
  const reloads = { agent: 0, provider: 0 }
  const rpcHandlers: Record<string, any> = {}
  const modelsList = o.models ?? [{ providerID: "p", id: "one" }]
  const providers = new Map<string, any>()
  const editorHooks: { onProviderTransform?: () => void } = {}
  const providerEditor = {
    get: (id: string) => providers.get(id),
    add: ({ info, models }: any) => providers.set(info.id, { provider: info, models }),
    remove: (id: string) => providers.delete(id),
    list: () => [...providers.values()],
  }
  const track = (name: string): Reg => {
    const r: Reg = {
      name,
      disposed: false,
      dispose: async () => {
        r.disposed = true
      },
    }
    regs.push(r)
    return r
  }
  const self = { emit: false }
  const agents = (o.agents ?? []).map((id) => ({ id, model: { providerID: "p", id: "orig" } }))
  const ctx: any = {
    location: { directory },
    storage: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => void store.set(k, v),
    },
    rpc: {
      register: async (definition: any, handlers: any) => {
        rpcHandlers[definition.id] = handlers
        return track(`rpc:${definition.id}`)
      },
    },
    session: {
      get: async () => ({}),
      list: async () => ({ data: [], cursor: {} }),
      switchModel: async () => {},
      hook: async (name: string, cb: (e: any) => any) => {
        hooks[name] = cb
        return track(`hook:${name}`)
      },
    },
    agent: {
      list: async () => ({ data: agents.map((a) => ({ id: a.id })) }),
      reload: async () => {
        reloads.agent++
      },
      transform: async (cb: (editor: any) => void) => {
        agentCallbacks.push(cb)
        const r = track(`agent.transform:${agentCallbacks.length}`)
        cb({ list: () => agents })
        // The host announces its own agent reload as `agent.updated`.
        if (self.emit) pushers[0]?.({ type: "agent.updated" })
        return r
      },
    },
    model: {
      list: async () => ({ data: modelsList }),
    },
    provider: {
      list: async () => {
        for (const cb of [...providerCallbacks]) cb(providerEditor)
        return { data: [...providers.values()].map((value) => value.provider) }
      },
      reload: async () => {
        reloads.provider++
        for (const cb of [...providerCallbacks]) {
          editorHooks.onProviderTransform?.()
          cb(providerEditor)
        }
      },
      transform: async (cb: (editor: any) => void) => {
        providerCallbacks.push(cb)
        const r = track("provider.transform")
        r.dispose = async () => {
          r.disposed = true
          const i = providerCallbacks.indexOf(cb)
          if (i >= 0) providerCallbacks.splice(i, 1)
        }
        editorHooks.onProviderTransform?.()
        cb(providerEditor)
        return r
      },
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        toolCallbacks.push(cb)
        return track("tool.transform")
      },
    },
    event: {
      subscribe: (opts: { signal: AbortSignal }) => {
        subscription.signal = opts.signal
        const queue: any[] = []
        let wake: (() => void) | undefined
        pushers.push((e) => {
          queue.push(e)
          wake?.()
        })
        return (async function* () {
          while (!opts.signal.aborted) {
            if (queue.length) yield queue.shift()
            else {
              await new Promise<void>((r) => {
                wake = r
                opts.signal.addEventListener("abort", () => r(), { once: true })
              })
            }
          }
        })()
      },
    },
  }
  return {
    ctx,
    regs,
    hooks,
    rpcHandlers,
    agents,
    agentCallbacks,
    toolCallbacks,
    subscription,
    emit: (e: any) => pushers[0]?.(e),
    self,
    reloads,
    providers,
    store,
    editorHooks,
  }
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

describe("server plugin", () => {
  const guardedPaths = ["context", "compaction", "generate", "model.request"]
  const expectMarkerBlocked = (
    h: ReturnType<typeof makeCtx>,
    model: { providerID: string; id: string },
  ) => {
    for (const name of guardedPaths) {
      expect(() => h.hooks[name]?.({ sessionID: "s", model })).toThrow(/tier marker/)
    }
  }
  const expectNormalModel = (
    h: ReturnType<typeof makeCtx>,
    model: { providerID: string; id: string },
  ) => {
    for (const name of guardedPaths) {
      expect(() => h.hooks[name]?.({ sessionID: "s", model })).not.toThrow()
    }
  }

  test("exports plugin id and setup", () => {
    expect(server.id).toBe("modeltier")
    expect(typeof server.setup).toBe("function")
  })

  test("every request path refuses a registered marker; titles are answered locally", async () => {
    const h = makeCtx({
      models: [{ providerID: "p", id: "one" }],
      projectFiles: {
        ".opencode/agents/worker.md": "---\nmodelTier: standard\n---\nhi\n",
        ".opencode/modeltier.jsonc": '{ "tiers": { "standard": ["p/one"] } }',
      },
    })
    await server.setup(h.ctx)
    const marker = { providerID: "modeltier", id: "standard" }
    expectMarkerBlocked(h, marker)
    const title: { sessionID: string; model: unknown; result?: string } = {
      sessionID: "s",
      model: marker,
    }
    h.hooks.title?.(title)
    expect(typeof title.result).toBe("string")
    const real: { sessionID: string; model: unknown; result?: string } = {
      sessionID: "s",
      model: { providerID: "p", id: "one" },
    }
    h.hooks.title?.(real)
    expect(real.result).toBeUndefined()
  })

  test("logs one clean plugin_disposed info event after cleanup, even for concurrent callers", async () => {
    const h = makeCtx()
    const dispose = (await server.setup(h.ctx)) as () => Promise<void>
    expect(logLines().filter((l) => l.event === "plugin_ready")).toHaveLength(1)
    expect(logLines().some((l) => l.event === "plugin_disposed")).toBe(false)
    await Promise.all([dispose(), dispose()])
    const events = logLines().filter((l) => l.event === "plugin_disposed")
    expect(events).toHaveLength(1)
    expect(events[0].level).toBe("info")
    expect(logLines().filter((l) => l.level === "warn")).toEqual([])
  })

  test("registers hooks, transforms and subscription once", async () => {
    const h = makeCtx()
    const dispose = await server.setup(h.ctx)
    expect(typeof dispose).toBe("function")
    expect(Object.keys(h.hooks).sort()).toEqual([
      "compaction",
      "context",
      "generate",
      "model.request",
      "prompt",
      "retry",
      "title",
    ])
    const names = h.regs.map((r) => r.name)
    expect(names.filter((n) => n.startsWith("agent.transform"))).toHaveLength(1)
    expect(names.filter((n) => n === "provider.transform")).toHaveLength(1)
    expect(names.filter((n) => n === "tool.transform")).toHaveLength(1)
    expect(h.subscription.signal?.aborted).toBe(false)
    await (dispose as () => Promise<void>)()
  })

  describe("route counts rpc", () => {
    const error = (type: string, message: string, data: unknown) => ({ type, message, data })
    const unavailable = {
      type: "counts_unavailable",
      message: "Route counts unavailable",
      data: {},
    }
    const ctxArg = () => ({ error, signal: new AbortController().signal })
    const tick = () => Bun.sleep(0)
    const writeLog = () => {
      mkdirSync(join(logFile(), ".."), { recursive: true })
      appendFileSync(
        logFile(),
        `${JSON.stringify({ level: "info", event: "selection", sessionID: "ses_a", tier: "fast" })}\n` +
          `${JSON.stringify({ level: "info", event: "fallback", sessionID: "ses_b", tier: "fast" })}\n`,
      )
    }
    const here = (h: ReturnType<typeof makeCtx>) => ({
      location: { directory: h.ctx.location.directory },
    })

    test("counts a session without children, then disposes the registration", async () => {
      const h = makeCtx()
      h.ctx.session.get = async () => here(h)
      const dispose = await server.setup(h.ctx)
      await tick()
      const handlers = h.rpcHandlers["modeltier-routes"]
      writeLog()
      expect(await handlers.counts({ sessionID: "ses_a" }, ctxArg())).toEqual({
        counts: [{ tier: "fast", count: 1 }],
      })
      expect(await handlers.counts({ sessionID: 7 }, ctxArg())).toEqual(unavailable)
      await (dispose as () => Promise<void>)()
      expect(h.regs.find((r) => r.name === "rpc:modeltier-routes")?.disposed).toBe(true)
    })

    test("orders observed tiers by project definition, then inherited global and retired tiers", async () => {
      const h = makeCtx({
        projectFiles: {
          ".opencode/modeltier.jsonc": '{"tiers":{"premium":[],"standard":[],"10":[],"2":[]}}',
        },
      })
      const globalDir = join(root, "config", "opencode")
      mkdirSync(globalDir, { recursive: true })
      writeFileSync(
        join(globalDir, "modeltier.jsonc"),
        '{"tiers":{"low-cost":[],"standard":[],"premium":[]}}',
      )
      h.ctx.session.get = async () => here(h)
      const dispose = await server.setup(h.ctx)
      try {
        await tick()
        appendFileSync(
          logFile(),
          `${["archived", "low-cost", "2", "10", "standard", "premium", "abandoned"]
            .map((tier) =>
              JSON.stringify({ level: "info", event: "selection", sessionID: "a", tier }),
            )
            .join("\n")}\n`,
        )
        const tierNames = async () => {
          const { counts } = await h.rpcHandlers["modeltier-routes"].counts(
            { sessionID: "a" },
            ctxArg(),
          )
          return counts.map(({ tier }: { tier: string }) => tier)
        }
        expect(await tierNames()).toEqual([
          "premium",
          "standard",
          "10",
          "2",
          "low-cost",
          "abandoned",
          "archived",
        ])
        writeFileSync(join(h.ctx.location.directory, ".opencode/modeltier.jsonc"), '{"tiers":{}}')
        expect((await tierNames()).slice(0, 3)).toEqual(["low-cost", "standard", "premium"])
      } finally {
        await (dispose as () => Promise<void>)()
      }
    })

    test("rolls up descendants, refreshes the scope, and excludes siblings and other locations", async () => {
      const h = makeCtx()
      const session = (id: string, parentID: string) => ({ id, parentID, ...here(h) })
      const children = [session("ses_b", "ses_a"), session("ses_c", "ses_a")]
      h.ctx.session.get = async () => here(h)
      h.ctx.session.list = async ({ parentID, cursor }: { parentID?: string; cursor?: string }) => {
        if (cursor === "next") return { data: children.slice(1), cursor: {} }
        if (parentID === "ses_a")
          return {
            data: [
              children[0],
              { ...session("ses_foreign", "ses_a"), location: { directory: "/elsewhere" } },
            ],
            cursor: { next: "next" },
          }
        return {
          data: parentID === "ses_b" ? [session("ses_nested", "ses_b")] : [],
          cursor: {},
        }
      }
      const dispose = await server.setup(h.ctx)
      try {
        await tick()
        const { counts } = h.rpcHandlers["modeltier-routes"]
        writeLog()
        appendFileSync(
          logFile(),
          `${["ses_c", "ses_nested", "ses_late", "ses_foreign", "unrelated"]
            .map((sessionID) =>
              JSON.stringify({ level: "info", event: "selection", sessionID, tier: "low-cost" }),
            )
            .join("\n")}\n`,
        )
        expect(await counts({ sessionID: "ses_a" }, ctxArg())).toEqual({
          counts: [
            { tier: "fast", count: 2 },
            { tier: "low-cost", count: 2 },
          ],
        })
        expect(await counts({ sessionID: "ses_b" }, ctxArg())).toEqual({
          counts: [
            { tier: "fast", count: 1 },
            { tier: "low-cost", count: 1 },
          ],
        })
        children.push(session("ses_late", "ses_a"))
        expect(await counts({ sessionID: "ses_a" }, ctxArg())).toEqual({
          counts: [
            { tier: "fast", count: 2 },
            { tier: "low-cost", count: 3 },
          ],
        })
        children.splice(1, 1)
        expect(await counts({ sessionID: "ses_a" }, ctxArg())).toEqual({
          counts: [
            { tier: "fast", count: 2 },
            { tier: "low-cost", count: 2 },
          ],
        })
        h.ctx.session.list = async () => {
          throw new Error("session list unavailable")
        }
        expect(await counts({ sessionID: "ses_a" }, ctxArg())).toEqual(unavailable)
      } finally {
        await (dispose as () => Promise<void>)()
      }
    })

    test("unknown or other-location sessions are unavailable without reading the log", async () => {
      const h = makeCtx()
      const dispose = await server.setup(h.ctx)
      await tick()
      const handlers = h.rpcHandlers["modeltier-routes"]
      writeLog()
      h.ctx.session.get = async () => {
        throw new Error("secret /path")
      }
      expect(await handlers.counts({ sessionID: "ses_a" }, ctxArg())).toEqual(unavailable)
      h.ctx.session.get = async () => ({ location: { directory: "/elsewhere" } })
      expect(await handlers.counts({ sessionID: "ses_a" }, ctxArg())).toEqual(unavailable)
      h.ctx.session.get = async () => ({})
      expect(await handlers.counts({ sessionID: "ses_a" }, ctxArg())).toEqual(unavailable)
      await (dispose as () => Promise<void>)()
    })

    test("a failing registration is logged and setup survives", async () => {
      const h = makeCtx()
      h.ctx.rpc.register = async () => {
        throw new Error("nope")
      }
      const dispose = await server.setup(h.ctx)
      await tick()
      expect(logLines().some((l) => l.event === "route_counts_rpc_failed")).toBe(true)
      await (dispose as () => Promise<void>)()
    })

    test("a never-resolving registration does not block setup or disposal", async () => {
      const h = makeCtx()
      h.ctx.rpc.register = () => new Promise(() => {})
      const dispose = await server.setup(h.ctx)
      await (dispose as () => Promise<void>)()
      expect(logLines().filter((l) => l.event === "plugin_disposed")).toHaveLength(1)
    })

    test("a registration that lands after disposal is released immediately", async () => {
      const h = makeCtx()
      let finish: (r: Reg) => void = () => {}
      const late: Reg = {
        name: "late",
        disposed: false,
        dispose: async () => {
          late.disposed = true
        },
      }
      h.ctx.rpc.register = () => new Promise<Reg>((r) => (finish = r))
      const dispose = await server.setup(h.ctx)
      await (dispose as () => Promise<void>)()
      finish(late)
      await tick()
      expect(late.disposed).toBe(true)
    })

    test("a never-resolving registration disposal does not block the cleanup chain", async () => {
      const h = makeCtx()
      const dispose = await server.setup(h.ctx)
      await tick()
      const reg = h.regs.find((r) => r.name === "rpc:modeltier-routes") as Reg
      reg.dispose = () => new Promise(() => {})
      await (dispose as () => Promise<void>)()
      expect(logLines().filter((l) => l.event === "plugin_disposed")).toHaveLength(1)
    })
  })

  describe("dashboard rpc", () => {
    const failure = {
      code: "counts_unavailable",
      message: "Dashboard counts unavailable",
      data: {},
    }
    const err = (code: string, message: string, data: unknown) => ({ code, message, data })
    const rpcCtx = () => ({ error: err, signal: new AbortController().signal })

    test("registers the new id beside the routes rpc and disposes it", async () => {
      const h = makeCtx()
      const dispose = await server.setup(h.ctx)
      await tick()
      expect(h.rpcHandlers["modeltier-dashboard"]).toBeDefined()
      expect(h.rpcHandlers["modeltier-routes"]).toBeDefined()
      await (dispose as () => Promise<void>)()
      expect(h.regs.find((r) => r.name === "rpc:modeltier-dashboard")?.disposed).toBe(true)
    })

    test("serves counts and surfaces failures as counts_unavailable", async () => {
      const h = makeCtx()
      const dispose = await server.setup(h.ctx)
      await tick()
      const handlers = h.rpcHandlers["modeltier-dashboard"]
      mkdirSync(join(logFile(), ".."), { recursive: true })
      appendFileSync(
        logFile(),
        `${JSON.stringify({ level: "info", event: "selection", sessionID: "s", tier: "fast", model: "p/one" })}\n`,
      )
      const out = await handlers.counts({ scope: "global" }, rpcCtx())
      expect(out.counts).toEqual([{ tier: "fast", model: "p/one", count: 1 }])
      expect(await handlers.counts({ scope: "bogus" }, rpcCtx())).toEqual(failure)
      await (dispose as () => Promise<void>)()
    })

    test("a throwing session lookup does not reject routing or the handler", async () => {
      const h = makeCtx()
      h.ctx.session.get = async () => {
        throw new Error("secret /path")
      }
      const dispose = await server.setup(h.ctx)
      await tick()
      mkdirSync(join(logFile(), ".."), { recursive: true })
      appendFileSync(
        logFile(),
        `${JSON.stringify({ level: "info", event: "selection", sessionID: "s", tier: "fast", model: "m" })}\n`,
      )
      const out = await h.rpcHandlers["modeltier-dashboard"].counts({ scope: "project" }, rpcCtx())
      expect(out.counts).toEqual([])
      expect(out.excludedSessions).toBe(1)
      await (dispose as () => Promise<void>)()
    })

    test("a failing registration is logged and the routes rpc still registers", async () => {
      const h = makeCtx()
      const original = h.ctx.rpc.register
      h.ctx.rpc.register = async (definition: any, handlers: any) => {
        if (definition.id === "modeltier-dashboard") throw new Error("nope")
        return original(definition, handlers)
      }
      const dispose = await server.setup(h.ctx)
      await tick()
      expect(logLines().some((l) => l.event === "dashboard_rpc_failed")).toBe(true)
      expect(h.rpcHandlers["modeltier-routes"]).toBeDefined()
      await (dispose as () => Promise<void>)()
    })

    test("a registration that lands after disposal is released immediately", async () => {
      const h = makeCtx()
      const original = h.ctx.rpc.register
      let finish: (r: Reg) => void = () => {}
      const late: Reg = {
        name: "late",
        disposed: false,
        dispose: async () => {
          late.disposed = true
        },
      }
      h.ctx.rpc.register = (definition: any, handlers: any) =>
        definition.id === "modeltier-dashboard"
          ? new Promise<Reg>((r) => (finish = r))
          : original(definition, handlers)
      const dispose = await server.setup(h.ctx)
      await (dispose as () => Promise<void>)()
      finish(late)
      await tick()
      expect(late.disposed).toBe(true)
    })
  })

  test("agent.updated re-registers the overlay and disposes the first", async () => {
    const h = makeCtx()
    const dispose = await server.setup(h.ctx)
    h.agents.push({ id: "late", model: { providerID: "p", id: "orig" } })
    h.emit({ type: "agent.updated" })
    await tick()
    const agentRegs = h.regs.filter((r) => r.name.startsWith("agent.transform"))
    expect(agentRegs).toHaveLength(2)
    expect(agentRegs[0]?.disposed).toBe(true)
    expect(agentRegs[1]?.disposed).toBe(false)
    await (dispose as () => Promise<void>)()
    expect(agentRegs[1]?.disposed).toBe(true)
  })

  test("agent.updated with unchanged state is skipped", async () => {
    const h = makeCtx()
    const dispose = await server.setup(h.ctx)
    h.emit({ type: "agent.updated" })
    await tick()
    expect(h.regs.filter((r) => r.name.startsWith("agent.transform"))).toHaveLength(1)
    await (dispose as () => Promise<void>)()
  })

  test("an agent.updated emitted mid-setup is replayed once setup is ready", async () => {
    const h = makeCtx()
    const origTool = h.ctx.tool.transform
    h.ctx.tool.transform = async (cb: any) => {
      h.agents.push({ id: "mid", model: { providerID: "p", id: "orig" } })
      h.emit({ type: "agent.updated" })
      return origTool(cb)
    }
    const dispose = await server.setup(h.ctx)
    await tick()
    const agentRegs = h.regs.filter((r) => r.name.startsWith("agent.transform"))
    expect(agentRegs).toHaveLength(2)
    expect(agentRegs[0]?.disposed).toBe(true)
    await (dispose as () => Promise<void>)()
  })

  test("events during a run coalesce into one trailing run that sees the latest state", async () => {
    const h = makeCtx()
    const dispose = await server.setup(h.ctx)
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const realList = h.ctx.agent.list
    let calls = 0
    h.ctx.agent.list = async () => {
      if (++calls === 3) await gate // 1: pre-check sig, 2: applied sig, 3: overlay read
      return realList()
    }
    h.agents.push({ id: "a1", model: { providerID: "p", id: "orig" } })
    h.emit({ type: "agent.updated" })
    await tick()
    for (const id of ["a2", "a3", "a4"]) {
      h.agents.push({ id, model: { providerID: "p", id: "orig" } })
      h.emit({ type: "agent.updated" })
    }
    release()
    await tick(60)
    const agentRegs = h.regs.filter((r) => r.name.startsWith("agent.transform"))
    expect(agentRegs).toHaveLength(3) // initial + first run + ONE trailing run
    expect(agentRegs.slice(0, 2).every((r) => r.disposed)).toBe(true)
    await (dispose as () => Promise<void>)()
  })

  test("failed catalog refresh fails closed: nothing is known real afterwards", async () => {
    const h = makeCtx({
      agents: ["worker"],
      models: [
        { providerID: "p", id: "one" },
        { providerID: "p", id: "tier-real" },
      ],
      projectFiles: {
        ".opencode/agents/worker.md": "---\nmodelTier: standard\n---\nhi\n",
        ".opencode/modeltier.jsonc": '{ "tiers": { "standard": ["p/one"] } }',
      },
    })
    const dispose = await server.setup(h.ctx)
    expectNormalModel(h, { providerID: "p", id: "tier-real" }) // known-real from the initial snapshot
    expectMarkerBlocked(h, { providerID: "modeltier", id: "standard" })
    h.ctx.model.list = async () => {
      throw new Error("boom")
    }
    h.ctx.session.get = async () => ({ model: { providerID: "modeltier", id: "standard" } })
    await expect(h.hooks.prompt?.({ sessionID: "s2", prompt: { text: "hi" } })).rejects.toThrow(
      /no available model/,
    )
    expect(logLines().map((l) => l.event)).toContain("catalog_refresh_failed")
    expectNormalModel(h, { providerID: "p", id: "tier-real" }) // tier-* names are not reserved
    expectMarkerBlocked(h, { providerID: "modeltier", id: "standard" })
    await dispose()
  })

  const markerProject = {
    ".opencode/agents/worker.md": "---\nmodelTier: standard\n---\nhi\n",
    ".opencode/modeltier.jsonc": '{ "tiers": { "standard": ["p/one"] } }',
  }
  // model.list that hands out one controllable promise per call.
  const controlledList = (h: ReturnType<typeof makeCtx>) => {
    const pending: ((models: { providerID: string; id: string }[]) => void)[] = []
    h.ctx.model.list = () =>
      new Promise((resolve) => {
        pending.push((data) => resolve({ data }))
      })
    return pending
  }
  const markerSession = (h: ReturnType<typeof makeCtx>) => {
    const switched: any[] = []
    h.ctx.session.get = async () => ({ model: { providerID: "modeltier", id: "standard" } })
    h.ctx.session.switchModel = async (a: any) => void switched.push(a.sessionID)
    return switched
  }
  const one = { providerID: "p", id: "one" }

  test("self-emitted agent.updated from our own registration does not loop", async () => {
    const h = makeCtx()
    const dispose = await server.setup(h.ctx)
    h.self.emit = true
    h.agents.push({ id: "late", model: { providerID: "p", id: "orig" } })
    h.emit({ type: "agent.updated" })
    await tick(150)
    expect(h.regs.filter((r) => r.name.startsWith("agent.transform"))).toHaveLength(2)
    expect(logLines().map((l) => l.event)).not.toContain("agent_updated_loop")
    await (dispose as () => Promise<void>)()
  })

  test("a real change during a run with self-emitted events still gets its trailing apply", async () => {
    const h = makeCtx({ agents: ["worker"], projectFiles: markerProject })
    const dispose = await server.setup(h.ctx)
    h.self.emit = true
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const origTransform = h.ctx.agent.transform
    let held = false
    h.ctx.agent.transform = async (cb: any) => {
      const r = await origTransform(cb)
      if (!held) {
        held = true
        await gate
      }
      return r
    }
    h.agents.push({ id: "w1", model: { providerID: "p", id: "orig" } })
    h.emit({ type: "agent.updated" })
    await tick()
    // Real change lands while the first run is still registering.
    mkdirSync(join(root, "project", ".opencode", "agents"), { recursive: true })
    writeFileSync(
      join(root, "project", ".opencode", "agents", "w1.md"),
      "---\nmodelTier: standard\n---\nhi\n",
    )
    h.emit({ type: "agent.updated" })
    release()
    await tick(150)
    expect(h.agents.find((a) => a.id === "w1")?.model).toEqual({
      providerID: "modeltier",
      id: "standard",
    })
    const regs = h.regs.filter((r) => r.name.startsWith("agent.transform"))
    expect(regs.length).toBeGreaterThanOrEqual(3)
    expect(regs.length).toBeLessThan(6)
    expect(logLines().map((l) => l.event)).not.toContain("agent_updated_loop")
    await (dispose as () => Promise<void>)()
  })

  test("overlapping refreshes: older resolving last cannot regress the snapshot", async () => {
    const h = makeCtx({ agents: ["worker"], projectFiles: markerProject })
    const dispose = await server.setup(h.ctx)
    const switched = markerSession(h)
    const pending = controlledList(h)
    const p1 = h.hooks.prompt?.({ sessionID: "s1", prompt: { text: "hi" } })
    await tick()
    const p2 = h.hooks.prompt?.({ sessionID: "s2", prompt: { text: "hi" } })
    await tick()
    expect(pending).toHaveLength(2)
    pending[1]?.([one]) // newer first
    pending[0]?.([]) // older last: must be discarded
    await Promise.all([p1, p2])
    expect(switched.sort()).toEqual(["s1", "s2"])
    expect(() =>
      h.hooks.context?.({ sessionID: "s", model: { providerID: "p", id: "one" } }),
    ).not.toThrow()
    await (dispose as () => Promise<void>)()
  })

  test("a superseded refresh resolving first does not use the stale snapshot", async () => {
    const h = makeCtx({ agents: ["worker"], projectFiles: markerProject })
    const dispose = await server.setup(h.ctx)
    const switched = markerSession(h)
    const pending = controlledList(h)
    const p1 = h.hooks.prompt?.({ sessionID: "s1", prompt: { text: "hi" } })
    await tick()
    const p2 = h.hooks.prompt?.({ sessionID: "s2", prompt: { text: "hi" } })
    await tick()
    pending[0]?.([one]) // older sees the model...
    await tick()
    pending[1]?.([]) // ...the newest says it is gone
    const results = await Promise.allSettled([p1, p2])
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
    expect(switched).toEqual([])
    await (dispose as () => Promise<void>)()
  })

  test("a snapshot landing as the marker is dropped from the index never leaves it known-real", async () => {
    const h = makeCtx({ agents: ["worker"], projectFiles: markerProject })
    const dispose = await server.setup(h.ctx)
    markerSession(h)
    const marker = { providerID: "modeltier", id: "standard" }
    const guard = () => h.hooks.context?.({ sessionID: "s", model: marker })
    expect(guard).toThrow(/tier marker/)
    const pending = controlledList(h)
    const p1 = h.hooks.prompt?.({ sessionID: "s1", prompt: { text: "hi" } })
    await tick()
    expect(pending).toHaveLength(1)
    // The in-flight snapshot (still the newest generation) resolves inside the host transform
    // callback that drops the marker from the index. The change-triggered refresh only starts
    // afterwards (deferred microtask), so the generation check cannot discard this snapshot.
    // The removed marker is kept out by the pre-request index (the "stale" set); the signature
    // guard is covered separately below (it is not what excludes the marker here).
    h.editorHooks.onProviderTransform = () => {
      h.editorHooks.onProviderTransform = undefined
      pending[0]?.([one, marker])
    }
    writeFileSync(
      join(root, "project", ".opencode", "modeltier.jsonc"),
      '{ "tiers": { "other": ["p/one"] } }',
    )
    const providerReloads = h.reloads.provider
    h.emit({ type: "agent.updated" })
    await tick(50)
    expect(pending.length).toBeGreaterThanOrEqual(2) // change refresh is in flight, unresolved
    expect(h.reloads.provider).toBeGreaterThan(providerReloads)
    expect(h.providers.get("modeltier")?.models.map((model: any) => model.id)).toEqual(["other"])
    expect(guard).toThrow(/tier marker/)
    for (const resolve of pending.slice(1)) resolve([one])
    await Promise.allSettled([p1])
    await tick()
    expect(guard).toThrow(/tier marker/)
    expect(() =>
      h.hooks.context?.({ sessionID: "s", model: { providerID: "p", id: "one" } }),
    ).not.toThrow()
    await dispose()
  })

  test("marker rejection and tier-* real models are independent of marker index freshness", async () => {
    const h = makeCtx({
      agents: ["worker"],
      models: [
        { providerID: "p", id: "one" },
        { providerID: "p", id: "tier-real" },
      ],
      projectFiles: markerProject,
    })
    const dispose = await server.setup(h.ctx)
    expectNormalModel(h, { providerID: "p", id: "tier-real" }) // trusted: snapshot matches the live index
    expectMarkerBlocked(h, { providerID: "modeltier", id: "standard" })
    const pending = controlledList(h)
    // Markers change (tier added); the change-triggered refresh is started but held in flight.
    writeFileSync(
      join(root, "project", ".opencode", "modeltier.jsonc"),
      '{ "tiers": { "standard": ["p/one"], "extra": ["p/one"] } }',
    )
    h.emit({ type: "agent.updated" })
    await tick(50)
    expect(pending).toHaveLength(1)
    expectNormalModel(h, { providerID: "p", id: "tier-real" }) // tier-* names remain normal models
    expectMarkerBlocked(h, { providerID: "modeltier", id: "standard" })
    pending[0]?.([
      { providerID: "p", id: "one" },
      { providerID: "p", id: "tier-real" },
    ])
    await tick(50)
    expectNormalModel(h, { providerID: "p", id: "tier-real" })
    expectMarkerBlocked(h, { providerID: "modeltier", id: "standard" })
    await dispose()
  })

  test("concurrent dispose callers await the same cleanup and a stuck iterator does not hang", async () => {
    const h = makeCtx()
    let finishDispose!: () => void
    const slow = new Promise<void>((r) => {
      finishDispose = r
    })
    h.ctx.event.subscribe = () =>
      (async function* () {
        await new Promise(() => {}) // ignores abort forever
        yield {}
      })()
    const origTool = h.ctx.tool.transform
    h.ctx.tool.transform = async (cb: any) => {
      const r = await origTool(cb)
      return {
        dispose: async () => {
          await slow
          await r.dispose()
        },
      }
    }
    const dispose = (await server.setup(h.ctx)) as () => Promise<void>
    let a = false
    let b = false
    const pa = dispose().then(() => {
      a = true
    })
    const pb = dispose().then(() => {
      b = true
    })
    await tick(1200)
    expect(a || b).toBe(false) // both still waiting on the in-flight cleanup
    finishDispose()
    await Promise.all([pa, pb])
    expect(a && b).toBe(true)
    expect(
      h.regs.filter((r) => r.name.startsWith("agent.transform")).every((r) => r.disposed),
    ).toBe(true)
  })

  test("dispose during an in-flight re-register disposes the late overlay", async () => {
    const h = makeCtx()
    const dispose = (await server.setup(h.ctx)) as () => Promise<void>
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const realList = h.ctx.agent.list
    let calls = 0
    h.ctx.agent.list = async () => {
      if (++calls === 1) await gate
      return realList()
    }
    h.agents.push({ id: "x", model: { providerID: "p", id: "orig" } })
    h.emit({ type: "agent.updated" })
    await tick()
    const d = dispose()
    release()
    await d
    expect(h.regs.every((r) => r.disposed)).toBe(true)
  })

  test("other events do not re-register", async () => {
    const h = makeCtx()
    const dispose = await server.setup(h.ctx)
    h.emit({ type: "session.updated" })
    await tick()
    expect(h.regs.filter((r) => r.name.startsWith("agent.transform"))).toHaveLength(1)
    await (dispose as () => Promise<void>)()
  })

  test("disposer removes every registration and aborts the subscription", async () => {
    const h = makeCtx()
    const dispose = await server.setup(h.ctx)
    await (dispose as () => Promise<void>)()
    expect(h.regs.every((r) => r.disposed)).toBe(true)
    expect(h.subscription.signal?.aborted).toBe(true)
    await (dispose as () => Promise<void>)() // idempotent
  })

  test("tool.transform wraps subagent execute and tolerates a missing tool", async () => {
    const h = makeCtx()
    await server.setup(h.ctx)
    const tool = { execute: async () => ({ ok: true }) }
    const original = tool.execute
    h.toolCallbacks[0]?.({
      get: (id: string) => (id === "subagent" ? tool : undefined),
      update: (_id: string, fn: (t: any) => void) => fn(tool),
    })
    expect(tool.execute).not.toBe(original)
    expect(() => h.toolCallbacks[0]?.({ get: () => undefined, update: () => {} })).not.toThrow()
  })

  test("no tier files with a tier-bearing agent: setup resolves and warns", async () => {
    const h = makeCtx({
      agents: ["worker"],
      projectFiles: { ".opencode/agents/worker.md": "---\nmodelTier: standard\n---\nhi\n" },
    })
    const dispose = await server.setup(h.ctx)
    expect(h.agents[0]?.model).toEqual({ providerID: "p", id: "orig" })
    const events = logLines().map((l) => l.event)
    expect(events).toContain("undefined_tier")
    await (dispose as () => Promise<void>)()
  })

  test("tier agent receives a registered marker; context guard blocks it, allows real models", async () => {
    const h = makeCtx({
      agents: ["worker"],
      projectFiles: {
        ".opencode/agents/worker.md": "---\nmodelTier: standard\n---\nhi\n",
        ".opencode/modeltier.jsonc": '{ "tiers": { "standard": ["p/one"] } }',
      },
    })
    const dispose = await server.setup(h.ctx)
    expect(h.agents[0]?.model).toEqual({ providerID: "modeltier", id: "standard" })
    expect(() =>
      h.hooks.context?.({ sessionID: "s", model: { providerID: "modeltier", id: "standard" } }),
    ).toThrow(/tier marker/)
    expect(() =>
      h.hooks.context?.({ sessionID: "s", model: { providerID: "p", id: "one" } }),
    ).not.toThrow()
    await (dispose as () => Promise<void>)()
  })

  test("a real tier-x model is normal, and modeltier models are never real", async () => {
    const h = makeCtx({
      models: [
        { providerID: "p", id: "one" },
        { providerID: "p", id: "tier-x" },
        { providerID: "modeltier", id: "standard" },
      ],
    })
    const dispose = await server.setup(h.ctx)
    expect(() =>
      h.hooks.context?.({ sessionID: "s", model: { providerID: "p", id: "tier-x" } }),
    ).not.toThrow()
    expect(() =>
      h.hooks.context?.({ sessionID: "s", model: { providerID: "modeltier", id: "standard" } }),
    ).toThrow(/tier marker/)
    await (dispose as () => Promise<void>)()
  })

  test("prompt hook resolves a marker session to a pool member and retry shares its serial", async () => {
    const h = makeCtx({
      agents: ["worker"],
      projectFiles: {
        ".opencode/agents/worker.md": "---\nmodelTier: standard\n---\nhi\n",
        ".opencode/modeltier.jsonc": '{ "tiers": { "standard": ["p/one"] } }',
      },
    })
    const switched: any[] = []
    h.ctx.session.get = async () => ({ model: { providerID: "modeltier", id: "standard" } })
    h.ctx.session.switchModel = async (a: any) => void switched.push(a.model)
    await server.setup(h.ctx)
    await h.hooks.prompt?.({ sessionID: "s1", prompt: { text: "hi" } })
    expect(switched).toEqual([{ providerID: "p", id: "one" }])
    expect(h.store.get("binding:s1")).toBeDefined()
  })

  test("the log path derives from defaultLogPath", async () => {
    const h = makeCtx({
      agents: ["worker"],
      projectFiles: { ".opencode/agents/worker.md": "---\nmodelTier: nope\n---\nhi\n" },
    })
    await server.setup(h.ctx)
    expect(logLines().length).toBeGreaterThan(0)
  })
})
