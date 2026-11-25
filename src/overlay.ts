// Agent overlay and marker registration.
//
// Markers are models of a plugin-owned `modeltier` provider registered through
// ctx.provider.transform (ProviderEditor.add), so the picker shows a ModelTier provider with the
// tiers under it. A marker must never be dispatched: the prompt hook resolves it to a real pool
// model before dispatch and the fail-closed guard rejects any marker that still reaches it.
// A tier has a marker iff its pool is non-empty. If a provider `modeltier` already exists and is
// not ours, nothing is registered (marker_provider_collision) and agents stay untouched.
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
import {
  MARKER_PROVIDER,
  type MarkerIndex,
  type ModelRef,
  markerRef,
  modelString,
  parseModelString,
} from "./marker"

type AgentHost = Pick<Plugin.Context["agent"], "transform" | "reload" | "list">
type ProviderHost = Pick<Plugin.Context["provider"], "transform" | "reload" | "list">
type AgentEditor = Parameters<Parameters<AgentHost["transform"]>[0]>[0]
type ProviderEditor = Parameters<Parameters<ProviderHost["transform"]>[0]>[0]
type ProviderInfo = Parameters<ProviderEditor["add"]>[0]["info"]
type ModelInfo = Parameters<ProviderEditor["add"]>[0]["models"][number]
type AgentItem = ReturnType<AgentEditor["list"]>[number]
type Decls = Map<string, AgentDecl | undefined>
export type Markers = ReadonlyMap<string, ModelRef>

// Host refs carry branded id types; the strings are the same at runtime.
const hostRef = (ref: ModelRef) => ref as unknown as NonNullable<AgentItem["model"]>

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

// "low-cost" / "lowCost" -> "Low-Cost", "standard" -> "Standard".
const markerName = (tier: string) =>
  tier
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0]?.toUpperCase() + w.slice(1))
    .join("-")
const OURS = "ModelTier"
const OWNER = "opencode-modeltier"

// Handwritten records; the package is never exercised because a marker never dispatches.
const providerInfo = {
  id: MARKER_PROVIDER,
  name: OURS,
  activation: "enabled",
  package: "@opencode/ai/providers/openai-compatible",
  settings: { modeltierOwner: OWNER },
} as unknown as ProviderInfo

const modelInfo = (tier: string) =>
  ({
    id: tier,
    modelID: tier,
    providerID: MARKER_PROVIDER,
    name: markerName(tier),
    capabilities: {
      tools: true,
      temperature: true,
      reasoning: false,
      attachment: false,
      input: ["text"],
      output: ["text"],
    },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 128000, output: 8192 },
  }) as unknown as ModelInfo

export async function registerMarkers(
  ctx: { provider: ProviderHost },
  initial: TierMap,
  o: { logger: Logger; onChange?: () => void | Promise<void> },
): Promise<MarkerRegistration> {
  let tiers = initial
  let markers: Markers = new Map()
  let index: MarkerIndex = new Map()
  let ran = false
  let disposed = false
  let signature = ""

  const callback = (editor: ProviderEditor) => {
    const existing = editor.get(MARKER_PROVIDER)
    // Ownership is proven by our settings tag, never by the display name.
    const foreign =
      existing !== undefined &&
      (existing.provider.settings as Record<string, unknown> | undefined)?.modeltierOwner !== OWNER
    if (foreign) warnOnce(o.logger, "marker_provider_collision", { provider: MARKER_PROVIDER })
    const nextMarkers = new Map<string, ModelRef>()
    const nextIndex = new Map<string, string>()
    const models: ModelInfo[] = []
    for (const tier of foreign ? [] : Object.keys(tiers)) {
      if ((tiers[tier] ?? []).length === 0) {
        warnOnce(o.logger, "marker_unavailable", { tier })
        continue
      }
      const ref = markerRef(tier)
      models.push(modelInfo(tier))
      nextMarkers.set(tier, ref)
      nextIndex.set(modelString(ref), tier)
    }
    if (existing !== undefined && !foreign) editor.remove(MARKER_PROVIDER)
    if (models.length > 0) editor.add({ info: providerInfo, models })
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

  const registration = await ctx.provider.transform(callback)
  if (!ran) await ctx.provider.reload()
  // Host 2.3.x runs provider transform callbacks only when the catalog is read.
  if (!ran) await ctx.provider.list()
  if (!ran) o.logger("warn", "marker_registration_not_applied", {})

  const reread = async () => {
    await ctx.provider.reload()
    await ctx.provider.list()
  }

  return {
    markers: () => markers,
    index: () => index,
    async setTiers(next) {
      tiers = next
      if (!disposed) await reread()
    },
    async refresh() {
      if (!disposed) await reread()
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
  declaredTier(agentID: string): Promise<string | undefined>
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
    // The host can expose agents to a request before the lazy overlay refresh has read them.
    declaredTier: async (id) => (decls.has(id) ? decls.get(id) : await o.readDecl(id))?.tier,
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
