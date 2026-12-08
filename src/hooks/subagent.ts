import type { AgentDecl } from "../config/agents"
import type { TierMap } from "../config/tiers"
import type { Logger } from "../log"
import { type ModelRef, parseModelString, sameModel } from "../marker"
import { dedupe, pickRandom, type Rng, resolvePrecedence } from "../policy/select"

/**
 * A per-spawn tier reservation. `pool` is the deduplicated tier snapshot taken at spawn time and
 * `model` the member chosen for the child (always in `pool`).
 */
export type ChildReservation = { tier: string; pool: string[]; agentID: string; model?: string }

export type ReservationKey = { parentSessionID: string; agentID: string; promptText: string }

/**
 * Two-phase claim (see src/hooks/prompt.ts): the reservation is held by the claimer but stays
 * recoverable until `commit()` (consumed) or `release()` (returned to its place in the key's
 * queue). Both are idempotent no-ops after the first call, and neither can resurrect an entry that
 * was withdrawn or expired meanwhile.
 */
export type ReservationClaim = {
  reservation: ChildReservation
  commit(): void
  release(): void
}

/**
 * Called at most once when an entry leaves the store while still queued (never claimed, or claimed
 * and released): `withdrawn` by its owner, or `expired` by the TTL backstop.
 */
export type UnclaimedHook = (reason: "withdrawn" | "expired") => void

export type Reservations = {
  /** Returns a function that withdraws this reservation (idempotent; no-op once consumed). */
  add(k: ReservationKey, r: ChildReservation, onUnclaimed?: UnclaimedHook): () => void
  /**
   * Marks an UNRESERVED spawn with this key as in flight (explicit model, resumed session, no tier).
   * While any is live, claims for the key decline. Returns an idempotent exit.
   */
  foreign(k: ReservationKey): () => void
  take(k: ReservationKey, model?: string): ChildReservation | undefined
  /** `model` is the model the claiming child runs on; undefined when unknown (a tier marker). */
  claim(k: ReservationKey, model?: string): ReservationClaim | undefined
}

type Entry = {
  r: ChildReservation
  at: number
  state: "queued" | "claimed"
  /** Removed from its key's list (consumed, withdrawn or expired): never comes back. */
  dead: boolean
  onUnclaimed?: UnclaimedHook
}

const DEFAULT_TTL_MS = 10 * 60_000

const samePool = (a: ChildReservation, b: ChildReservation) =>
  a.tier === b.tier && a.pool.length === b.pool.length && a.pool.every((m, i) => m === b.pool[i])

/**
 * Reservations are keyed by (parent session, agent, prompt text). The native `subagent` tool
 * exposes no supported id linking a tool call to the child session it creates, so association is
 * by key, and identical keys cannot be told apart by anything observable. Therefore the store never
 * guesses and never deletes another spawn's entry (there is no sibling-drop heuristic):
 *
 * - Lifecycle: the wrapper removes its own entry when its spawn finishes, fails or is aborted, so
 *   a settled spawn leaves nothing behind (consumed entries are removed at commit). TTL is only a
 *   backstop for spawns that never settle; it is swept across all keys on every call.
 * - A claim succeeds only when it is unambiguous: no unreserved ("foreign") spawn with the same key
 *   is in flight, and either exactly one spawn with the key is live, or (child model known) the
 *   queued entries for the child's own model agree on tier and pool (then they are interchangeable;
 *   the oldest is used). Otherwise it declines and the child is treated as unreserved (adopted
 *   fixed on its actual model, or a marker child resolves its tier fresh): fail closed, never
 *   tier-managed on a guess. The binding always records the child's actual model as `current`.
 * - Residual limits: a child created outside the wrapper (not observable) can still claim a lone
 *   matching entry; an unsettled spawn blocks same-key claims until TTL.
 */
