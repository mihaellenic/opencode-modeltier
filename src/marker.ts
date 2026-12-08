export type ModelRef = { providerID: string; id: string; variant?: string }

// Markers are models of a plugin-owned provider: `modeltier/<tier>`.
export const MARKER_PROVIDER = "modeltier"

export function markerRef(tier: string): ModelRef {
  return { providerID: MARKER_PROVIDER, id: tier }
}

/** modelString(ref) -> tier, for markers that are actually registered right now. */
export type MarkerIndex = ReadonlyMap<string, string>

// A registered marker is identified through the live registration index.
export function parseMarker(model: ModelRef | undefined, markers: MarkerIndex): string | undefined {
  return model ? markers.get(modelString(model)) : undefined
}

/**
 * Dispatch guard and diagnostics: anything under the marker provider must never reach a
 * real provider, whether or not a tier of that name is registered right now.
 */
export function looksReserved(model: ModelRef | undefined): boolean {
  return model?.providerID === MARKER_PROVIDER
}

/** `provider/model` or `provider/model#variant`, as the host writes it. */
export function parseModelString(value: string): ModelRef | undefined {
  const base = baseModel(value)
  const i = base.indexOf("/")
  if (i <= 0 || i === base.length - 1) return undefined
  const ref: ModelRef = { providerID: base.slice(0, i), id: base.slice(i + 1) }
  if (base === value) return ref
  const variant = value.slice(base.length + 1)
  return variant ? { ...ref, variant } : undefined
}

/** Model identity without the variant. */
export function modelString(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}`
}

/** Tier entry form, variant included. The host's "default" variant means none. */
export function entryString(ref: ModelRef): string {
  const { variant } = ref
  return variant && variant !== "default" ? `${modelString(ref)}#${variant}` : modelString(ref)
}

export function baseModel(entry: string): string {
  const i = entry.indexOf("#")
  return i < 0 ? entry : entry.slice(0, i)
}

/** Does a model running as `actual` satisfy `entry`? An entry without a variant accepts any. */
export function sameModel(entry: string, actual: string): boolean {
  return entry === actual || entry === baseModel(actual)
}

/** Every tier entry a catalog model can satisfy. */
export function catalogEntries(m: {
  providerID: string
  id: string
  variants?: readonly { id: string }[]
}): string[] {
  const base = modelString(m)
  return [base, ...(m.variants ?? []).map((v) => `${base}#${v.id}`)]
}
