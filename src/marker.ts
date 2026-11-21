export type ModelRef = { providerID: string; id: string }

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

export function parseModelString(value: string): ModelRef | undefined {
  const i = value.indexOf("/")
  if (i <= 0 || i === value.length - 1) return undefined
  return { providerID: value.slice(0, i), id: value.slice(i + 1) }
}

export function modelString(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}`
}
