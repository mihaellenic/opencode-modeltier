import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { type ParseError, parse as parseJsonc, printParseErrorCode } from "jsonc-parser"
import { parse as parseYaml } from "yaml"
import type { Logger } from "../log"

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
async function fromMarkdown(file: string): Promise<Layer> {
  const text = await readIfExists(file)
  if (text === undefined) return undefined
  const fm = frontmatter(text)
  if (fm === undefined || fm === null) return { disabled: false, decl: {} }
  if (!isPlainObject(fm)) throw new Error("frontmatter must be a mapping")
  return extract(fm)
}

async function fromJson(file: string, agentID: string): Promise<Layer> {
  const text = await readIfExists(file)
  if (text === undefined) return undefined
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
export async function readAgentDecl(o: {
  agentID: string
  projectDir: string
  globalDir: string
  logger: Logger
}): Promise<AgentDecl | undefined> {
  const parts = safeSegments(o.agentID)
  if (!parts) {
    o.logger("warn", "agent_decl_invalid", { agentID: o.agentID, message: "unsafe agent id" })
    return undefined
  }
  const sources: { file: string; read: () => Promise<Layer> }[] = []
  const json = (dir: string) => {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const file = join(dir, name)
      sources.push({ file, read: () => fromJson(file, o.agentID) })
    }
  }
  const markdown = (dir: string) => {
    const subs = ["agent", "agents", ...(parts.length === 1 ? ["mode", "modes"] : [])]
    for (const sub of subs) {
      const file = `${join(dir, sub, ...parts)}.md`
      sources.push({ file, read: () => fromMarkdown(file) })
    }
  }
  json(o.globalDir)
  markdown(o.globalDir)
  json(dirname(o.projectDir))
  json(o.projectDir)
  markdown(o.projectDir)

  let result: AgentDecl | undefined
  for (const { file, read } of sources) {
    try {
      const layer = await read()
      if (!layer) continue
      if (layer.disabled) result = {}
      result = { ...result, ...layer.decl }
    } catch (e) {
      o.logger("warn", "agent_decl_invalid", {
        file,
        agentID: o.agentID,
        message: (e as Error).message,
      })
      return undefined
    }
  }
  return result
}
