import { type DashboardOutput, MAX_CONFIGURED_MODELS, MAX_CONFIGURED_TIERS } from "./dashboard-rpc"
import { listLoggedSessions, MAX_NAME, type ModelCounts, readModelCounts } from "./model-counts"

export type DashboardDeps = {
  logPath: string
  directory: string
  getSession(
    sessionID: string,
    signal?: AbortSignal,
  ): Promise<{ location?: { directory?: string } } | undefined>
  loadConfig(): Promise<{ tiers: Record<string, string[]>; order: string[] }>
}

const SESSION_CONCURRENCY = 8

async function configuredTiers(deps: DashboardDeps): Promise<DashboardOutput["configured"]> {
  const { tiers, order } = await deps.loadConfig()
  if (order.length > MAX_CONFIGURED_TIERS) throw new Error("Too many configured tiers")
  const configured: DashboardOutput["configured"] = []
  for (const tier of order) {
    if (tier.length > MAX_NAME || !Object.hasOwn(tiers, tier)) throw new Error("Invalid tier")
    const models = tiers[tier]
    if (!Array.isArray(models) || models.length > MAX_CONFIGURED_MODELS)
      throw new Error("Invalid tier models")
    if (models.some((model) => typeof model !== "string" || model.length > MAX_NAME))
      throw new Error("Invalid tier model")
    configured.push({ tier, models: [...models] })
  }
  return configured
}

// Resolves every logged session and keeps those in this project's directory. Unresolved or
// throwing lookups are excluded and counted.
async function resolveProjectSessions(
  deps: DashboardDeps,
  ids: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<{ kept: Set<string>; excluded: number }> {
  const queue = [...ids]
  const kept = new Set<string>()
  let excluded = 0
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      if (signal.aborted) return
      try {
        const info = await deps.getSession(id, signal)
        const directory = info?.location?.directory
        if (directory === undefined) excluded += 1
        else if (directory === deps.directory) kept.add(id)
      } catch {
        excluded += 1
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SESSION_CONCURRENCY, queue.length) }, worker))
  return { kept, excluded }
}

// Read-only. Any cap, unreadable log, abort, bad input or failure is `undefined`; never throws.
export function createDashboardHandler(deps: DashboardDeps) {
  return async (input: unknown, signal: AbortSignal): Promise<DashboardOutput | undefined> => {
    try {
      const scope = (input as { scope?: unknown } | null | undefined)?.scope
      if (scope !== "global" && scope !== "project") return undefined
      if (signal.aborted) return undefined
      let excludedSessions = 0
      let counts: ModelCounts | undefined
      if (scope === "global") {
        counts = await readModelCounts(deps.logPath, "all", signal)
      } else {
        const ids = await listLoggedSessions(deps.logPath, signal)
        if (ids) {
          const resolved = await resolveProjectSessions(deps, ids, signal)
          if (signal.aborted) return undefined
          excludedSessions = resolved.excluded
          counts = await readModelCounts(deps.logPath, resolved.kept, signal)
        }
      }
      const configured = await configuredTiers(deps)
      if (signal.aborted) return undefined
      if (!counts) return { scope, recorded: false, counts: [], configured, excludedSessions: 0 }
      return { scope, recorded: true, counts: counts.counts, configured, excludedSessions }
    } catch {
      return undefined
    }
  }
}
