export type ModelRef = { providerID: string; id: string }

export const MARKER_PROVIDER = "modeltier"

export function markerRef(tier: string): ModelRef {
  return { providerID: MARKER_PROVIDER, id: tier }
}

export function parseMarker(model: ModelRef | undefined): string | undefined {
  return model?.providerID === MARKER_PROVIDER ? model.id : undefined
}

export function parseModelString(value: string): ModelRef | undefined {
  const i = value.indexOf("/")
  if (i <= 0 || i === value.length - 1) return undefined
  return { providerID: value.slice(0, i), id: value.slice(i + 1) }
}

export function modelString(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}`
}
