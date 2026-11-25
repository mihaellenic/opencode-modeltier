import { createHash } from "node:crypto"
import { basename, join } from "node:path"
import { applyEdits, findNodeAtLocation, modify, type Node, parseTree } from "jsonc-parser"
import { isMap, isScalar, parseDocument } from "yaml"
import { inspectAgentDecl } from "../config/agents"
import { mergeTiers, parseTierFile, type TierMap } from "../config/tiers"
import { type Locations, realModel, type Scope, safeId, safeRef } from "./context"
import { type FileChange, MAX_CONFIG_BYTES, readConfig } from "./files"

type Edit =
  | { type: "set-pool"; tier: string; models: string[] }
  | { type: "remove-pool"; tier: string }
  | { type: "assign-agent"; agent: string; tier: string }
  | { type: "clear-agent"; agent: string }
  | { type: "repair-tiers" }
export type Proposal = { scope: Scope; edits: Edit[] }

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function keys(value: Record<string, unknown>, ...expected: string[]) {
  return (
    Object.keys(value).length === expected.length && expected.every((k) => Object.hasOwn(value, k))
  )
}

function parseEdit(raw: unknown): Edit {
  if (!object(raw)) throw new Error("Invalid proposed edit.")
  switch (raw.type) {
    case "set-pool":
      if (
        keys(raw, "type", "tier", "models") &&
        safeId(raw.tier) &&
        Array.isArray(raw.models) &&
        raw.models.length <= 50 &&
        raw.models.every(realModel) &&
        new Set(raw.models).size === raw.models.length
      )
        return { type: raw.type, tier: raw.tier, models: raw.models }
      break
    case "remove-pool":
      if (keys(raw, "type", "tier") && safeId(raw.tier)) return { type: raw.type, tier: raw.tier }
      break
    case "assign-agent":
      if (keys(raw, "type", "agent", "tier") && safeRef(raw.agent) && safeId(raw.tier))
        return { type: raw.type, agent: raw.agent, tier: raw.tier }
      break
    case "clear-agent":
      if (keys(raw, "type", "agent") && safeRef(raw.agent))
        return { type: raw.type, agent: raw.agent }
      break
    case "repair-tiers":
      if (keys(raw, "type")) return { type: raw.type }
      break
  }
  throw new Error("Invalid proposed edit.")
}

export function parseProposal(text: string): Proposal | { message: string } {
  if (text.length > 16_384) throw new Error("Model response exceeded the size limit.")
  const trimmed = text.trim()
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed)
  let raw: unknown
  try {
    raw = JSON.parse(fence?.[1] ?? trimmed)
  } catch {
    throw new Error("The model did not return a valid proposal. Rephrase and try again.")
  }
  if (
    object(raw) &&
    keys(raw, "message") &&
    typeof raw.message === "string" &&
    raw.message.length <= 4000
  )
    return { message: raw.message }
  if (
    !object(raw) ||
    !keys(raw, "scope", "edits") ||
    (raw.scope !== "project" && raw.scope !== "global") ||
    !Array.isArray(raw.edits) ||
    raw.edits.length === 0 ||
    raw.edits.length > 16
  )
    throw new Error("Invalid proposal. Choose one scope and describe the desired config changes.")
  const edits = raw.edits.map(parseEdit)
  const targets = edits.map((edit) =>
    "agent" in edit ? `agent:${edit.agent}` : "tier" in edit ? `tier:${edit.tier}` : "repair",
  )
  if (new Set(targets).size !== targets.length) throw new Error("Conflicting edits in proposal.")
  return { scope: raw.scope, edits }
}

function tree(text: string) {
  const errors: Parameters<typeof parseTree>[1] = []
  const root = parseTree(text.replace(/^\uFEFF/, " "), errors, { allowTrailingComma: true })
  if (errors.length || root?.type !== "object")
    throw new Error("Invalid JSON/JSONC syntax or root. Repair the file manually first.")
  return root
}

function assertUniquePath(root: Node, path: string[]) {
  let node: Node | undefined = root
  for (const key of path) {
    if (!node) return
    if (node.type !== "object") throw new Error("Expected a configuration mapping.")
    const matches: Node[] = (node.children ?? []).filter((p) => p.children?.[0]?.value === key)
    if (matches.length > 1)
      throw new Error("Duplicate configuration key. Resolve it manually first.")
    node = matches[0]?.children?.[1]
  }
}

