import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { getNodeValue, type ParseError, parseTree, printParseErrorCode } from "jsonc-parser"
import type { Logger } from "../log"

export type TierMap = Record<string, string[]>
type TierConfig = { tiers: TierMap; order: string[] }

function setOwn(target: TierMap, key: string, value: string[]) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

export type Diagnostic = { file: string; level: "warn" | "error"; message: string }

export const LARGE_POOL_THRESHOLD = 10

export function globalTierFile(env: NodeJS.ProcessEnv, home: string): string {
  const base = env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(home, ".config")
  return join(base, "opencode", "modeltier.jsonc")
}

export function projectTierFile(directory: string): string {
  return join(directory, ".opencode", "modeltier.jsonc")
}

function isModelId(v: unknown): v is string {
  if (typeof v !== "string") return false
  const i = v.indexOf("/")
  return i > 0 && i < v.length - 1
}

export function parseTierFile(
  text: string,
  file: string,
): TierConfig & { diagnostics: Diagnostic[] } {
  const fail = (why: string) => ({
    tiers: Object.create(null) as TierMap,
    order: [],
    diagnostics: [{ file, level: "error" as const, message: `${file}: ${why}` }],
  })
  const errors: ParseError[] = []
  const root = parseTree(text, errors, { allowTrailingComma: true })
  if (errors.length > 0) {
    return fail(`invalid JSONC (${printParseErrorCode(errors[0]?.error ?? 1)})`)
  }
  if (root?.type !== "object") return fail("expected a JSON object")
  const tiersNode = root.children?.findLast((p) => p.children?.[0]?.value === "tiers")
    ?.children?.[1]
  if (tiersNode?.type !== "object") {
    return fail(`expected "tiers" to be an object`)
  }
  const rawTiers = getNodeValue(tiersNode) as Record<string, unknown>
  // Object.keys would put integer-like names first, regardless of their order in the file.
  const order = new Set<string>()
  for (const property of tiersNode.children ?? []) {
    const name: unknown = property.children?.[0]?.value
    // The previous JSONC object parser omitted this key; keep it excluded.
    if (typeof name === "string" && name !== "__proto__") order.add(name)
  }
  const tiers: TierMap = Object.create(null)
  const diagnostics: Diagnostic[] = []
  for (const name of order) {
    const pool = rawTiers[name]
    if (!Array.isArray(pool))
      return fail(`tier "${name}" must be an array of "provider/model" strings`)
    const out: string[] = []
    for (const entry of pool) {
      if (!isModelId(entry)) {
        diagnostics.push({
          file,
          level: "warn",
          message: `${file}: tier "${name}" dropped invalid entry ${JSON.stringify(entry)} (expected "provider/model")`,
        })
      } else if (!out.includes(entry)) out.push(entry)
    }
    setOwn(tiers, name, out)
  }
  return { tiers, order: [...order], diagnostics }
}

export function mergeTiers(global: TierMap, project: TierMap): TierMap {
  const out: TierMap = Object.create(null)
  for (const src of [global, project])
    for (const k of Object.keys(src)) setOwn(out, k, src[k] as string[])
  return out
}

export async function readTierLayer(
  dir: string,
  read = readIfExists,
): Promise<TierConfig & { diagnostics: Diagnostic[]; files: string[]; failed: boolean }> {
  const jsonc = join(dir, "modeltier.jsonc")
  const json = join(dir, "modeltier.json")
  const [a, b] = await Promise.all([read(jsonc), read(json)])
  const diagnostics: Diagnostic[] = []
  for (const r of [a, b])
    if (r.error) diagnostics.push({ file: r.file ?? dir, level: "error", message: r.error })
  if (a.text !== undefined && b.text !== undefined) {
    diagnostics.push({
      file: dir,
      level: "error",
      message: `${jsonc} and ${json} both exist (ambiguous); neither is used. Remove one.`,
    })
    return {
      tiers: Object.create(null),
      order: [],
      diagnostics,
      files: [jsonc, json],
      failed: true,
    }
  }
  const chosen =
    a.text !== undefined
      ? { file: jsonc, text: a.text }
      : b.text !== undefined
        ? { file: json, text: b.text }
        : undefined
  const readFailed = a.error !== undefined || b.error !== undefined
  if (!chosen)
    return {
      tiers: Object.create(null),
      order: [],
      diagnostics,
      files: [],
      failed: readFailed,
    }
  const parsed = parseTierFile(chosen.text, chosen.file)
  return {
    ...parsed,
    diagnostics: [...diagnostics, ...parsed.diagnostics],
    files: [chosen.file],
    failed: parsed.diagnostics.some((d) => d.level === "error") || readFailed,
  }
}

async function readIfExists(
  file: string,
): Promise<{ file: string; text?: string; error?: string }> {
  try {
    return { file, text: await readFile(file, "utf8") }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { file }
    return { file, error: `${file}: cannot read (${(e as Error).message})` }
  }
}

export async function loadTierConfig(o: {
  globalDir: string
  projectDir: string
  logger?: Logger
}): Promise<TierConfig> {
  try {
    const g = await readTierLayer(o.globalDir)
    const p = await readTierLayer(o.projectDir)
    for (const d of [...g.diagnostics, ...p.diagnostics]) {
      o.logger?.(d.level, "tier_file_diagnostic", { file: d.file, message: d.message })
    }
    const merged = p.failed ? mergeTiers({}, {}) : mergeTiers(g.tiers, p.tiers)
    for (const [tier, pool] of Object.entries(merged)) {
      if (pool.length > LARGE_POOL_THRESHOLD) {
        o.logger?.("warn", "large_pool", {
          tier,
          size: pool.length,
          threshold: LARGE_POOL_THRESHOLD,
        })
      }
    }
    return { tiers: merged, order: p.failed ? [] : [...new Set([...p.order, ...g.order])] }
  } catch (e) {
    o.logger?.("error", "tier_load_failed", { message: (e as Error).message })
    return { tiers: Object.create(null), order: [] }
  }
}

export async function loadTiers(o: {
  globalDir: string
  projectDir: string
  logger: Logger
}): Promise<TierMap> {
  return (await loadTierConfig(o)).tiers
}
