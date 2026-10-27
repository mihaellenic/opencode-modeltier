export type ModelRef = { providerID: string; id: string }

// Outcome B (see src/overlay.ts): the host cannot resolve a plugin-owned provider, so a
// marker lives under the provider of the tier's first pool entry with a reserved id prefix.
export const MARKER_PREFIX = "tier-"

export function markerRef(tier: string, providerID: string): ModelRef {
  return { providerID, id: `${MARKER_PREFIX}${tier}` }
}

/** modelString(ref) -> tier, for markers that are actually registered right now. */
export type MarkerIndex = ReadonlyMap<string, string>

// A marker is identified by the registration index, never by its id alone: a real model that
// happens to be called `tier-*` (or lives under another provider) is a normal model.
export function parseMarker(model: ModelRef | undefined, markers: MarkerIndex): string | undefined {
  return model ? markers.get(modelString(model)) : undefined
}

/**
 * Conservative prefix check for dispatch guards and diagnostics only (never for deciding
 * that a model is a marker): true means "might be a marker, do not send it to a provider
 * unless the registration index says it is a real model".
 */
export function looksReserved(model: ModelRef | undefined): boolean {
  return model?.id.startsWith(MARKER_PREFIX) === true
}

export function parseModelString(value: string): ModelRef | undefined {
  const i = value.indexOf("/")
  if (i <= 0 || i === value.length - 1) return undefined
  return { providerID: value.slice(0, i), id: value.slice(i + 1) }
}

export function modelString(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}`
}