function jsonEdit(text: string, path: string[], value: string | string[] | object | undefined) {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : ""
  const content = bom ? text.slice(1) : text
  assertUniquePath(tree(content), path)
  const indent = /^[ \t]+(?=")/m.exec(content)?.[0] ?? "  "
  return (
    bom +
    applyEdits(
      content,
      modify(content, path, value, {
        formattingOptions: {
          insertSpaces: !indent.includes("\t"),
          tabSize: indent.length,
          eol: content.includes("\r\n") ? "\r\n" : "\n",
        },
      }),
    )
  )
}

function markdownEdit(text: string, tier?: string) {
  const nl = text.includes("\r\n") ? "\r\n" : "\n"
  const match = /^(﻿?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text)
  if (!match) {
    if (text.replace(/^\uFEFF/, "").startsWith("---"))
      throw new Error("Invalid agent frontmatter. Repair it manually first.")
    const bom = text.startsWith("\uFEFF") ? "\uFEFF" : ""
    return `${bom}---${nl}modelTier: ${JSON.stringify(tier)}${nl}---${nl}${text.slice(bom.length)}`
  }
  const [, open, front = "", close] = match
  const doc = parseDocument(front)
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents)))
    throw new Error("Invalid agent frontmatter.")
  const value = doc.get("modelTier", true)
  let updated: string
  if (value === undefined) {
    updated = `${front}${front ? nl : ""}modelTier: ${JSON.stringify(tier)}`
  } else {
    if (!isScalar(value) || !value.range)
      throw new Error("Cannot safely edit this agent's modelTier field.")
    const [start, end] = value.range
    const lineStart = front.lastIndexOf("\n", start - 1) + 1
    if (
      !/^modelTier[ \t]*:[ \t]*$/.test(front.slice(lineStart, start)) ||
      /[\r\n]/.test(front.slice(start, end))
    )
      throw new Error("Use a plain single-line modelTier field to edit this agent.")
    const lineEnd = front.indexOf("\n", end)
    updated =
      tier === undefined
        ? front.slice(0, lineStart) + (lineEnd < 0 ? "" : front.slice(lineEnd + 1))
        : front.slice(0, start) + JSON.stringify(tier) + front.slice(end)
  }
  return open + updated + close + text.slice(match[0].length)
}

