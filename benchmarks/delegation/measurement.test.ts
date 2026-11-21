import { expect, test } from "bun:test"
import { compare, type Message, measureArm, type Session, type ToolPart } from "./measurement"

const tok = (n: number) => ({ input: n, output: 1, reasoning: 0, cache: { read: 0, write: 0 } })
const model = { id: "m", providerID: "p" }
const tool = (id: string, status: string, child?: string, agent = "worker", executed = false) => ({
  type: "tool",
  id,
  name: "subagent",
  executed,
  state: { status, input: { agent }, metadata: child ? { sessionID: child } : {} },
  time: { ran: 1 },
})
const asst = (
  id: string,
  tokens: unknown,
  content: ToolPart[] = [],
  extra: Partial<Message> = {},
): Message => ({
  id,
  type: "assistant",
  agent: "build",
  model,
  content,
  tokens,
  time: { completed: 2 },
  ...extra,
})
const child = (id: string, parentID: string, n = 5): Session => ({
  id,
  parentID,
  agent: "worker",
  messages: [asst(`${id}-m`, tok(n), [], { agent: "worker" })],
})
const root = (messages: Message[]): Session => ({ id: "r", agent: "build", messages })
const ok = { pass: true }

test("counts native success with executed:false and attributes child usage", () => {
  const m = measureArm("r", [
    root([asst("a", tok(10), [tool("t1", "completed", "c1")])]),
    child("c1", "r"),
    child("u", "unrelated"),
  ])
  expect(m.problems).toEqual([])
  expect(m.calls).toMatchObject({ executed: 1, failed: 0, resumes: 0, byTarget: { worker: 1 } })
  expect(m.root.totals.total).toBe(11)
  expect(m.descendants.map((d) => d.sessionID)).toEqual(["c1"])
  expect(m.combined.total).toBe(17)
})

test("denied call (time.ran set) does not count", () => {
  const m = measureArm("r", [root([asst("a", tok(10), [tool("t1", "error")])])])
  expect(m.calls.executed).toBe(0)
  expect(m.calls.denied).toBe(1)
})

test("resume counts a call but not a second child; failed call with child counts", () => {
  const m = measureArm("r", [
    root([asst("a", tok(1), [tool("t1", "completed", "c1"), tool("t2", "error", "c1")])]),
    child("c1", "r"),
  ])
  expect(m.calls).toMatchObject({ executed: 2, failed: 1, resumes: 1, childSessions: ["c1"] })
})

test("duplicate message/tool ids are counted once", () => {
  const msg = asst("a", tok(10), [tool("t1", "completed", "c1")])
  const m = measureArm("r", [root([msg, msg]), child("c1", "r")])
  expect(m.calls.executed).toBe(1)
  expect(m.root.totals.total).toBe(11)
})

test("nested descendants add usage; unattributed child and unresolved calls are problems", () => {
  const nested = measureArm("r", [
    root([asst("a", tok(1), [tool("t1", "completed", "c1")])]),
    child("c1", "r"),
    child("c2", "c1", 7),
  ])
  expect(nested.problems).toEqual([])
  expect(nested.combined.total).toBe(2 + 6 + 8)
  const stray = measureArm("r", [root([asst("a", tok(1))]), child("c9", "r")])
  expect(stray.problems.join()).toContain("no matching subagent call")
  const pending = measureArm("r", [root([asst("a", tok(1), [tool("t1", "running")])])])
  expect(pending.problems.join()).toContain("unresolved")
})

test("missing, malformed and unsettled usage are problems, not zeros", () => {
  expect(measureArm("r", [root([asst("a", undefined)])]).problems.join()).toContain("invalid usage")
  expect(measureArm("r", [root([asst("a", { input: 1 })])]).problems.join()).toContain(
    "invalid usage",
  )
  expect(measureArm("r", [root([asst("a", tok(1), [], { time: {} })])]).problems.join()).toContain(
    "unsettled",
  )
  expect(measureArm("nope", []).problems.join()).toContain("not found")
})

test("auxiliary title usage is excluded", () => {
  const m = measureArm("r", [
    root([asst("a", tok(10)), asst("t", tok(500), [], { agent: "title" })]),
  ])
  expect(m.root.totals.total).toBe(11)
})

const treat = () => ({
  measurement: measureArm("r", [
    root([asst("a", tok(10), [tool("t1", "completed", "c1")])]),
    child("c1", "r", 20),
  ]),
  grade: ok,
})
const solo = (n = 100) => ({ measurement: measureArm("r", [root([asst("a", tok(n))])]), grade: ok })

test("comparable pair yields treatment minus solo", () => {
  const c = compare(treat(), solo(100))
  expect(c.comparable).toBe(true)
  expect(c.delta?.tokens).toBe(32 - 101)
  expect(c.delta?.percentOfSolo).toBeCloseTo(((32 - 101) / 101) * 100)
})

test("deltas are suppressed with a named reason", () => {
  expect(compare({ ...treat(), grade: { pass: false } }, solo()).reasons).toContain(
    "treatment failed grading",
  )
  expect(compare(treat(), { ...solo(), grade: { pass: false } }).reasons).toContain(
    "solo failed grading",
  )
  expect(compare(solo(), solo()).reasons).toContain("treatment did not delegate")
  expect(compare(treat(), treat()).reasons).toContain("solo arm leaked delegation")
  const other = solo()
  other.measurement.primary.models = ["p/other"]
  expect(compare(treat(), other).reasons).toContain(
    "observed primary agent/model differs between arms",
  )
  const bad = solo()
  bad.measurement.problems.push("missing or invalid usage in r")
  const c = compare(treat(), bad)
  expect(c.comparable).toBe(false)
  expect(c.delta).toBeUndefined()
})
