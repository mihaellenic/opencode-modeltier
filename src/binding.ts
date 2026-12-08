import {
  baseModel,
  entryString,
  looksReserved,
  type MarkerIndex,
  type ModelRef,
  modelString,
  parseMarker,
} from "./marker"

export type Binding =
  | {
      sessionID: string
      mode: "tier"
      tier: string
      pool: string[]
      current: string
      tried: string[]
      /** Retry switch persisted but not yet acknowledged by the host; cleared on acknowledgement. */
      pending?: { from: string; to: string }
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

function isPending(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false
  const p = v as Record<string, unknown>
  return isStr(p.from) && isStr(p.to)
}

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
      isStrList(b.tried) &&
      (b.pending === undefined || isPending(b.pending))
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
  /** Live registration index (registerMarkers().index()); prefix matching is not enough. */
  markers: MarkerIndex
  sessionHasParent: boolean
  /**
   * Caller contract for known-real evidence. A model whose id has the reserved `tier-` prefix
   * but is absent from `markers` is ambiguous: a stale marker (registration lost, e.g. after a
   * reload or provider change) or a genuine provider model with that name. It is only treated
   * as a concrete model (adopted/fixed) when this returns true, which the caller must base on
   * positive host-registry evidence (e.g. the model exists in the live model list and is not a
   * plugin registration). Omitted or false means "not verified" and fails closed.
   */
  knownReal?: (model: ModelRef) => boolean
}): PromptDecision {
  const marker = parseMarker(i.sessionModel, i.markers)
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
  const sm = i.sessionModel
  // Pending retry switch: the retry hook persisted `pending {from,to}` (and the new `current`)
  // before the host acknowledged the switch. Only a session still on exactly `from` is
  // unfinished and restored; any other model (including previously tried ones) is a manual choice.
  if (
    sm !== undefined &&
    i.binding?.mode === "tier" &&
    i.binding.pending &&
    modelString(sm) === baseModel(i.binding.pending.from) &&
    modelString(sm) !== baseModel(i.binding.current)
  ) {
    return { action: "restore", model: i.binding.current }
  }
  const matchesBinding =
    sm !== undefined &&
    i.binding !== undefined &&
    modelString(sm) === baseModel(i.binding.mode === "tier" ? i.binding.current : i.binding.model)
  if (sm && looksReserved(sm) && !matchesBinding) {
    // Unverified reserved-looking model outside the live index: never persist it as concrete.
    if (i.binding?.mode === "tier") return { action: "restore", model: i.binding.current }
    if (i.binding?.mode === "fixed") return { action: "restore", model: i.binding.model }
    if (i.managed) return lost
    return {
      action: "fail-closed",
      message: `ModelTier: model ${modelString(sm)} looks like a stale tier marker and is not a verified real model; choose a concrete model explicitly`,
    }
  }
  if (!i.binding) {
    if (i.managed) return lost
    return i.sessionModel
      ? { action: "adopt", model: entryString(i.sessionModel) }
      : { action: "keep" }
  }
  if (!i.sessionModel) return { action: "keep" }
  // Changing only the variant by hand is not a model change.
  const model = modelString(i.sessionModel)
  const expected = i.binding.mode === "tier" ? i.binding.current : i.binding.model
  return model === baseModel(expected)
    ? { action: "keep" }
    : { action: "fix", model: entryString(i.sessionModel), reason: "manual-override" }
}
