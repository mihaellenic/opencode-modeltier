// Prints a compact per-case timeline from the redacted evidence (probe-a copy, or all with ALL=1).
// Usage: bun validation/dashboard-probe/timeline.ts <case> [label|all]
import { readFileSync } from "node:fs"
import { join } from "node:path"

const name = process.argv[2]
const only = process.argv[3] ?? "probe-a"
const dir = join(import.meta.dir, "evidence", name)
const short = (s?: string) => (s ? s.slice(-6) : "")
const m = (x: any) => (x ? `${x.providerID}/${x.id}` : "")
const lines = readFileSync(join(dir, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
const t0 = lines[0].t
for (const j of lines) {
  if (only !== "all" && j.label !== only) continue
  let d = ""
  if (j.src === "event") {
    const e = j.event ?? j
    const type = e.type
    if (!/^session\./.test(type) || /usage|inbox|instructions|text|reasoning|tool\.input/.test(type) === true && !/tool\.(called|success|failed)/.test(type)) {
      if (!/^session\.(step|retry|execution|model|agent|compaction|created|renamed|tool)/.test(type)) continue
    }
    const x = e.data ?? {}
    d = `${type} sess=${short(x.sessionID ?? j.sessionID)} msg=${short(x.assistantMessageID)} seq=${e.durable?.seq ?? j.seq ?? ""} ${x.model ? m(x.model) : ""} ${x.finish ?? ""} ${x.attempt !== undefined ? "attempt=" + x.attempt : ""} ${x.error ? JSON.stringify(x.error).slice(0, 110) : ""} ${x.outcome ?? ""} ${x.parentID ?? ""}`
  } else if (j.src.startsWith("hook:")) {
    const i = j.input
    if (!["model.request", "http.request", "http.response", "retry", "title", "compaction", "generate"].includes(j.src.slice(5))) continue
    d = `${j.src} sess=${short(i.sessionID)} kind=${i.kind ?? ""} ${m(i.model)} ${i.attempt !== undefined ? "attempt=" + i.attempt : ""} ${i.error ? JSON.stringify(i.error).slice(0, 90) : ""} ${i.response ? "status=" + i.response.status : ""} ${i.request?.headers?.["x-probe-http"] ?? ""} dec=${j.decisionAfter ? JSON.stringify(j.decisionAfter) : ""}`
  } else d = `${j.src} ${j.phase ?? ""}`
  console.log(`${String(j.t - t0).padStart(5)} ${j.label}/${j.pid} ${d}`)
}
console.log("--- provider requests")
for (const r of JSON.parse(readFileSync(join(dir, "provider-requests.json"), "utf8")))
  console.log(r.n, r.model, JSON.stringify(r.lastUser.slice(0, 20)), r.plan, "kind=" + r.headers["x-probe-kind"], "sess=" + short(r.headers["x-probe-session"]), "http=" + r.headers["x-probe-http"], r.aborted ? "ABORTED" : "")
console.log("--- modeltier log")
for (const l of readFileSync(join(dir, "modeltier.log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((x) => JSON.parse(x)))
  if (/selection|fallback|exhausted|switch/.test(l.event)) console.log(JSON.stringify(l).slice(0, 220))
