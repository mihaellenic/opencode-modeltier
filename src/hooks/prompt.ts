import { type Binding, type BindingStore, decidePrompt } from "../binding"
import type { TierMap } from "../config/tiers"
import type { Logger } from "../log"
import {
  baseModel,
  looksReserved,
  type MarkerIndex,
  type ModelRef,
  modelString,
  parseMarker,
  parseModelString,
} from "../marker"
import { dedupe, pickRandom, type Rng } from "../policy/select"
import { createSessionSerial, type SessionSerial } from "./serial"
import type { ChildReservation, ReservationClaim } from "./subagent"

/** Native task tool prepends this to the child's first prompt; reservations are keyed without it. */
export const CHILD_PROMPT_PREFIX = "You are a subagent spawned by another session.\n"

export type { ChildReservation, ReservationClaim }

export type PromptDeps = {
  session: {
    get(a: { sessionID: string }): Promise<any>
    switchModel(a: { sessionID: string; model: ModelRef }): Promise<void>
  }
  store: BindingStore
  /** Fresh each call (new sessions see the current pool). */
  tiers: () => Promise<TierMap>
  /** Live marker registration index (registerMarkers().index()). */
  markers: () => MarkerIndex
  /** Catalog snapshot lookup (ctx.model.list()); no provider calls. */
  available: (model: string) => Promise<boolean>
  claimReservation: (
    k: {
      parentSessionID: string
      agentID: string
      /** Child prompt text with the native subagent prefix removed. */
      promptText: string
    },
    /** The child's actual model; undefined for a tier-marker child (identity unobservable). */
    model?: string,
  ) => ReservationClaim | undefined
  /** Share one instance with the retry hook (Task 9); defaults to a private one. */
  serial?: SessionSerial
  /**
   * The tier marker the overlay gave an agent, if any. Some hosts create a session with no model
   * (e.g. `run --agent X`) and resolve the agent's model only when the request is built, after
   * this hook; an unbound session with no model then starts on that marker.
   */
  agentMarker?: (agentID: string) => Promise<ModelRef | undefined>
  /** Positive host-registry evidence that a reserved-looking id is a real model. */
  knownReal?: (model: ModelRef) => boolean
  rng: Rng
  logger: Logger
}

const asModel = (v: unknown): ModelRef | undefined => {
  if (typeof v !== "object" || v === null) return undefined
  const m = v as Record<string, unknown>
  return typeof m.providerID === "string" && typeof m.id === "string" && m.providerID && m.id
    ? {
        providerID: m.providerID,
        id: m.id,
        ...(typeof m.variant === "string" && m.variant ? { variant: m.variant } : {}),
      }
    : undefined
}