export function createReservations(
  o: { ttlMs?: number; now?: () => number } = {},
): Reservations & { size(): number } {
  const ttl = o.ttlMs ?? DEFAULT_TTL_MS
  const now = o.now ?? Date.now
  const live = new Map<string, Entry[]>() // queued and claimed, in spawn order
  const foreigners = new Map<string, { at: number }[]>()
  const keyOf = (k: ReservationKey) => JSON.stringify([k.parentSessionID, k.agentID, k.promptText])

  function notify(e: Entry, reason: "withdrawn" | "expired") {
    const hook = e.onUnclaimed
    e.onUnclaimed = undefined
    try {
      hook?.(reason)
    } catch {
      // a diagnostics hook must never break the store
    }
  }

  function sweep() {
    for (const [id, es] of live) {
      const kept = es.filter((e) => {
        if (!e.dead && now() - e.at > ttl) {
          e.dead = true
          if (e.state === "queued") notify(e, "expired")
        }
        return !e.dead
      })
      if (kept.length) live.set(id, kept)
      else live.delete(id)
    }
    for (const [id, fs] of foreigners) {
      const kept = fs.filter((f) => now() - f.at <= ttl)
      if (kept.length) foreigners.set(id, kept)
      else foreigners.delete(id)
    }
  }

  function remove(id: string, e: Entry) {
    e.dead = true
    const rest = (live.get(id) ?? []).filter((x) => x !== e)
    if (rest.length) live.set(id, rest)
    else live.delete(id)
  }

  function claim(k: ReservationKey, model?: string): ReservationClaim | undefined {
    sweep()
    const id = keyOf(k)
    if (foreigners.has(id)) return undefined
    const all = live.get(id) ?? []
    const queued = all.filter((e) => e.state === "queued")
    let entry: Entry | undefined
    // A lone entry is only unambiguous for a child that is not known to run elsewhere: a known
    // child model different from the chosen one means it is not the spawn this entry belongs to.
    if (all.length === 1) {
      const only = queued[0]
      if (
        only &&
        (model === undefined || only.r.model === undefined || sameModel(only.r.model, model))
      ) {
        entry = only
      }
    } else if (model !== undefined) {
      const mine = queued.filter((e) => e.r.model !== undefined && sameModel(e.r.model, model))
      const first = mine[0]
      if (first && mine.every((e) => samePool(e.r, first.r))) entry = first
    }
    if (!entry) return undefined
    const e = entry
    e.state = "claimed"
    let settled = false
    return {
      reservation: e.r,
      commit() {
        if (settled) return
        settled = true
        if (!e.dead) remove(id, e)
      },
      release() {
        if (settled) return
        settled = true
        if (e.dead) return
        sweep()
        if (!e.dead) e.state = "queued"
      },
    }
  }

  return {
    add(k, r, onUnclaimed) {
      sweep()
      const id = keyOf(k)
      const entry: Entry = { r, at: now(), state: "queued", dead: false, onUnclaimed }
      live.set(id, [...(live.get(id) ?? []), entry])
      return () => {
        if (entry.dead) return
        remove(id, entry)
        if (entry.state === "queued") notify(entry, "withdrawn")
      }
    },
    foreign(k) {
      sweep()
      const id = keyOf(k)
      const f = { at: now() }
      foreigners.set(id, [...(foreigners.get(id) ?? []), f])
      return () => {
        const rest = (foreigners.get(id) ?? []).filter((x) => x !== f)
        if (rest.length) foreigners.set(id, rest)
        else foreigners.delete(id)
      }
    },
    take(k, model) {
      const c = claim(k, model)
      c?.commit()
      return c?.reservation
    },
    claim,
    size() {
      sweep()
      let n = 0
      for (const q of live.values()) n += q.length
      return n
    },
  }
}

