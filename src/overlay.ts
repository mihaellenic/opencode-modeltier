// Agent overlay and marker registration.
//
// Step 1 spike outcome: OUTCOME B (runtime-verified, 2026-10-27). Host: installed `opencode`
// v2.2.0 (plugin types @opencode/plugin 2.1.4) in an isolated scratch root on loopback with a
// fake provider config and no network/provider calls. A scratch plugin called, inside
// ctx.model.transform, editor.update("modeltier", "standard", ...) and
// editor.update("fake", "tier-standard", ...). Both calls returned without throwing, but after
// ctx.model.reload() the host registry (GET /api/model) contained fake/tier-standard and NO
// modeltier/* model ("cannot create an unavailable provider" in the ModelEditor types). A
// session can be created with an unregistered model ref, so that is not evidence of
// resolution. Therefore markers are registered under the provider of the tier's FIRST pool
// entry with the reserved id `tier-<tier>`, and the Task 8 fail-closed `context` guard must
// reject any marker that reaches dispatch. markerRef/parseMarker (src/marker.ts) match.
// Because a marker is a model under a REAL provider, registration (a) only uses providers that
// are active (editor.list(provider) nonempty), trying the pool's providers in order, and
// (b) never overwrites an existing model: if provider/tier-<tier> already exists it is a real
// model, the collision is logged and that provider is skipped. A marker is therefore only
// recognised through the live registration index (registerMarkers().index(), see
// parseMarker in src/marker.ts), never by its id prefix. If no provider qualifies the tier has
// no marker and agents declaring it stay untouched (warning), never silently rerouted.
//
// Task 8 obligation: the fail-closed `context` guard must reject any request whose model is in
// the index (a marker must never be dispatched) and should also refuse `looksReserved` models
// that are not registered real models while a tier of that name exists.
//
// Lifecycle (installed types: `Transform<T> = (cb: (input: T) => void) => Promise<Registration>`):
// the host may run a transform callback synchronously at registration, later, or on every
// reload, and callbacks are synchronous while declaration files are read asynchronously. So
// declarations are pre-read with the async `ctx.agent.list()` (no probe transform), cached by
// agent id, and the registered callback is synchronous and only consults the cache. Agents
// the callback sees that are not cached are resolved afterwards and applied with
// `ctx.agent.reload()`.
//
// Task 11 integration obligations (this module only exposes the primitives):
//  - call `overlay.refresh({ reread: true })` when agent files / config change (e.g. on the
//    host `agent.updated` event) and `overlay.setTiers(...)` / `markers.setTiers(...)` when tier
//    files change; call `overlay.refresh({ reread: false })` after `markers.onChange` fires,
//    because marker availability can change after a model reload (agents referencing a tier
//    whose marker is missing stay untouched until then);
//  - await `registerMarkers` before relying on `index()` (sessions restored from storage can
//    already hold a marker), and dispose both registrations on plugin shutdown;
//  - refresh/setTiers/dispose are serialised internally; never call them from inside a
//    transform callback.
import type { Plugin } from "@opencode/plugin"
import type { AgentDecl } from "./config/agents"
import type { TierMap } from "./config/tiers"
import type { Logger } from "./log"
import { type MarkerIndex, type ModelRef, markerRef, modelString, parseModelString } from "./marker"

type AgentHost = Pick<Plugin.Context["agent"], "transform" | "reload" | "list">
type ModelHost = Pick<Plugin.Context["model"], "transform" | "reload">
type AgentEditor = Parameters<Parameters<AgentHost["transform"]>[0]>[0]
type ModelEditor = Parameters<Parameters<ModelHost["transform"]>[0]>[0]
type AgentItem = ReturnType<AgentEditor["list"]>[number]
type Decls = Map<string, AgentDecl | undefined>
export type Markers = ReadonlyMap<string, ModelRef>

// Host refs carry branded id types; the strings are the same at runtime.
const hostRef = (ref: ModelRef) => ref as unknown as NonNullable<AgentItem["model"]>

/** Distinct provider ids of a pool, in pool order. */
export function poolProviders(pool: readonly string[] | undefined): string[] {
  const out: string[] = []
  for (const entry of pool ?? []) {
    const p = parseModelString(entry)?.providerID
    if (p !== undefined && !out.includes(p)) out.push(p)
  }
  return out
}

function onceLogger(logger: Logger) {
  const seen = new Set<string>()
  return (level: "warn" | "info" | "error", event: string, data: Record<string, unknown>) => {
    const key = JSON.stringify([event, data])
    if (seen.has(key)) return
    seen.add(key)
    logger(level, event, data)
  }
}

