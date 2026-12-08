import { homedir } from "node:os"
import { dirname } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { createBindingStore } from "./binding"
import { readAgentDecl } from "./config/agents"
import {
  globalTierFile,
  loadTierConfig,
  loadTiers,
  projectTierFile,
  type TierMap,
} from "./config/tiers"
import { createDashboardHandler } from "./dashboard-handler"
import { ModelCountsRpc } from "./dashboard-rpc"
import { createContextGuard, createPromptHook, createTitleGuard } from "./hooks/prompt"
import { createRetryHook } from "./hooks/retry"
import { routingGuidance } from "./hooks/routing-guidance"
import { createSessionSerial } from "./hooks/serial"
import { createReservations, wrapSubagent } from "./hooks/subagent"
import { createLogger, defaultLogPath } from "./log"
import { registerManagement } from "./management/server"
import { catalogEntries, MARKER_PROVIDER, type ModelRef, modelString } from "./marker"
import { type AgentOverlay, registerAgentOverlay, registerMarkers } from "./overlay"
import { rngFromEnv } from "./policy/select"
import { createRouteCounts } from "./route-counts"
import { RouteCountsRpc } from "./route-counts-rpc"

type Disposer = () => Promise<void> | void

// Guard against a refresh loop in case the host emits `agent.updated` for our own agent reload:
// more than this many re-registrations inside the window pauses handling (and logs once).
const MAX_REAPPLY = 20
const REAPPLY_WINDOW_MS = 10_000
const LISTENER_STOP_MS = 1_000
// Disabled for now: a session never changes model after its initial pick.
const FALLBACK_ENABLED: boolean = false