export type SubagentDeps = {
  readDecl: (agentID: string) => Promise<AgentDecl | undefined>
  tiers: () => Promise<TierMap>
  available: (model: string) => Promise<boolean>
  reservations: Reservations
  rng: Rng
  logger: Logger
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0

/**
 * Wraps the native `subagent` executor (mutates `tool.execute`). Native input fields used:
 * `agent`, `prompt`, `model`, `sessionID`. An explicit `model` or an existing child `sessionID`
 * is delegated untouched. For a tier agent, an available pool member is chosen, a reservation is
 * added and the concrete model is passed as `input.model`; the child session is then bound by its
 * first prompt hook via the key described on `createReservations`.
 */
const wrapped = new WeakSet<object>()

export function wrapSubagent(
  tool: { execute: (input: any, context: any) => Promise<any> },
  d: SubagentDeps,
): void {
  // Idempotent: a host may transform the same tool repeatedly (or copy an already wrapped execute).
  // Wrapping twice would make the outer layer's reservation look like a foreign/ambiguous sibling.
  if (wrapped.has(tool.execute)) return
  const original = tool.execute.bind(tool)
  // Delegates without reserving. When the spawn is identifiable by key, it is registered as an
  // in-flight foreign spawn so a tier spawn with the same key cannot lend it a tier binding.
  const passthrough = async (input: any, context: any) => {
    const p = input ?? {}
    const parent = context?.sessionID
    if (!nonEmpty(p.agent) || typeof p.prompt !== "string" || !nonEmpty(parent)) {
      return original(input, context)
    }
    const exit = d.reservations.foreign({
      parentSessionID: parent,
      agentID: p.agent,
      promptText: p.prompt,
    })
    const signal: AbortSignal | undefined = context?.signal
    signal?.addEventListener("abort", exit, { once: true })
    // A background spawn returns before its child starts, so the protection must outlive the call
    // (until the store's TTL); otherwise a later same-key tier spawn could lend its reservation to
    // this child. Only failure or abort proves no child is coming and drops it early.
    const background = p.background === true
    let ok = false
    try {
      const result = await original(input, context)
      ok = true
      return result
    } finally {
      signal?.removeEventListener("abort", exit)
      if (!ok || !background) exit()
    }
  }
  const execute = async (input: any, context: any) => {
    const payload: Record<string, unknown> = input ?? {}
    if (nonEmpty(payload.model) || nonEmpty(payload.sessionID)) return passthrough(input, context)
    const agentID = payload.agent
    const prompt = payload.prompt
    if (!nonEmpty(agentID)) return original(input, context)

    const decl = await d.readDecl(agentID)
    const route = resolvePrecedence({ agentTier: decl?.tier, agentModel: decl?.model })
    if (route.source !== "tier") return passthrough(input, context)
    const tiers = await d.tiers()
    const pool = dedupe(Object.hasOwn(tiers, route.tier) ? (tiers[route.tier] ?? []) : [])
    if (pool.length === 0) {
      d.logger("warn", "subagent_tier_empty", { agentID, tier: route.tier })
      return passthrough(input, context)
    }
    if (typeof prompt !== "string") {
      // Without prompt text the child cannot be matched to a reservation.
      d.logger("warn", "subagent_prompt_missing", { agentID, tier: route.tier })
      return original(input, context)
    }

    const usable: { text: string; ref: ModelRef }[] = []
    for (const m of pool) {
      const ref = parseModelString(m)
      if (!ref) {
        d.logger("warn", "tier_member_invalid", { tier: route.tier, model: m })
        continue
      }
      if (await d.available(m)) usable.push({ text: m, ref })
      else d.logger("warn", "tier_member_unavailable", { tier: route.tier, model: m })
    }
    if (usable.length === 0) {
      throw new Error(`ModelTier: no available model in tier "${route.tier}"`)
    }
    const parentSessionID = context?.sessionID
    if (!nonEmpty(parentSessionID)) {
      // An empty parent id could never match a child's parentID: the reservation would be
      // unclaimable. Delegate unmodified (the chooser/prompt hook handles the child).
      d.logger("warn", "subagent_session_missing", { agentID, tier: route.tier })
      return original(input, context)
    }
    const signal: AbortSignal | undefined = context?.signal
    if (signal?.aborted) throw new Error("ModelTier: subagent spawn aborted before delegation")

    const chosen = pickRandom(usable, d.rng)
    let finishedOk = false
    const withdraw = d.reservations.add(
      { parentSessionID, agentID, promptText: prompt },
      { tier: route.tier, pool, agentID, model: chosen.text },
      (reason) => {
        // Failure/abort withdrawals are expected to leave the entry unclaimed; a successful finish
        // (foreground) or a TTL expiry (background, child never started) is not.
        if (reason === "withdrawn" && !finishedOk) return
        d.logger("warn", "subagent_reservation_unclaimed", {
          agentID,
          tier: route.tier,
          model: chosen.text,
          reason,
        })
      },
    )
    // The entry lives exactly as long as its spawn: the native tool awaits the child, whose first
    // prompt (the only claimer) happens inside this call. Abort, failure and completion all
    // withdraw it (background spawns excepted, see below), so a settled spawn can never leave a stale entry to confuse a later one.
    signal?.addEventListener("abort", withdraw, { once: true })
    // A background spawn returns before its child starts, so on success its entry must survive
    // until the child claims it (or TTL); only failure/abort withdraw it early.
    let ok = false
    try {
      const result = await original({ ...payload, model: chosen.text }, context)
      ok = true
      finishedOk = true
      return result
    } finally {
      signal?.removeEventListener("abort", withdraw)
      if (!ok || payload.background !== true) withdraw()
    }
  }
  wrapped.add(execute)
  tool.execute = execute
}