const warned = new WeakMap<Logger, ReturnType<typeof onceLogger>>()
function warnOnce(logger: Logger, event: string, data: Record<string, unknown>): void {
  let w = warned.get(logger)
  if (!w) {
    w = onceLogger(logger)
    warned.set(logger, w)
  }
  w("warn", event, data)
}

export async function resolveAgentDecls(
  agentIDs: readonly string[],
  readDecl: (agentID: string) => Promise<AgentDecl | undefined>,
  logger: Logger,
  previous?: Decls,
): Promise<Decls> {
  // readDecl contract: a returned `undefined` means "no usable declaration" (removed, or
  // explicitly malformed: readAgentDecl logs and returns undefined, failing closed). A THROW
  // means a transient/unknown failure: the previously cached declaration (if any) is kept.
  const out: Decls = new Map()
  for (const id of agentIDs) {
    try {
      out.set(id, await readDecl(id))
    } catch (e) {
      const keep = previous?.has(id) === true
      logger("warn", "agent_decl_unreadable", {
        agent: id,
        message: (e as Error).message,
        preserved: keep,
      })
      out.set(id, keep ? previous?.get(id) : undefined)
    }
  }
  return out
}

export function applyResolvedOverlay(
  editor: { list(): readonly AgentItem[] },
  o: { decls: Decls; tiers: TierMap; markers: Markers; logger: Logger },
): void {
  for (const item of editor.list()) {
    const agent = String(item.id)
    const tier = o.decls.get(agent)?.tier
    if (typeof tier !== "string" || tier === "") continue
    const pool = Object.hasOwn(o.tiers, tier) ? o.tiers[tier] : undefined
    if (!Array.isArray(pool) || pool.length === 0) {
      warnOnce(o.logger, "undefined_tier", { agent, tier })
      continue
    }
    const marker = o.markers.get(tier)
    if (marker === undefined) {
      warnOnce(o.logger, "tier_marker_unavailable", { agent, tier })
      continue
    }
    item.model = hostRef(marker)
  }
}

/** Async convenience for an already-available editor (no host lifecycle involved). */
export async function applyAgentOverlay(
  editor: { list(): readonly AgentItem[] },
  o: {
    readDecl: (agentID: string) => Promise<AgentDecl | undefined>
    tiers: TierMap
    markers: Markers
    logger: Logger
  },
): Promise<void> {
  const ids = editor.list().map((item) => String(item.id))
  const decls = await resolveAgentDecls(ids, o.readDecl, o.logger)
  applyResolvedOverlay(editor, { decls, tiers: o.tiers, markers: o.markers, logger: o.logger })
}

// ---- markers ----

export type MarkerRegistration = {
  /** tier -> marker ref for tiers that currently have a usable marker. */
  markers(): Markers
  /** modelString(marker) -> tier; the only valid way to recognise a marker. */
  index(): MarkerIndex
  /** Replace tier definitions and reload the host model registry. */
  setTiers(tiers: TierMap): Promise<void>
  /** Reload the host model registry (re-evaluates providers and collisions). */
  refresh(): Promise<void>
  dispose(): Promise<void>
}

const markerName = (tier: string) => `ModelTier ${tier}`

const FIRST_RUN_WAIT_MS = 2000

async function waitUntil(done: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
}

export async function registerMarkers(
  ctx: { model: ModelHost },
  initial: TierMap,
  o: { logger: Logger; onChange?: () => void | Promise<void> },
): Promise<MarkerRegistration> {
  let tiers = initial
  let markers: Markers = new Map()
  let index: MarkerIndex = new Map()
  let ran = false
  let disposed = false
  let signature = ""

  const callback = (editor: ModelEditor) => {
    const nextMarkers = new Map<string, ModelRef>()
    const nextIndex = new Map<string, string>()
    for (const tier of Object.keys(tiers)) {
      let chosen: ModelRef | undefined
      for (const providerID of poolProviders(tiers[tier])) {
        const ref = markerRef(tier, providerID)
        const existing = editor.get(providerID, ref.id)
        // Our own earlier update (same registration, same name) is not a collision.
        const ours = index.get(modelString(ref)) === tier && existing?.name === markerName(tier)
        if (existing !== undefined && !ours) {
          warnOnce(o.logger, "marker_collision", { tier, provider: providerID, model: ref.id })
          continue
        }
        if (editor.list(providerID).length === 0) {
          warnOnce(o.logger, "marker_provider_inactive", { tier, provider: providerID })
          continue
        }
        editor.update(providerID, ref.id, (model) => {
          model.name = markerName(tier) as typeof model.name
        })
        chosen = ref
        break
      }
      if (chosen === undefined) {
        warnOnce(o.logger, "marker_unavailable", { tier })
        continue
      }
      nextMarkers.set(tier, chosen)
      nextIndex.set(modelString(chosen), tier)
    }
    markers = nextMarkers
    index = nextIndex
    const sig = JSON.stringify([...nextIndex].sort())
    const changed = ran && sig !== signature
    signature = sig
    ran = true
    if (changed && o.onChange) {
      const notify = o.onChange
      // Deferred: never re-enter the host from inside its transform callback.
      queueMicrotask(() => {
        if (disposed) return
        Promise.resolve()
          .then(notify)
          .catch((e) => o.logger("error", "marker_on_change_failed", { message: String(e) }))
      })
    }
  }

  const registration = await ctx.model.transform(callback)
  if (!ran) await ctx.model.reload()
  // The host may deliver the callback after both promises resolve (observed ~25ms on a real
  // start), so wait for the first run, bounded, before reporting it as not applied.
  if (!ran) await waitUntil(() => ran, FIRST_RUN_WAIT_MS)
  if (!ran) o.logger("warn", "marker_registration_not_applied", {})

  return {
    markers: () => markers,
    index: () => index,
    async setTiers(next) {
      tiers = next
      if (!disposed) await ctx.model.reload()
    },
    async refresh() {
      if (!disposed) await ctx.model.reload()
    },
    async dispose() {
      if (disposed) return
      disposed = true
      markers = new Map()
      index = new Map()
      await registration.dispose()
    },
  }
}

