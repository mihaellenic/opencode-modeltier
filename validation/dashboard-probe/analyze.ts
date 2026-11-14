// Applies the CANDIDATE counter mapping to the redacted evidence and compares with expectations.
//   bun validation/dashboard-probe/analyze.ts
// Mapping under test (per session, events deduped by event id across plugin instances):
//   selected  = plugin-side `selection` + `fallback` log lines (NOT host session.model.selected)
//   completed = session.step.ended (finish != "error")
//   failed    = session.retry.scheduled + session.step.failed(error.type != "aborted")
//               + plugin-side `exhausted` lines (the exhausted attempt emits no step event)
//   cancelled = session.step.failed(error.type == "aborted")  (reported, counts toward nothing)
// title/compaction requests emit no step.* and no retry.scheduled, so they fall out naturally.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

type C = { selected: number; completed: number; failed: number; cancelled: number }
const zero = (): C => ({ selected: 0, completed: 0, failed: 0, cancelled: 0 })
const jl = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])

const EXPECT: Record<string, { total: C; note?: string; knownGap?: C }> = {
  normal: { total: { selected: 1, completed: 1, failed: 0, cancelled: 0 } },
  retry_default: { total: { selected: 0, completed: 1, failed: 1, cancelled: 0 } },
  retry_forced: { total: { selected: 0, completed: 1, failed: 2, cancelled: 0 } },
  fallback: { total: { selected: 2, completed: 1, failed: 1, cancelled: 0 } },
  terminal400: { total: { selected: 1, completed: 0, failed: 2, cancelled: 0 } },
  cancel: { total: { selected: 1, completed: 0, failed: 0, cancelled: 1 } },
  toolcall: { total: { selected: 1, completed: 3, failed: 0, cancelled: 0 } },
  compaction: { total: { selected: 1, completed: 2, failed: 0, cancelled: 0 } },
  exhaust: { total: { selected: 3, completed: 0, failed: 3, cancelled: 0 } },
  aux_fail: {
    total: { selected: 1, completed: 2, failed: 0, cancelled: 0 },
    knownGap: { selected: 2, completed: 2, failed: 0, cancelled: 0 },
    note: "compaction failure triggers a tier fallback pick in the plugin (no step event follows)",
  },
  two_serves: { total: { selected: 2, completed: 2, failed: 0, cancelled: 0 } },
}

let bad = 0
for (const [name, exp] of Object.entries(EXPECT)) {
  const dir = join(import.meta.dir, "evidence", name)
  if (!existsSync(join(dir, "journal.jsonl"))) {
    console.log(`${name.padEnd(14)} MISSING EVIDENCE`)
    bad++
    continue
  }
  const seen = new Set<string>()
  const per = new Map<string, C>()
  const get = (s: string) => per.get(s) ?? (per.set(s, zero()), per.get(s) as C)
  let dupes = 0
  for (const j of jl(join(dir, "journal.jsonl"))) {
    if (j.src !== "event" || !j.event) continue
    const e = j.event
    if (seen.has(e.id)) {
      dupes++
      continue
    }
    seen.add(e.id)
    const sid = e.data?.sessionID
    if (e.type === "session.step.ended" && e.data.finish !== "error") get(sid).completed++
    else if (e.type === "session.retry.scheduled") get(sid).failed++
    else if (e.type === "session.step.failed") get(sid)[e.data.error?.type === "aborted" ? "cancelled" : "failed"]++
  }
  const dedupLog = new Set<string>()
  for (const l of jl(join(dir, "modeltier.log.jsonl"))) {
    if (!["selection", "fallback", "exhausted"].includes(l.event)) continue
    const key = `${l.instance}|${l.event}|${l.sessionID}|${l.model ?? l.to ?? l.at}`
    if (dedupLog.has(key)) continue
    dedupLog.add(key)
    get(l.sessionID)[l.event === "exhausted" ? "failed" : "selected"]++
  }
  const total = zero()
  for (const c of per.values()) for (const k of Object.keys(total) as (keyof C)[]) total[k] += c[k]
  const same = (a: C, b: C) => (Object.keys(a) as (keyof C)[]).every((k) => a[k] === b[k])
  const status = same(total, exp.total) ? "OK" : exp.knownGap && same(total, exp.knownGap) ? "KNOWN-GAP" : "MISMATCH"
  if (status === "MISMATCH") bad++
  console.log(`${name.padEnd(14)} ${status.padEnd(9)} got=${JSON.stringify(total)} want=${JSON.stringify(exp.total)} sessions=${per.size} dupEventsDropped=${dupes}${exp.note ? " note: " + exp.note : ""}`)
}
process.exit(bad ? 1 : 0)
