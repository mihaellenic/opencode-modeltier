import { type ModelRef, modelString, parseMarker } from "./marker"

export type Binding =
  | {
      sessionID: string
      mode: "tier"
      tier: string
      pool: string[]
      current: string
      tried: string[]
      createdAt: number
      updatedAt: number
    }
  | {
      sessionID: string
      mode: "fixed"
      model: string
      reason: "adopted-unbound" | "explicit" | "manual-override"
      createdAt: number
      updatedAt: number
    }

export interface BindingStore {
  get(sessionID: string): Promise<Binding | undefined>
  put(binding: Binding): Promise<void>
  isManaged(sessionID: string): Promise<boolean>
  markManaged(sessionID: string): Promise<void>
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr)
const REASONS = ["adopted-unbound", "explicit", "manual-override"]

function isBinding(v: unknown, sessionID: string): v is Binding {
  if (typeof v !== "object" || v === null) return false
  const b = v as Record<string, unknown>
  if (b.sessionID !== sessionID || !isNum(b.createdAt) || !isNum(b.updatedAt)) return false
  if (b.mode === "fixed") return isStr(b.model) && REASONS.includes(b.reason as string)
  if (b.mode === "tier") {
    return (
      isStr(b.tier) &&
      isStrList(b.pool) &&
      b.pool.length > 0 &&
      isStr(b.current) &&
      isStrList(b.tried)
    )
  }
  return false
}

/**
 * Corrupted records fail closed: `get`/`isManaged` throw rather than treating a
 * malformed value as absent (which would allow silent adoption or reroll).
 * Storage rejections propagate unchanged.
 *
 * Missing-key contract: the plugin storage `get` returns `Schema.Json | undefined`
 * (@opencode/plugin promise/storage.d.ts); only `undefined` means missing. `null`
 * is a valid Json value, so a stored null is corruption and is rejected.
 */
export function createBindingStore(storage: {
  get(key: string): Promise<unknown>
  set(key: string, v: never): Promise<void>
}): BindingStore {
  const set = (key: string, value: unknown) => storage.set(key, value as never)
  return {
    async get(sessionID) {
      const raw = await storage.get(`binding:${sessionID}`)
      if (raw === undefined) return undefined
      if (!isBinding(raw, sessionID)) {
        throw new Error(`ModelTier: corrupted binding record for session ${sessionID}`)
      }
      return raw
    },
    async put(binding) {
      // Every stored decision (tier or fixed) marks the session managed first, so
      // a later loss of the binding record is diagnosed (fail-closed) instead of
      // silently adopted or rerolled.
      await set(`managed:${binding.sessionID}`, true)
      await set(`binding:${binding.sessionID}`, binding)
    },
    async isManaged(sessionID) {
      const raw = await storage.get(`managed:${sessionID}`)
      if (raw === undefined) return false
      if (raw !== true) {
        throw new Error(`ModelTier: corrupted managed flag for session ${sessionID}`)
      }
      return true
    },
    async markManaged(sessionID) {
      await set(`managed:${sessionID}`, true)
    },
  }
}

export type PromptDecision =
  | { action: "resolve-marker"; tier: string }
  | { action: "keep" }
  | { action: "restore"; model: string }
  | { action: "fix"; model: string; reason: "manual-override" | "explicit" }
  | { action: "adopt"; model: string }
  | { action: "fail-closed"; message: string }

/**
 * Pure reconciliation of a prompt against the stored binding.
 *
 * `sessionHasParent` is deliberately not used for the decision: a child session
 * with no binding and a concrete model yields `adopt`, but the prompt hook must
 * consult the child reservation store BEFORE applying `adopt`, so a reserved
 * subagent gets a tier binding instead of being adopted as fixed.
 */
export function decidePrompt(i: {
  binding?: Binding
  managed: boolean
  sessionModel?: ModelRef
  sessionHasParent: boolean
}): PromptDecision {
  const marker = parseMarker(i.sessionModel)
  const lost: PromptDecision = {
    action: "fail-closed",
    message:
      "ModelTier: this session's model binding was lost; start a new session or choose a concrete model explicitly",
  }
  if (marker !== undefined) {
    // A stale marker never rerolls: restore the stored choice, or fail closed.
    if (i.binding?.mode === "tier") return { action: "restore", model: i.binding.current }
    if (i.binding?.mode === "fixed") return { action: "restore", model: i.binding.model }
    return i.managed ? lost : { action: "resolve-marker", tier: marker }
  }
  if (!i.binding) {
    if (i.managed) return lost
    return i.sessionModel
      ? { action: "adopt", model: modelString(i.sessionModel) }
      : { action: "keep" }
  }
  if (!i.sessionModel) return { action: "keep" }
  const model = modelString(i.sessionModel)
  const expected = i.binding.mode === "tier" ? i.binding.current : i.binding.model
  return model === expected
    ? { action: "keep" }
    : { action: "fix", model, reason: "manual-override" }
}
