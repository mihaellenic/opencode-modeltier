import type { Binding, BindingStore } from "../binding"
import type { Logger } from "../log"
import { baseModel, type ModelRef, modelString, parseModelString } from "../marker"
import { isQualifyingFailure } from "../policy/classify"
import { dedupe, nextUntried, type Rng } from "../policy/select"
import { createSessionSerial, type SessionSerial } from "./serial"

export type RetryDeps = {
  session: { switchModel(a: { sessionID: string; model: ModelRef }): Promise<void> }
  store: BindingStore
  /** Catalog snapshot lookup (no provider calls). */
  available: (model: string) => Promise<boolean>
  rng: Rng
  logger: Logger
  /** Share the prompt hook's instance so binding reads/writes never interleave. */
  serial?: SessionSerial
}

type TierBinding = Extract<Binding, { mode: "tier" }>

type RetryEvent = {
  sessionID: string
  model: unknown
  error: unknown
  attempt: number
  decision: unknown
}

const asModel = (v: unknown): ModelRef | undefined => {
  if (typeof v !== "object" || v === null) return undefined
  const m = v as Record<string, unknown>
  return typeof m.providerID === "string" && typeof m.id === "string" && m.providerID && m.id
    ? { providerID: m.providerID, id: m.id }
    : undefined
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const m = (error as Record<string, unknown>).message
    if (typeof m === "string" && m) return m
  }
  return typeof error === "string" ? error : "unknown error"
}

/**
 * Same-tier fallback. The retry decision type carries no message field, so exhaustion is made
 * user-visible by setting `retry:false` and throwing (verified end to end in Task 12).
 *
 * Persisted pending switch: the new `current`, `tried` and `pending {from,to}` are stored BEFORE
 * `switchModel`. `pending` is cleared once the switch is acknowledged and retained if it fails,
 * so the prompt hook restores `to` only for a session still on exactly `from`; any other model
 * (including a previously tried one) is a manual override. Events whose model is not the
 * binding's `current` (stale/duplicate) or not in the pool are ignored, except a repeat for
 * `pending.from`, which re-attempts the same target without a new fallback.
 */
export function createRetryHook(d: RetryDeps): (event: RetryEvent) => Promise<void> {
  const serial = d.serial ?? createSessionSerial()

  async function switchTo(event: RetryEvent, binding: TierBinding, next: string, from: string) {
    const model = parseModelString(next) as ModelRef
    try {
      await d.session.switchModel({ sessionID: event.sessionID, model })
    } catch (e) {
      d.logger("error", "switch_failed", { sessionID: event.sessionID, model: next })
      event.decision = { retry: false }
      throw e
    }
    try {
      const { pending: _p, ...rest } = binding
      await d.store.put({ ...rest, updatedAt: Date.now() })
    } catch {
      // Harmless: the prompt hook sees the session on `to` and clears the stale pending.
      d.logger("warn", "pending_clear_failed", { sessionID: event.sessionID })
    }
    d.logger("info", "fallback", { sessionID: event.sessionID, tier: binding.tier, from, to: next })
    event.decision = { retry: true, delay: 0 }
  }

  async function handle(event: RetryEvent) {
    const binding = await d.store.get(event.sessionID)
    if (!binding || binding.mode !== "tier") return
    if (!isQualifyingFailure(event.error)) return

    const failed = asModel(event.model)
    const failedStr =
      failed && modelString(failed) !== baseModel(binding.current)
        ? modelString(failed)
        : binding.current
    const pool = dedupe(binding.pool)
    if (!pool.includes(failedStr)) return

    if (binding.pending && failedStr === binding.pending.from && failedStr !== binding.current) {
      if (parseModelString(binding.pending.to) === undefined) return
      await switchTo(event, binding, binding.pending.to, failedStr)
      return
    }
    if (failedStr !== binding.current) return

    const tried = new Set(binding.tried)
    tried.add(failedStr)

    const snapshot = new Map<string, boolean>()
    for (const m of pool)
      snapshot.set(m, parseModelString(m) !== undefined && (await d.available(m)))
    const { next, skipped: newlySkipped } = nextUntried(
      pool,
      tried,
      (m) => snapshot.get(m) === true,
      d.rng,
    )
    // Earlier fallbacks already folded unavailable members into `tried`; re-derive them from the
    // same snapshot so the exhaustion report still lists them.
    const skipped = pool.filter((m) => newlySkipped.includes(m) || snapshot.get(m) === false)

    // Unavailable members count as tried so they are never revisited.
    const allTried = [...tried, ...skipped.filter((m) => !tried.has(m))]
    const now = Date.now()
    const { pending: _old, ...base } = binding

    if (next === undefined) {
      try {
        await d.store.put({ ...base, tried: allTried, updatedAt: now })
      } catch (e) {
        event.decision = { retry: false }
        throw e
      }
      const last = errorMessage(event.error)
      d.logger("error", "exhausted", {
        sessionID: event.sessionID,
        tier: binding.tier,
        tried: allTried,
        unavailable: skipped,
        error: last,
      })
      event.decision = { retry: false }
      const missing = skipped.length ? `; unavailable: ${skipped.join(", ")}` : ""
      throw new Error(
        `ModelTier: all models in tier "${binding.tier}" failed (${[...tried].join(", ")})${missing}; last error: ${last}`,
      )
    }

    const pendingBinding: TierBinding = {
      ...base,
      current: next,
      tried: allTried,
      pending: { from: failedStr, to: next },
      updatedAt: now,
    }
    try {
      await d.store.put(pendingBinding)
    } catch (e) {
      event.decision = { retry: false }
      throw e
    }
    await switchTo(event, pendingBinding, next, failedStr)
  }

  return (event) => serial(event.sessionID, () => handle(event))
}