export function createPlanner(
  d: Locations & {
    listModels: () => Promise<string[]>
    listAgents: () => Promise<string[]>
  },
) {
  return async (proposal: Proposal) => {
    const inputs = new Map<string, string | undefined>()
    const pending = new Map<string, string>()
    const original = (path: string) => {
      if (!inputs.has(path)) inputs.set(path, readConfig(path))
      return inputs.get(path)
    }
    const read = (path: string) => pending.get(path) ?? original(path)
    const defaultFile = (dir: string, stem: string) => {
      const a = join(dir, `${stem}.jsonc`)
      const b = join(dir, `${stem}.json`)
      return [a, b, read(a), read(b)] as const
    }
    const readTiers = (dir: string) => {
      const [jsonc, json, a, b] = defaultFile(dir, "modeltier")
      if (a !== undefined && b !== undefined)
        throw new Error(
          "Both modeltier.json and modeltier.jsonc exist. Resolve the conflict manually first.",
        )
      return a !== undefined
        ? ([jsonc, a] as const)
        : b !== undefined
          ? ([json, b] as const)
          : ([jsonc, undefined] as const)
    }
    const [globalFile, globalText] = readTiers(d.globalDir)
    const [projectFile, projectText] = readTiers(d.projectDir)
    const file = proposal.scope === "project" ? projectFile : globalFile
    let text = proposal.scope === "project" ? projectText : globalText
    const poolEdits = proposal.edits.filter(
      (edit): edit is Extract<Edit, { type: "set-pool" | "remove-pool" | "repair-tiers" }> =>
        !("agent" in edit),
    )
    const [available, agents] = await Promise.all([d.listModels(), d.listAgents()])
    const modelIDs = new Set(available.filter(realModel))
    const agentIDs = new Set(agents)
    if (poolEdits.length) {
      text ??= '{\n  "tiers": {}\n}\n'
      if (poolEdits.some((edit) => edit.type === "repair-tiers")) {
        const node = findNodeAtLocation(tree(text), ["tiers"])
        if (node?.type !== "object") text = jsonEdit(text, ["tiers"], {})
      }
      for (const edit of poolEdits) {
        if (edit.type === "repair-tiers") continue
        if (findNodeAtLocation(tree(text), ["tiers"])?.type !== "object")
          throw new Error(
            "The tier file needs a tiers mapping. Request repair and the intended pool changes.",
          )
        if (edit.type === "set-pool" && edit.models.some((model) => !modelIDs.has(model)))
          throw new Error("A proposed model is not available in the current catalog.")
        text = jsonEdit(
          text,
          ["tiers", edit.tier],
          edit.type === "set-pool" ? edit.models : undefined,
        )
      }
      pending.set(file, text)
    }
    const pools = (path: string, content: string | undefined): TierMap => {
      if (content === undefined) return {}
      const parsed = parseTierFile(content, path)
      if (parsed.diagnostics.some((diagnostic) => diagnostic.level === "error"))
        throw new Error(
          "A tier file is invalid. Request repair or resolve invalid syntax manually.",
        )
      return parsed.tiers
    }
    const global = pools(globalFile, pending.get(globalFile) ?? globalText)
    const project = pools(projectFile, pending.get(projectFile) ?? projectText)
    const effective = mergeTiers(global, project)
    const notes: string[] = []
    if (proposal.scope === "global")
      for (const edit of poolEdits)
        if ("tier" in edit && Object.hasOwn(project, edit.tier))
          notes.push(
            `Project overrides global tier ${edit.tier}; the global edit does not change that pool here.`,
          )
    for (const edit of proposal.edits) {
      if (!("agent" in edit)) continue
      if (!agentIDs.has(edit.agent)) throw new Error(`Unknown agent: ${edit.agent}.`)
      const inspect = () =>
        inspectAgentDecl({
          ...d,
          agentID: edit.agent,
          logger: () => {},
          read: async (path) => read(path),
        })
      const agent = await inspect()
      if (agent.invalid) throw new Error(`Cannot safely read ${edit.agent}'s configuration.`)
      const layers = agent.layers.filter((layer) => layer.scope === proposal.scope)
      const prior = layers.findLast((layer) => layer.decl.tier !== undefined)
      if (edit.type === "clear-agent" && !prior)
        throw new Error(`No ${proposal.scope} modelTier assignment to remove for ${edit.agent}.`)
      const target = prior ?? layers.at(-1)
      const dir = proposal.scope === "project" ? d.projectDir : d.globalDir
      const [a, b, x, y] = defaultFile(dir, "opencode")
      const path = target?.file ?? (x !== undefined ? a : y !== undefined ? b : a)
      const content = read(path) ?? "{}\n"
      const tier = edit.type === "assign-agent" ? edit.tier : undefined
      if (tier !== undefined) {
        const tiers = proposal.scope === "global" ? global : effective
        const pool = Object.hasOwn(tiers, tier) ? tiers[tier] : undefined
        if (!pool?.some((model) => modelIDs.has(model)))
          throw new Error(`Tier ${tier} has no available models in ${proposal.scope} scope.`)
      }
      pending.set(
        path,
        target?.kind === "markdown"
          ? markdownEdit(content, tier)
          : jsonEdit(content, ["agents", edit.agent, "modelTier"], tier),
      )
      const updated = await inspect()
      if (updated.invalid) throw new Error(`The proposed declaration for ${edit.agent} is invalid.`)
      if (updated.decl?.tier !== tier) {
        if (edit.type === "assign-agent")
          throw new Error(
            `${edit.agent}'s ${proposal.scope} assignment is shadowed. Review the other declarations first.`,
          )
        const fallback = updated.decl?.tier
        notes.push(
          `${edit.agent} still resolves to inherited tier ${safeId(fallback) ? fallback : "(unsupported identifier)"}.`,
        )
      }
    }
    const changes: FileChange[] = []
    for (const [path, after] of pending) {
      if (Buffer.byteLength(after) > MAX_CONFIG_BYTES)
        throw new Error("Proposed configuration is too large.")
      const before = original(path)
      if (after !== before) changes.push({ path, before, after })
    }
    if (!changes.length) throw new Error("No config changes are needed.")
    const basis = createHash("sha256")
      .update(JSON.stringify([proposal, [...inputs].sort(), [...modelIDs].sort(), changes, notes]))
      .digest("hex")
    const providers = (pool: string[]) =>
      [...new Set(pool.filter(realModel).map((model) => model.split("/")[0]))].sort()
    const oldPools = (path: string, content: string | undefined) =>
      content === undefined ? {} : parseTierFile(content, path).tiers
    const oldGlobal = oldPools(globalFile, globalText)
    const oldEffective = mergeTiers(oldGlobal, oldPools(projectFile, projectText))
    const beforePools = proposal.scope === "global" ? oldGlobal : oldEffective
    const afterPools = proposal.scope === "global" ? global : effective
    const affected = poolEdits.flatMap((edit) => ("tier" in edit ? [edit.tier] : []))
    return {
      basis,
      changes,
      assertCurrent() {
        for (const [path, source] of inputs) {
          if (readConfig(path) !== source)
            throw new Error("Configuration changed. Generate a new preview.")
        }
      },
      notes: [
        ...notes,
        ...affected.map((name) => {
          const before = providers(
            Object.hasOwn(beforePools, name) ? (beforePools[name] ?? []) : [],
          )
          const after = providers(Object.hasOwn(afterPools, name) ? (afterPools[name] ?? []) : [])
          return `${name} providers: ${before.join(", ") || "none"} → ${after.join(", ") || "none"}.${after.length > 1 ? " Fallback can send session history across these providers." : ""}`
        }),
        `Targets: ${changes.map(({ path }) => basename(path)).join(", ")}.`,
      ],
    }
  }
}

export type Planner = ReturnType<typeof createPlanner>