async function setup(ctx: Plugin.Context): Promise<() => Promise<void>> {
  const env = process.env
  const home = homedir()
  // Every line carries the process and a per-instance id so a log can be correlated per instance.
  const base = createLogger(defaultLogPath(env, home))
  const instance = crypto.randomUUID()
  const logger: typeof base = (level, event, data) =>
    base(level, event, { pid: process.pid, instance, ...data })
  const globalDir = dirname(globalTierFile(env, home))
  const projectDir = dirname(projectTierFile(ctx.location.directory))

  const disposers: Disposer[] = []
  let disposed = false
  const controller = new AbortController()

  // Events are consumed from the very start of setup so an `agent.updated` emitted while the
  // registrations below are still being installed is remembered (not lost) and replayed once ready.
  let ready = false
  let dirty = false
  let force = false
  let kick: () => void = () => {}
  const listener = (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        if (controller.signal.aborted) break
        if ((event as { type?: string }).type !== "agent.updated") continue
        dirty = true
        if (!ready) force = true
        kick()
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        logger("error", "event_subscription_failed", { message: (e as Error).message })
      }
    }
  })()

  let running: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposing: Promise<void> | undefined
  const doDispose = async () => {
    disposed = true
    controller.abort()
    if (timer) clearTimeout(timer)
    timer = undefined
    // A host iterator that ignores abort must not hang shutdown.
    let stuck: ReturnType<typeof setTimeout> | undefined
    const timedOut = await Promise.race([
      listener.then(() => false),
      new Promise<boolean>((r) => {
        stuck = setTimeout(() => r(true), LISTENER_STOP_MS)
      }),
    ])
    if (stuck) clearTimeout(stuck)
    if (timedOut) logger("warn", "event_listener_stuck", {})
    await running?.catch(() => {})
    for (const d of disposers.splice(0).reverse()) {
      try {
        await d()
      } catch (e) {
        logger("warn", "dispose_failed", { message: (e as Error).message })
      }
    }
    // Written last: its presence proves the host really invoked disposal and it ran to the end.
    logger("info", "plugin_disposed", {})
  }
  // Every caller (including concurrent ones) awaits the same cleanup.
  const dispose = () => {
    disposing ??= doDispose()
    return disposing
  }

  try {
    const loadCurrentTiers = () => loadTiers({ globalDir, projectDir, logger })
    const readDecl = (agentID: string) => readAgentDecl({ agentID, projectDir, globalDir, logger })
    const serial = createSessionSerial()
    const store = createBindingStore(ctx.storage)
    const reservations = createReservations()
    const rng = rngFromEnv(env)

    // Known-real catalog snapshot. Registered markers are models of a real provider too, so they
    // are always excluded through the live registration index, never by id prefix. The snapshot
    // fails closed: a failed refresh empties it, a snapshot older than the latest started refresh
    // is discarded, and a snapshot taken under a different marker index is not trusted.
    let catalog = new Set<string>()
    let catalogIndexSig = ""
    let markerIndex: () => ReadonlyMap<string, string> = () => new Map()
    const indexSig = () => JSON.stringify([...markerIndex()].sort())
    let generation = 0
    let latest: Promise<boolean> = Promise.resolve(true)
    // A superseded refresh resolves with the outcome of the newest one, so its caller never
    // evaluates against a snapshot older than the latest started refresh.
    const refreshCatalog = () => {
      const gen = ++generation
      const run = runRefresh(gen)
      latest = run
      return run
    }
    const runRefresh = async (gen: number): Promise<boolean> => {
      const before = markerIndex()
      const beforeSig = indexSig()
      const stale = new Set(before.keys())
      let next = new Set<string>()
      let failure: Error | undefined
      try {
        const res = await ctx.model.list()
        for (const m of res?.data ?? []) {
          if ((m as { enabled?: boolean }).enabled === false) continue
          if (String(m.providerID) === MARKER_PROVIDER) continue
          for (const entry of catalogEntries(m)) next.add(entry)
        }
      } catch (e) {
        failure = e as Error
        next = new Set()
      }
      if (gen !== generation) return latest
      for (const k of markerIndex().keys()) stale.add(k)
      for (const k of stale) next.delete(k)
      catalog = next
      // Tagged with the index the snapshot was taken under: if markers changed while it was in
      // flight it is untrusted until the change-triggered refresh replaces it.
      catalogIndexSig = beforeSig
      if (failure) logger("warn", "catalog_refresh_failed", { message: failure.message })
      return !failure
    }
    const isReal = (text: string) =>
      catalogIndexSig === indexSig() && catalog.has(text) && !markerIndex().has(text)
    const knownReal = (model: ModelRef) => isReal(modelString(model))
    const available = async (model: string) => {
      if (!(await refreshCatalog())) return false
      return isReal(model)
    }

    let overlay: AgentOverlay | undefined
    let configuredTiers = await loadCurrentTiers()
    const markers = await registerMarkers(ctx, configuredTiers, {
      logger,
      onChange: async () => {
        await refreshCatalog()
        await overlay?.refresh({ reread: false })
      },
    })
    disposers.push(() => markers.dispose())
    markerIndex = markers.index
    await refreshCatalog()

    const overlayOptions = async () => ({
      readDecl,
      tiers: await loadCurrentTiers(),
      markers: markers.markers,
      logger,
    })
    overlay = await registerAgentOverlay(ctx, await overlayOptions())
    disposers.push(() => overlay?.dispose())

    // Hooks. Host event types are branded; the runtime shapes are structurally identical.
    const session = ctx.session as unknown as Parameters<typeof createPromptHook>[0]["session"]
    const promptHook = createPromptHook({
      session,
      store,
      tiers: loadCurrentTiers,
      markers: markers.index,
      // Mirrors the overlay's own condition for giving an agent its tier marker.
      agentMarker: async (agentID) => {
        const tier = (await readDecl(agentID))?.tier
        if (typeof tier !== "string" || tier === "") return undefined
        const tiers = await loadCurrentTiers()
        const pool = Object.hasOwn(tiers, tier) ? tiers[tier] : undefined
        return Array.isArray(pool) && pool.length > 0 ? markers.markers().get(tier) : undefined
      },
      available,
      claimReservation: (k, model) => reservations.claim(k, model),
      serial,
      knownReal,
      rng,
      logger,
    })
    const retryHook = createRetryHook({
      session,
      store,
      available,
      rng,
      logger,
      serial,
    })
    const guard = createContextGuard({ markers: markers.index, knownReal })
    const titleGuard = createTitleGuard(guard, "New session")
    for (const reg of [
      await ctx.session.hook("prompt", (e) => promptHook(e as never)),
      ...(FALLBACK_ENABLED ? [await ctx.session.hook("retry", (e) => retryHook(e as never))] : []),
      await ctx.session.hook("context", (e) => {
        guard(e as never)
        const tiers = configuredTiers
        if (!e.tools || !Object.hasOwn(e.tools, "subagent") || Object.keys(tiers).length === 0)
          return
        // Guidance is advisory and must not block an otherwise valid model request.
        return Promise.all([ctx.model.list(), ctx.agent.list().catch(() => undefined)])
          .then(async ([models, agents]) => {
            const current = overlay
            const defaults = await Promise.all(
              (agents?.data ?? [])
                .filter((a) => !a.hidden && (a.mode === "subagent" || a.mode === "all"))
                .map(async ({ id }) => ({ id, tier: await current?.declaredTier(id) })),
            )
            if (tiers !== configuredTiers || current !== overlay) return
            const text = routingGuidance({
              tiers,
              markers: markers.index(),
              models: models.data,
              defaults,
            })
            if (text !== undefined) e.system.push({ type: "text", text })
          })
          .catch(() => {})
      }),
      // Every other path that sends a request on the session model must also refuse a marker.
      await ctx.session.hook("compaction", (e) => guard(e as never)),
      await ctx.session.hook("generate", (e) => guard(e as never)),
      await ctx.session.hook("title", (e) => titleGuard(e as never)),
      await ctx.session.hook("model.request", (e) => guard(e as never)),
    ]) {
      disposers.push(() => reg.dispose())
    }

    const toolReg = await ctx.tool.transform((editor) => {
      if (!editor.get("subagent")) {
        logger("warn", "subagent_tool_missing", {})
        return
      }
      editor.update("subagent", (tool) => {
        wrapSubagent(tool as never, {
          readDecl,
          tiers: loadCurrentTiers,
          available,
          reservations,
          rng,
          logger,
        })
      })
    })
    disposers.push(() => toolReg.dispose())

    // Re-register the overlay when agents change (mirrors the gate4 fixture): the new
    // registration is installed before the previous one is disposed. Events are coalesced into a
    // single drain loop so a change arriving mid-run always gets a trailing run; unchanged state
    // is skipped; the loop guard defers (never drops) work once the cap is hit.
    const stateSig = async (tiers: TierMap) => {
      try {
        const res = await ctx.agent.list()
        const list = (res?.data ?? []) as { id?: unknown }[]
        const decls = await Promise.all(list.map((a) => readDecl(String(a.id))))
        return JSON.stringify([tiers, list, decls, indexSig()])
      } catch {
        return undefined
      }
    }
    let lastSig: string | undefined
    const reapplied: number[] = []
    let capLogged = false
    const runOnce = async (forced: boolean) => {
      const options = await overlayOptions()
      const sig = await stateSig(options.tiers)
      if (disposed) return
      if (!forced && sig !== undefined && sig === lastSig) return
      await markers.setTiers(options.tiers)
      if (disposed) return
      // Baseline = the state this run applies, captured before registering. The host's own
      // `agent.updated` for our registration then compares equal and is skipped, while a real
      // change made during the run differs from it and gets a trailing apply.
      const applied = await stateSig(options.tiers)
      if (disposed) return
      const previous = overlay
      const next = await registerAgentOverlay(ctx, options)
      if (disposed) {
        await next.dispose()
        return
      }
      overlay = next
      configuredTiers = options.tiers
      lastSig = applied
      await previous?.dispose()
    }
    const drain = async () => {
      await Promise.resolve()
      try {
        while (dirty && !disposed) {
          const now = Date.now()
          while (reapplied.length && now - (reapplied[0] as number) > REAPPLY_WINDOW_MS) {
            reapplied.shift()
          }
          if (reapplied.length >= MAX_REAPPLY) {
            if (!capLogged) logger("error", "agent_updated_loop", { limit: MAX_REAPPLY })
            capLogged = true
            const wait = (reapplied[0] as number) + REAPPLY_WINDOW_MS - now + 1
            timer = setTimeout(
              () => {
                timer = undefined
                kick()
              },
              Math.max(wait, 1),
            )
            return
          }
          capLogged = false
          dirty = false
          const forced = force
          force = false
          reapplied.push(now)
          try {
            await runOnce(forced)
          } catch (e) {
            logger("error", "agent_overlay_reregister_failed", { message: (e as Error).message })
          }
        }
      } finally {
        running = undefined
      }
    }
    kick = () => {
      if (!ready || disposed || running || timer) return
      running = drain()
    }
    lastSig = await stateSig(await loadCurrentTiers())
    ready = true
    logger("info", "plugin_ready", {})
    kick()

    // Read-only counts bridge for the sidebar widget. Optional and independent of routing: the
    // registration is not awaited, a late registration after disposal is released at once, and
    // its disposer never blocks the routing cleanup chain.
    {
      const counts = createRouteCounts(defaultLogPath(env, home), async (sessionID, signal) => {
        const { directory } = ctx.location
        const info = await ctx.session.get({ sessionID }, { signal })
        if (info?.location?.directory !== directory) return

        // Resolve the live subtree on every poll; the log cursor is valid only for the same IDs.
        const maxSessions = 256
        let pagesLeft = maxSessions * 2
        const ids = new Set([sessionID])
        for (const parentID of ids) {
          let cursor: string | undefined
          do {
            if (signal?.aborted || pagesLeft-- <= 0) return
            const page = await ctx.session.list(
              cursor ? { cursor, limit: 100 } : { directory, parentID, limit: 100 },
              { signal },
            )
            for (const child of page.data) {
              if (child.parentID !== parentID || child.location.directory !== directory) continue
              ids.add(child.id)
              if (ids.size > maxSessions) return
            }
            cursor = page.cursor.next ?? undefined
          } while (cursor)
        }
        return ids
      })
      let rpcClosed = false
      let rpcReg: { dispose: () => Promise<void> | void } | undefined
      const release = (reg: { dispose: () => Promise<void> | void }) => {
        try {
          void Promise.resolve(reg.dispose()).catch(() => {})
        } catch {}
      }
      disposers.push(() => {
        rpcClosed = true
        if (rpcReg) release(rpcReg)
      })
      const handler = async (input: unknown, signal: AbortSignal) => {
        const sessionID = (input as { sessionID?: unknown } | null)?.sessionID
        if (typeof sessionID !== "string" || sessionID === "") return undefined
        const result = await counts(sessionID, signal)
        if (!result || result.counts.length < 2) return result
        const { order } = await loadTierConfig({ globalDir, projectDir })
        if (signal.aborted) return undefined
        const rank = new Map(order.map((tier, index) => [tier, index]))
        // Stable sort keeps retired tiers in the reader's alphabetical order.
        result.counts.sort(
          (a, b) => (rank.get(a.tier) ?? order.length) - (rank.get(b.tier) ?? order.length),
        )
        return result
      }
      void (async () => {
        try {
          const reg = await ctx.rpc.register(RouteCountsRpc, {
            counts: async (input, { error, signal }) =>
              (await handler(input, signal)) ??
              error("counts_unavailable", "Route counts unavailable", {}),
          })
          if (rpcClosed) release(reg)
          else rpcReg = reg
        } catch (e) {
          if (!rpcClosed)
            logger("warn", "route_counts_rpc_failed", { message: (e as Error).message })
        }
      })()
    }

    // Read-only dashboard counts (model dimension). Same non-awaited, dispose-safe registration;
    // a failure here never touches routing.
    {
      const dashboard = createDashboardHandler({
        logPath: defaultLogPath(env, home),
        directory: ctx.location.directory,
        getSession: (sessionID, signal) => ctx.session.get({ sessionID }, { signal }),
        loadConfig: () => loadTierConfig({ globalDir, projectDir }),
      })
      let dashboardClosed = false
      let dashboardReg: { dispose: () => Promise<void> | void } | undefined
      const releaseDashboard = (reg: { dispose: () => Promise<void> | void }) => {
        try {
          void Promise.resolve(reg.dispose()).catch(() => {})
        } catch {}
      }
      disposers.push(() => {
        dashboardClosed = true
        if (dashboardReg) releaseDashboard(dashboardReg)
      })
      void (async () => {
        try {
          const reg = await ctx.rpc.register(ModelCountsRpc, {
            counts: async (input, { error, signal }) =>
              (await dashboard(input, signal)) ??
              error("counts_unavailable", "Dashboard counts unavailable", {}),
          })
          if (dashboardClosed) releaseDashboard(reg)
          else dashboardReg = reg
        } catch (e) {
          if (!dashboardClosed)
            logger("warn", "dashboard_rpc_failed", { message: (e as Error).message })
        }
      })()
    }

    {
      let registration: Awaited<ReturnType<typeof registerManagement>> | undefined
      disposers.push(() => registration?.dispose())
      void (async () => {
        try {
          const pending = await registerManagement(ctx, { globalDir, projectDir })
          if (disposed) await pending.dispose()
          else registration = pending
        } catch (e) {
          if (!disposed) logger("warn", "management_rpc_failed", { message: (e as Error).message })
        }
      })()
    }
    return dispose
  } catch (e) {
    logger("error", "plugin_setup_failed", { message: (e as Error).message })
    await dispose()
    throw e
  }
}

export type { TierMap }
export default { id: "modeltier", setup } satisfies Plugin.Plugin