export function createPromptHook(
  d: PromptDeps,
): (event: { sessionID: string; prompt: { text: string } }) => Promise<void> {
  // Per-session FIFO: binding read/reservation/write/switch must not interleave.
  const serial = d.serial ?? createSessionSerial()

  async function handle(event: { sessionID: string; prompt: { text: string } }) {
    const { sessionID } = event
    const now = Date.now()
    const session = await d.session.get({ sessionID })
    let sessionModel = asModel(session?.model)
    const parentID: string | undefined =
      typeof session?.parentID === "string" && session.parentID ? session.parentID : undefined
    const sessionAgent: string | undefined =
      typeof session?.agent === "string" && session.agent ? session.agent : undefined
    // Storage errors propagate: fail closed rather than treat as unbound.
    const binding = await d.store.get(sessionID)
    const managed = binding ? true : await d.store.isManaged(sessionID)
    if (
      !sessionModel &&
      !binding &&
      !managed &&
      typeof session?.agent === "string" &&
      session.agent
    ) {
      sessionModel = await d.agentMarker?.(session.agent)
    }
    const decision = decidePrompt({
      binding,
      managed,
      sessionModel,
      markers: d.markers(),
      sessionHasParent: parentID !== undefined,
      knownReal: d.knownReal,
    })
    const created = binding?.createdAt ?? now
    // A missing reservation is only a warning when the child starts on a tier marker (strong
    // evidence the spawn wrapper should have reserved). Non-tier or explicit-model children are
    // legitimately unreserved, so there it is an info-level diagnostic.
    const claimFor = (markerChild: boolean, model?: string): ReservationClaim | undefined => {
      if (!parentID) return undefined
      const level = markerChild ? "warn" : "info"
      if (!sessionAgent) {
        d.logger(level, "child_reservation_missing", { sessionID, parentID, reason: "no-agent" })
        return undefined
      }
      const text = event.prompt.text
      const claim = d.claimReservation(
        {
          parentSessionID: parentID,
          agentID: sessionAgent,
          promptText: text.startsWith(CHILD_PROMPT_PREFIX)
            ? text.slice(CHILD_PROMPT_PREFIX.length)
            : text,
        },
        model,
      )
      if (!claim)
        d.logger(level, "child_reservation_missing", { sessionID, agentID: sessionAgent, parentID })
      return claim
    }

    // Session-selection evidence for a NEW tier binding. Call only after the binding is durable
    // (and, for markers, the host switch succeeded). It is not a provider request or usage count.
    const logSelection = (
      source: "marker" | "reservation",
      tier: string,
      model: string,
      pool: string[],
    ) =>
      d.logger("info", "selection", {
        sessionID,
        ...(sessionAgent ? { agentID: sessionAgent } : {}),
        tier,
        model,
        pool,
        source,
      })

    // After a failed put: release only when storage proves nothing durable was written (no
    // binding, not managed). A partial or unverifiable write consumes the reservation so it
    // cannot be recycled to an unrelated child; the session itself fails closed/restores.
    const settleFailedPut = async (claim: ReservationClaim | undefined) => {
      if (!claim) return
      let safe = false
      try {
        safe = !(await d.store.get(sessionID)) && !(await d.store.isManaged(sessionID))
      } catch {
        safe = false
      }
      if (safe) claim.release()
      else claim.commit()
    }

    switch (decision.action) {
      case "fail-closed":
        throw new Error(decision.message)
      case "keep": {
        if (binding?.mode === "tier" && (binding.tried.length > 0 || binding.pending)) {
          const { pending: _p, ...rest } = binding
          await d.store.put({ ...rest, tried: [], updatedAt: now })
        }
        return
      }
      case "restore": {
        const model = parseModelString(decision.model)
        if (!model) throw new Error(`ModelTier: stored model "${decision.model}" is invalid`)
        // Switch first: `pending` is the evidence of an unfinished retry switch, so it is cleared
        // only after the host accepted the switch (a failed switch is retried next prompt).
        await d.session.switchModel({ sessionID, model })
        if (binding?.mode === "tier" && (binding.tried.length > 0 || binding.pending)) {
          const { pending: _p, ...rest } = binding
          await d.store.put({ ...rest, tried: [], updatedAt: now })
        }
        return
      }
      case "fix": {
        await d.store.put({
          sessionID,
          mode: "fixed",
          model: decision.model,
          reason: decision.reason,
          createdAt: created,
          updatedAt: now,
        })
        return
      }
      case "adopt": {
        // Reservation lookup precedes adoption so reserved subagents get a tier binding.
        let claim = claimFor(false, decision.model)
        // The child's actual model must belong to the reservation pool; otherwise (a swap or
        // override) the reservation does not describe this child: give it back, adopt as fixed.
        const member = [decision.model, baseModel(decision.model)].find((m) =>
          claim?.reservation.pool.includes(m),
        )
        if (claim && member === undefined) {
          d.logger("warn", "reservation_model_outside_pool", {
            sessionID,
            tier: claim.reservation.tier,
            model: decision.model,
          })
          claim.release()
          claim = undefined
        }
        try {
          if (claim) {
            await d.store.put({
              sessionID,
              mode: "tier",
              tier: claim.reservation.tier,
              pool: dedupe(claim.reservation.pool),
              current: member ?? decision.model,
              tried: [],
              createdAt: now,
              updatedAt: now,
            })
          } else {
            await d.store.put({
              sessionID,
              mode: "fixed",
              model: decision.model,
              reason: "adopted-unbound",
              createdAt: now,
              updatedAt: now,
            })
          }
        } catch (e) {
          await settleFailedPut(claim)
          throw e
        }
        claim?.commit()
        if (claim) {
          logSelection(
            "reservation",
            claim.reservation.tier,
            member ?? decision.model,
            dedupe(claim.reservation.pool),
          )
        }
        return
      }
      case "resolve-marker": {
        // A reserved child that nevertheless starts on a marker consumes its reservation:
        // leaving it queued would mis-bind a later child with an identical key.
        let claim = claimFor(true)
        if (claim && claim.reservation.tier !== decision.tier) {
          d.logger("warn", "reservation_tier_mismatch", {
            sessionID,
            marker: decision.tier,
            reserved: claim.reservation.tier,
          })
          claim.release()
          claim = undefined
        }
        let committed = false
        try {
          // A reserved marker child resolves against the reserved snapshot and selection.
          const pool = claim
            ? dedupe(claim.reservation.pool)
            : dedupe((await d.tiers())[decision.tier] ?? [])
          const usable: { text: string; ref: ModelRef }[] = []
          for (const m of pool) {
            const ref = parseModelString(m)
            if (!ref) {
              d.logger("warn", "tier_member_invalid", { tier: decision.tier, model: m })
              continue
            }
            if (await d.available(m)) usable.push({ text: m, ref })
            else d.logger("warn", "tier_member_unavailable", { tier: decision.tier, model: m })
          }
          if (usable.length === 0) {
            throw new Error(`ModelTier: no available model in tier "${decision.tier}"`)
          }
          const reserved = claim?.reservation.model
          const chosen = usable.find((u) => u.text === reserved) ?? pickRandom(usable, d.rng)
          const next: Binding = {
            sessionID,
            mode: "tier",
            tier: decision.tier,
            pool,
            current: chosen.text,
            tried: [],
            createdAt: now,
            updatedAt: now,
          }
          // store.put marks the session managed before writing the binding, so a crash or
          // switch failure after this restores (or fails closed), never rerolls.
          try {
            await d.store.put(next)
          } catch (e) {
            committed = true
            await settleFailedPut(claim)
            throw e
          }
          // Durable binding exists: the reservation is consumed even if the switch fails
          // (the next prompt restores the binding), so it must never bind another child.
          claim?.commit()
          committed = true
          await d.session.switchModel({ sessionID, model: chosen.ref })
          logSelection("marker", decision.tier, chosen.text, pool)
        } catch (e) {
          if (!committed) claim?.release()
          throw e
        }
        return
      }
    }
  }

  return (event) => serial(event.sessionID, () => handle(event))
}

/**
 * Dispatch guard: a marker must never reach a provider. Registered markers always throw;
 * reserved-looking ids (stale markers) and the legacy `modeltier` provider throw unless
 * `knownReal` positively verifies them. Real models pass.
 */
export function createContextGuard(
  d: { markers?: () => MarkerIndex; knownReal?: (model: ModelRef) => boolean } = {},
): (event: { sessionID: string; model?: ModelRef }) => void {
  return (event) => {
    const model = event.model
    if (!model) return
    const isMarker =
      parseMarker(model, d.markers?.() ?? new Map()) !== undefined || looksReserved(model)
    if (isMarker) {
      throw new Error(
        `ModelTier: tier marker ${modelString(model)} cannot be used as a model; start a new session or choose a concrete model`,
      )
    }
  }
}

/**
 * Title requests are made on the session model outside the primary request path. When that model
 * is a marker, answer with a placeholder instead of dispatching the request.
 */
export function createTitleGuard(
  guard: (event: { sessionID: string; model?: ModelRef }) => void,
  placeholder: string,
): (event: { sessionID: string; model?: ModelRef; result?: string }) => void {
  return (event) => {
    try {
      guard(event)
    } catch {
      event.result = placeholder
    }
  }
}