// ---- agent overlay ----

export type AgentOverlay = {
  /**
   * Re-evaluate and reload. `reread: true` re-reads every known agent's declaration first;
   * `reread: false` only resolves agents not yet read and re-applies current tiers/markers.
   */
  refresh(o?: { reread?: boolean }): Promise<void>
  setTiers(tiers: TierMap): Promise<void>
  dispose(): Promise<void>
}

export async function registerAgentOverlay(
  ctx: { agent: AgentHost },
  o: {
    readDecl: (agentID: string) => Promise<AgentDecl | undefined>
    tiers: TierMap
    markers: () => Markers
    logger: Logger
  },
): Promise<AgentOverlay> {
  let tiers = o.tiers
  let decls: Decls = new Map()
  const seen = new Set<string>()
  let disposed = false
  let applied = false
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }

  async function listIDs(): Promise<string[]> {
    try {
      const res = await ctx.agent.list()
      const data = (res as { data?: unknown } | undefined)?.data
      if (!Array.isArray(data)) return []
      return data.map((a) => String((a as { id: unknown }).id))
    } catch (e) {
      o.logger("warn", "agent_list_failed", { message: (e as Error).message })
      return []
    }
  }

  // Resolve declarations that are not cached yet; true when any were read.
  async function resolveMissing(extra: Iterable<string> = []): Promise<boolean> {
    const ids = [...new Set([...extra, ...seen])].filter((id) => !decls.has(id))
    if (ids.length === 0) return false
    const read = await resolveAgentDecls(ids, o.readDecl, o.logger)
    decls = new Map([...decls, ...read])
    return true
  }

  let scheduled = false
  const callback = (editor: AgentEditor) => {
    let unknown = false
    for (const item of editor.list()) {
      const id = String(item.id)
      seen.add(id)
      if (!decls.has(id)) unknown = true
    }
    applied = true
    applyResolvedOverlay(editor, { decls, tiers, markers: o.markers(), logger: o.logger })
    if (unknown && !scheduled && !disposed) {
      scheduled = true
      // Deferred and serialised: resolve the new agents, then reload so they are overlaid.
      void serial(async () => {
        scheduled = false
        if (disposed) return
        if (await resolveMissing()) await ctx.agent.reload()
      }).catch((e) => o.logger("error", "agent_overlay_sync_failed", { message: String(e) }))
    }
  }

  decls = await resolveAgentDecls(await listIDs(), o.readDecl, o.logger)
  const registration = await ctx.agent.transform(callback)
  // A host that defers callbacks still gets the overlay applied now.
  if (!applied) await ctx.agent.reload()
  await chain

  return {
    refresh: (opts) =>
      serial(async () => {
        if (disposed) return
        if (opts?.reread) {
          const fresh = await resolveAgentDecls(
            [...new Set([...(await listIDs()), ...seen])],
            o.readDecl,
            o.logger,
            decls,
          )
          decls = fresh
        } else {
          await resolveMissing(await listIDs())
        }
        await ctx.agent.reload()
      }),
    setTiers: (next) =>
      serial(async () => {
        tiers = next
        if (disposed) return
        await ctx.agent.reload()
      }),
    dispose: () =>
      serial(async () => {
        if (disposed) return
        disposed = true
        await registration.dispose()
      }),
  }
}
