// Pure parsing and comparison of persisted OpenCode V2 sessions. No I/O.

export type Tokens = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}
export type Totals = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}

export type ToolPart = {
  type: string
  id: string
  name: string
  executed?: boolean
  state?: { status?: string; input?: { agent?: string }; metadata?: { sessionID?: string } }
}
export type Message = {
  id: string
  type: string
  agent?: string
  model?: { id?: string; providerID?: string; variant?: string }
  content?: ToolPart[]
  tokens?: unknown
  time?: { completed?: number }
}
export type Session = { id: string; parentID?: string; agent?: string; messages: Message[] }

export type Calls = {
  executed: number
  failed: number
  resumes: number
  denied: number
  byTarget: Record<string, number>
  childSessions: string[]
}
export type Usage = {
  sessionID: string
  agent: string
  totals: Totals
  /** Totals split by the `provider/model` that produced them, for pricing. */
  byModel: Record<string, Totals>
}
export type ArmMeasurement = {
  calls: Calls
  root: Usage
  descendants: Usage[]
  combined: Totals
  primary: { agent?: string; models: string[] }
  problems: string[]
}

const CATEGORIES = ["input", "output", "reasoning"] as const
const AUXILIARY = new Set(["title", "compaction", "summary"])
const zero = (): Totals => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
})
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0

function add(a: Totals, t: Tokens): void {
  a.input += t.input
  a.output += t.output
  a.reasoning += t.reasoning
  a.cacheRead += t.cache.read
  a.cacheWrite += t.cache.write
  a.total += t.input + t.output + t.reasoning + t.cache.read + t.cache.write
}

function validTokens(t: unknown): t is Tokens {
  if (!t || typeof t !== "object") return false
  const r = t as Tokens
  return (
    CATEGORIES.every((k) => finite(r[k])) &&
    !!r.cache &&
    finite(r.cache.read) &&
    finite(r.cache.write)
  )
}

function descendantsOf(rootID: string, sessions: Session[]): Session[] {
  const out: Session[] = []
  const seen = new Set([rootID])
  let grew = true
  while (grew) {
    grew = false
    for (const s of sessions) {
      if (!seen.has(s.id) && s.parentID && seen.has(s.parentID)) {
        seen.add(s.id)
        out.push(s)
        grew = true
      }
    }
  }
  return out
}

const modelKey = (m: Message): string =>
  m.model?.providerID && m.model.id ? `${m.model.providerID}/${m.model.id}` : "unknown"

function usageOf(s: Session, problems: string[]): Usage {
  const totals = zero()
  const byModel: Record<string, Totals> = {}
  const counted = new Set<string>()
  for (const m of s.messages) {
    if (m.type !== "assistant" || counted.has(m.id)) continue
    if (m.agent && AUXILIARY.has(m.agent)) continue
    if (m.time?.completed === undefined) {
      problems.push(`unsettled assistant message in ${s.id}`)
      continue
    }
    if (!validTokens(m.tokens)) {
      problems.push(`missing or invalid usage in ${s.id}`)
      continue
    }
    counted.add(m.id)
    add(totals, m.tokens)
    const key = modelKey(m)
    byModel[key] ??= zero()
    add(byModel[key], m.tokens)
  }
  const agent = s.agent ?? s.messages.find((m) => m.type === "assistant")?.agent ?? "unknown"
  return { sessionID: s.id, agent, totals, byModel }
}

function callsOf(root: Session, known: Set<string>, problems: string[]): Calls {
  const calls: Calls = {
    executed: 0,
    failed: 0,
    resumes: 0,
    denied: 0,
    byTarget: {},
    childSessions: [],
  }
  const seenCalls = new Set<string>()
  for (const m of root.messages) {
    if (m.type !== "assistant") continue
    for (const part of m.content ?? []) {
      if (part?.type !== "tool" || part.name !== "subagent") continue
      const key = `${m.id}:${part.id}`
      if (seenCalls.has(key)) continue
      seenCalls.add(key)
      const state = part.state ?? {}
      const child = state.metadata?.sessionID
      if (state.status !== "completed" && state.status !== "error") {
        problems.push(`unresolved subagent call ${part.id}`)
        continue
      }
      // Terminal evidence only: `executed` and `time.ran` do not prove dispatch.
      if (typeof child !== "string") {
        if (state.status === "error") calls.denied++
        else problems.push(`subagent call ${part.id} completed without a child session`)
        continue
      }
      if (!known.has(child)) {
        problems.push(`child ${child} of call ${part.id} not found in session tree`)
        continue
      }
      calls.executed++
      if (state.status === "error") calls.failed++
      const target = String(state.input?.agent ?? "unknown")
      calls.byTarget[target] = (calls.byTarget[target] ?? 0) + 1
      if (calls.childSessions.includes(child)) calls.resumes++
      else calls.childSessions.push(child)
    }
  }
  return calls
}

