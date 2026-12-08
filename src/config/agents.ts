import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { type ParseError, parse as parseJsonc, printParseErrorCode } from "jsonc-parser"
import { parse as parseYaml } from "yaml"
import type { Logger } from "../log"
import { MARKER_PROVIDER, parseModelString } from "../marker"

export type AgentDecl = { tier?: string; model?: string }

type Layer = { disabled: boolean; decl: AgentDecl } | undefined

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8")
  } catch (e) {
    if (
      (e as NodeJS.ErrnoException).code === "ENOENT" ||
      (e as NodeJS.ErrnoException).code === "ENOTDIR"
    )
      return undefined
    throw e
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

// modelTier and model must be strings when present; blank values are treated as absent.
function extract(raw: Record<string, unknown>): { disabled: boolean; decl: AgentDecl } {
  const decl: AgentDecl = {}
  for (const [field, key] of [
    ["modelTier", "tier"],
    ["model", "model"],
  ] as const) {
    if (!Object.hasOwn(raw, field)) continue
    const v = raw[field]
    if (v === undefined || v === null) continue
    if (typeof v !== "string") throw new Error(`"${field}" must be a string`)
    const t = v.trim()
    if (t) decl[key] = t
  }
  return { disabled: raw.disabled === true, decl }
}

function frontmatter(text: string): unknown {
  const m = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return undefined
  return parseYaml(m[1] ?? "", { prettyErrors: false })
}

// Each reader returns undefined when the file or entry is absent and throws when invalid.
function fromMarkdown(text: string): Layer {
  const fm = frontmatter(text)
  if (fm === undefined || fm === null) return { disabled: false, decl: {} }
  if (!isPlainObject(fm)) throw new Error("frontmatter must be a mapping")
  return extract(fm)
}

function fromJson(text: string, agentID: string): Layer {
  const errors: ParseError[] = []
  const root: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  if (errors.length > 0) {
    throw new Error(`invalid JSONC (${printParseErrorCode(errors[0]?.error ?? 1)})`)
  }
  if (!isPlainObject(root) || !Object.hasOwn(root, "agents")) return undefined
  const agents = root.agents
  if (!isPlainObject(agents)) throw new Error(`"agents" must be an object`)
  if (!Object.hasOwn(agents, agentID)) return undefined
  const entry = agents[agentID]
  if (!isPlainObject(entry)) throw new Error(`agents."${agentID}" must be an object`)
  return extract(entry)
}

function safeSegments(agentID: string): string[] | undefined {
  if (!agentID || agentID.includes("\\") || agentID.includes("\0")) return undefined
  const parts = agentID.split("/")
  if (parts.some((p) => p === "" || p === "." || p === "..")) return undefined
  return parts
}

// Mirrors OpenCode 2.1.4 native agent configuration (packages/core/src/config.ts load order,
// config/discovery.ts, config/plugin/agent.ts). Sources are applied lowest to highest priority and
// merged per field, like the native agent transform: a later definition overrides only the fields
// it sets, and `disabled: true` discards everything accumulated before it.
//   1. <globalDir>/opencode.json, opencode.jsonc
//   2. <globalDir>/{agent,agents}/**/<id>.md, then {mode,modes}/<id>.md (top level only)
//   3. <projectDir>/../opencode.json, opencode.jsonc (direct project file, below .opencode)
//   4. <projectDir>/opencode.json, opencode.jsonc
//   5. <projectDir>/{agent,agents}/**/<id>.md, then {mode,modes}/<id>.md
// Not covered: ancestor-directory layering, OPENCODE_CONFIG file, inline content, managed
// system config, and the legacy `agent`/`mode` JSON keys. An invalid source fails closed:
// the result is undefined (with a warning) rather than silently using the other layers.
type AgentLookup = {
  agentID: string
  projectDir: string
  globalDir: string
  logger: Logger
}

type AgentSource = { file: string; scope: "global" | "project"; kind: "json" | "markdown" }

export async function inspectAgentDecl(o: AgentLookup & { read?: typeof readIfExists }) {
  const parts = safeSegments(o.agentID)
  const result: {
    decl?: AgentDecl
    layers: (AgentSource & NonNullable<Layer>)[]
    files: AgentSource[]
    invalid?: string
  } = { layers: [], files: [] }
  if (!parts) {
    o.logger("warn", "agent_decl_invalid", { agentID: o.agentID, message: "unsafe agent id" })
    return { ...result, invalid: "unsafe agent id" }
  }
  const read = o.read ?? readIfExists
  const sources: AgentSource[] = []
  const json = (dir: string, scope: AgentSource["scope"]) => {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const file = join(dir, name)
      sources.push({ file, scope, kind: "json" })
    }
  }
  const markdown = (dir: string, scope: AgentSource["scope"]) => {
    const subs = ["agent", "agents", ...(parts.length === 1 ? ["mode", "modes"] : [])]
    for (const sub of subs) {
      const file = `${join(dir, sub, ...parts)}.md`
      sources.push({ file, scope, kind: "markdown" })
    }
  }
  json(o.globalDir, "global")
  markdown(o.globalDir, "global")
  json(dirname(o.projectDir), "project")
  json(o.projectDir, "project")
  markdown(o.projectDir, "project")

  result.files = sources
  for (const source of sources) {
    const { file, kind } = source
    try {
      const text = await read(file)
      if (text === undefined) continue
      const layer = kind === "markdown" ? fromMarkdown(text) : fromJson(text, o.agentID)
      if (!layer) continue
      result.layers.push({ ...source, ...layer })
      result.decl = { ...(layer.disabled ? undefined : result.decl), ...layer.decl }
    } catch (e) {
      o.logger("warn", "agent_decl_invalid", {
        file,
        agentID: o.agentID,
        message: (e as Error).message,
      })
      return { ...result, decl: undefined, invalid: file }
    }
  }
  return result
}

export async function readAgentDecl(o: AgentLookup): Promise<AgentDecl | undefined> {
  const { decl } = await inspectAgentDecl(o)
  // `model: modeltier/<tier>` declares the tier, same as `modelTier`, which wins if both are set.
  const ref = decl?.model ? parseModelString(decl.model) : undefined
  if (decl?.tier || ref?.providerID !== MARKER_PROVIDER) return decl
  return { ...decl, tier: ref.id }
}
