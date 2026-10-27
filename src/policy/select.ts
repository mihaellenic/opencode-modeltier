export type Rng = () => number

export function pickRandom<T>(items: readonly T[], rng: Rng): T {
  if (items.length === 0) throw new Error("pickRandom: empty list")
  const i = Math.min(items.length - 1, Math.floor(rng() * items.length))
  return items[i] as T
}

export function dedupe(pool: readonly string[]): string[] {
  return [...new Set(pool)]
}

export function nextUntried(
  pool: readonly string[],
  tried: ReadonlySet<string>,
  available: (model: string) => boolean,
  rng: Rng,
): { next: string | undefined; skipped: string[] } {
  const skipped: string[] = []
  const candidates: string[] = []
  for (const model of pool) {
    if (tried.has(model)) continue
    if (available(model)) candidates.push(model)
    else skipped.push(model)
  }
  return { next: candidates.length ? pickRandom(candidates, rng) : undefined, skipped }
}

export type Routing =
  | { source: "invocation"; model: string }
  | { source: "tier"; tier: string }
  | { source: "agent-model"; model: string }
  | { source: "native" }

export function resolvePrecedence(i: {
  invocationModel?: string
  agentTier?: string
  agentModel?: string
}): Routing {
  if (i.invocationModel) return { source: "invocation", model: i.invocationModel }
  if (i.agentTier) return { source: "tier", tier: i.agentTier }
  if (i.agentModel) return { source: "agent-model", model: i.agentModel }
  return { source: "native" }
}

/**
 * Random source. `MODELTIER_SEED` makes it deterministic, but only under NODE_ENV=test so a
 * stray variable can never make production selection predictable.
 */
export function rngFromEnv(env: NodeJS.ProcessEnv): Rng {
  const seed = env.NODE_ENV === "test" ? Number(env.MODELTIER_SEED) : Number.NaN
  if (env.MODELTIER_SEED === undefined || env.MODELTIER_SEED === "" || !Number.isFinite(seed)) {
    return Math.random
  }
  // mulberry32
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