/** Root-session `skill` tool invocations by the skill name in the tool input. */
export function skillLoads(root: Session): Record<string, number> {
  const out: Record<string, number> = {}
  for (const m of root.messages) {
    if (m.type !== "assistant") continue
    for (const part of m.content ?? []) {
      if (part?.type !== "tool" || part.name !== "skill") continue
      const input = part.state?.input as { id?: string; name?: string } | undefined
      const key = String(input?.id ?? input?.name ?? "unknown")
      out[key] = (out[key] ?? 0) + 1
    }
  }
  return out
}

export function measureArm(rootID: string, sessions: Session[]): ArmMeasurement {
  const problems: string[] = []
  const root = sessions.find((s) => s.id === rootID)
  if (!root) {
    return {
      calls: { executed: 0, failed: 0, resumes: 0, denied: 0, byTarget: {}, childSessions: [] },
      root: { sessionID: rootID, agent: "unknown", totals: zero(), byModel: {} },
      descendants: [],
      combined: zero(),
      primary: { models: [] },
      problems: [`root session ${rootID} not found`],
    }
  }
  const kids = descendantsOf(rootID, sessions)
  const calls = callsOf(root, new Set(kids.map((k) => k.id)), problems)
  for (const k of kids) {
    if (k.parentID === rootID && !calls.childSessions.includes(k.id)) {
      problems.push(`child ${k.id} has no matching subagent call`)
    }
  }
  const rootUsage = usageOf(root, problems)
  const descendants = kids.map((k) => usageOf(k, problems))
  const combined = zero()
  for (const u of [rootUsage, ...descendants]) {
    combined.input += u.totals.input
    combined.output += u.totals.output
    combined.reasoning += u.totals.reasoning
    combined.cacheRead += u.totals.cacheRead
    combined.cacheWrite += u.totals.cacheWrite
    combined.total += u.totals.total
  }
  if (rootUsage.totals.total === 0) problems.push("root usage is zero")
  const models = new Set<string>()
  for (const m of root.messages) {
    if (m.type === "assistant" && m.model && !(m.agent && AUXILIARY.has(m.agent))) {
      models.add(
        `${m.model.providerID}/${m.model.id}${m.model.variant ? `#${m.model.variant}` : ""}`,
      )
    }
  }
  const agent = root.messages.find(
    (m) => m.type === "assistant" && !AUXILIARY.has(m.agent ?? ""),
  )?.agent
  return {
    calls,
    root: rootUsage,
    descendants,
    combined,
    primary: { agent, models: [...models].sort() },
    problems,
  }
}

export type Grade = { pass: boolean; detail?: string }
export type Comparison = {
  comparable: boolean
  reasons: string[]
  delta?: { tokens: number; percentOfSolo?: number }
}

export function compare(
  treatment: { measurement: ArmMeasurement; grade: Grade },
  solo: { measurement: ArmMeasurement; grade: Grade },
  /** "skill": both arms may delegate; neither delegating is a valid outcome, so only quality and telemetry gate the delta. */
  mode: "delegation" | "skill" = "delegation",
): Comparison {
  const reasons: string[] = []
  if (!treatment.grade.pass) reasons.push("treatment failed grading")
  if (!solo.grade.pass) reasons.push("solo failed grading")
  if (mode === "delegation") {
    if (treatment.measurement.calls.executed === 0) reasons.push("treatment did not delegate")
    if (
      solo.measurement.calls.executed > 0 ||
      solo.measurement.calls.childSessions.length > 0 ||
      solo.measurement.descendants.length > 0
    ) {
      reasons.push("solo arm leaked delegation")
    }
  }
  const a = treatment.measurement.primary
  const b = solo.measurement.primary
  if (a.agent !== b.agent || a.models.join() !== b.models.join() || a.models.length === 0) {
    reasons.push("observed primary agent/model differs between arms")
  }
  for (const p of treatment.measurement.problems) reasons.push(`treatment telemetry: ${p}`)
  for (const p of solo.measurement.problems) reasons.push(`solo telemetry: ${p}`)
  if (reasons.length) return { comparable: false, reasons }
  const tokens = treatment.measurement.combined.total - solo.measurement.combined.total
  const soloTotal = solo.measurement.combined.total
  return {
    comparable: true,
    reasons,
    delta: { tokens, percentOfSolo: soloTotal > 0 ? (tokens / soloTotal) * 100 : undefined },
  }
}
