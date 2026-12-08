import { basename } from "node:path"
import { inspectAgentDecl } from "../config/agents"
import { LARGE_POOL_THRESHOLD, readTierLayer } from "../config/tiers"
import { readConfig } from "./files"

export type Locations = { globalDir: string; projectDir: string }
export type Scope = "global" | "project"

const segment = /^[a-zA-Z0-9_@][a-zA-Z0-9_.:@+%~-]{0,191}$/
export const safeId = (value: unknown): value is string =>
  typeof value === "string" &&
  segment.test(value) &&
  !["__proto__", "prototype", "constructor"].includes(value)

export const safeRef = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 256 && value.split("/").every(safeId)

const safeEntry = (value: unknown): value is string => {
  if (typeof value !== "string") return false
  const [base, variant, ...rest] = value.split("#")
  return rest.length === 0 && safeRef(base) && (variant === undefined || safeId(variant))
}

export const realModel = (value: unknown): value is string =>
  safeEntry(value) && value.includes("/") && !value.startsWith("modeltier/")

const displayId = (value: string) => (safeEntry(value) ? value : "(unsupported identifier)")

export function createManagementContext(
  d: Locations & {
    listModels: () => Promise<string[]>
    listAgents: () => Promise<string[]>
  },
) {
  return async () => {
    const readTier = async (file: string) => {
      try {
        return { file, text: readConfig(file) }
      } catch {
        return { file, error: "Cannot read configuration safely." }
      }
    }
    const [global, project, modelIDs, agentIDs] = await Promise.all([
      readTierLayer(d.globalDir, readTier),
      readTierLayer(d.projectDir, readTier),
      d.listModels(),
      d.listAgents(),
    ])
    const scopes = { global, project }
    const models = [...new Set(modelIDs.filter(realModel))].sort().slice(0, 1000)
    const agents = await Promise.all(
      agentIDs
        .filter(safeRef)
        .slice(0, 100)
        .map(async (id) => {
          const a = await inspectAgentDecl({
            ...d,
            agentID: id,
            logger: () => {},
            read: async (file) => readConfig(file),
          })
          return {
            id,
            invalid: a.invalid !== undefined,
            model: a.decl?.model && displayId(a.decl.model),
            tier: a.decl?.tier && displayId(a.decl.tier),
            declaredTiers: a.layers.flatMap(({ scope, decl }) =>
              decl.tier ? [{ scope, name: displayId(decl.tier) }] : [],
            ),
          }
        }),
    )
    const tiers = (project.failed ? [] : [...new Set([...project.order, ...global.order])])
      .slice(0, 100)
      .map((name) => {
        const scope = Object.hasOwn(project.tiers, name) ? "project" : "global"
        return {
          name: displayId(name),
          scope,
          models: (scopes[scope].tiers[name] ?? []).slice(0, 100).map(displayId),
          replacesGlobal: scope === "project" && Object.hasOwn(global.tiers, name),
        }
      })
    return {
      scopes: (["project", "global"] as const).map((scope) => ({
        scope,
        files: scopes[scope].files.map((file) => basename(file)),
        status: scopes[scope].failed
          ? ("invalid" as const)
          : scopes[scope].files.length
            ? ("present" as const)
            : ("missing" as const),
        warnings: scopes[scope].diagnostics.filter(({ level }) => level === "warn").length,
        pools: scopes[scope].order.slice(0, 100).map((name) => ({
          name: displayId(name),
          models: (scopes[scope].tiers[name] ?? []).slice(0, 100).map(displayId),
        })),
      })),
      tiers,
      agents,
      models,
      truncated:
        modelIDs.filter(realModel).length > models.length ||
        agentIDs.length > agents.length ||
        [global, project].some(
          (layer) =>
            layer.order.length > 100 || Object.values(layer.tiers).some((p) => p.length > 100),
        ),
    }
  }
}

export type ManagementContext = Awaited<ReturnType<ReturnType<typeof createManagementContext>>>

export function review(snapshot: ManagementContext): string {
  const available = new Set(snapshot.models)
  const tiers = new Map(snapshot.tiers.map((tier) => [tier.name, tier]))
  return [
    "ModelTier configuration review",
    "",
    ...snapshot.scopes.map(
      ({ scope, files, status, warnings }) =>
        `${scope}: ${status}${files.length ? ` (${files.join(", ")})` : ""}${warnings ? `; ${warnings} invalid entries` : ""}`,
    ),
    ...(snapshot.scopes.find((s) => s.scope === "project")?.status === "invalid"
      ? ["Invalid project config blocks all tiers. Resolve the project file before using tiers."]
      : []),
    "",
    "Effective pools:",
    ...snapshot.tiers.map(({ name, scope, models, replacesGlobal }) => {
      const pool = models.map((model) => `${model}${available.has(model) ? "" : " (unavailable)"}`)
      return `  ${name} [${scope}${replacesGlobal ? "; replaces global" : ""}]: ${pool.length ? pool.join(", ") : "(empty)"}${pool.length > LARGE_POOL_THRESHOLD ? " (exceeds retry budget)" : ""}`
    }),
    ...(snapshot.tiers.length === 0 ? ["  No effective tiers."] : []),
    "",
    "Agent assignments:",
    ...snapshot.agents.map(({ id, tier, invalid, model, declaredTiers }) => {
      if (invalid) return `  ${id}: invalid declaration`
      if (tier === undefined && model?.startsWith("modeltier/")) {
        const name = model.slice("modeltier/".length)
        const missing = tiers.get(name)?.models.length ? "" : " (undefined or empty)"
        return `  ${id} → ${name} [model: ${model}]${missing}`
      }
      if (tier === undefined) return `  ${id}: native resolution${model ? ` (${model})` : ""}`
      const usable = tiers.get(tier)?.models.length
      const declarations = declaredTiers.map(({ scope, name }) => `${scope}: ${name}`).join(", ")
      return `  ${id} → ${tier}${declarations ? ` [${declarations}]` : ""}${!usable ? " (undefined or empty; uses native resolution)" : model ? ` (${model} overridden)` : ""}`
    }),
    "",
    `Available models (${snapshot.models.length}):`,
    ...(snapshot.models.length === 0 ? ["  None. Configure a provider first."] : snapshot.models),
    ...(snapshot.truncated
      ? ["Some inventory entries were omitted (size or unsupported identifier)."]
      : []),
    "",
    snapshot.tiers.length === 0
      ? "Next: /modeltier initialize project tiers using available models"
      : "Next: /modeltier assign the reviewer agent to a tier in this project",
    "Config edits require a preview and a separate approval.",
  ].join("\n")
}
