// THROWAWAY probe plugin. Records every event and session-hook input it sees into a local JSONL
// journal (PROBE_JOURNAL). Loaded under a directory name that becomes its label (probe-a, probe-b).
import { appendFileSync } from "node:fs"
import { basename, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const label = basename(dirname(fileURLToPath(import.meta.url)))
const REDACT = /^(authorization|x-api-key|api-key|cookie|set-cookie|proxy-authorization)$/i

const headersOf = (h) => {
  const out = {}
  try {
    for (const [k, v] of h.entries()) out[k] = REDACT.test(k) ? "[redacted]" : v
  } catch {}
  return out
}

async function reqSummary(req) {
  const s = { method: req.method, url: req.url, headers: headersOf(req.headers) }
  try {
    const body = JSON.parse(await req.clone().text())
    s.body = {
      model: body.model,
      stream: body.stream,
      messageCount: Array.isArray(body.messages) ? body.messages.length : undefined,
      lastRole: body.messages?.at(-1)?.role,
      hasTools: Array.isArray(body.tools) ? body.tools.length : 0,
    }
  } catch {}
  return s
}

const HOOKS = ["prompt", "context", "compaction", "generate", "title", "model.request", "http.request", "http.response", "retry"]

async function summarize(name, e) {
  const s = { sessionID: e.sessionID, agent: e.agent, model: e.model, kind: e.kind }
  if (name === "retry") Object.assign(s, { error: e.error, attempt: e.attempt, decision: e.decision })
  if (name === "http.request") s.request = await reqSummary(e.request)
  if (name === "http.response")
    s.request = await reqSummary(e.request), (s.response = { status: e.response.status, statusText: e.response.statusText, headers: headersOf(e.response.headers) })
  if (name === "model.request") s.headers = e.headers && headersOf(new Headers(e.headers))
  if (name === "prompt") s.messageID = e.messageID, (s.delivery = e.delivery)
  if (name === "context" || name === "compaction" || name === "generate" || name === "title")
    s.messageCount = Array.isArray(e.messages) ? e.messages.length : undefined
  return s
}

export default {
  id: `probe-${label}`,
  async setup(ctx) {
    const instance = crypto.randomUUID()
    const file = process.env.PROBE_JOURNAL
    let n = 0
    let h = 0
    const w = (src, data) => {
      if (!file) return
      appendFileSync(file, `${JSON.stringify({ n: ++n, t: Date.now(), label, instance, pid: process.pid, src, ...data })}\n`)
    }
    w("lifecycle", {
      phase: "setup",
      ctxKeys: Object.keys(ctx),
      location: ctx.location,
      app: JSON.parse(JSON.stringify(ctx.app ?? null, (k, v) => (typeof v === "function" ? "[fn]" : v))),
      options: JSON.parse(JSON.stringify(ctx.options ?? null, (k, v) => (typeof v === "function" ? "[fn]" : v))),
      cwd: process.cwd(),
      forceRetry: process.env.PROBE_RETRY_FORCE === "1",
    })
    const ctl = new AbortController()
    const listener = (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ signal: ctl.signal })) {
          const type = ev?.type ?? "?"
          // Deltas/progress are noise: keep identity only.
          const slim = /\.(delta|progress)$/.test(type)
          w("event", slim ? { type, id: ev.id, seq: ev.durable?.seq, sessionID: ev.data?.sessionID } : { event: ev })
        }
      } catch (e) {
        if (!ctl.signal.aborted) w("lifecycle", { phase: "event_error", message: String(e?.message ?? e) })
      }
    })()
    const regs = []
    for (const name of HOOKS) {
      regs.push(
        await ctx.session.hook(name, async (e) => {
          // Only the first copy acts on the request, so duplicate copies observe the same traffic.
          if (name === "model.request" && label === "probe-a") {
            e.headers["x-probe-kind"] = String(e.kind)
            e.headers["x-probe-session"] = String(e.sessionID)
          }
          if (name === "http.request" && label === "probe-a") {
            try {
              e.request.headers.set("x-probe-http", `${instance.slice(0, 8)}:${++h}`)
            } catch (err) {
              w("lifecycle", { phase: "http_header_failed", message: String(err) })
            }
          }
          const before = await summarize(name, e)
          if (name === "retry" && process.env.PROBE_RETRY_FORCE === "1" && label === "probe-a" && e.decision?.retry === false && e.attempt < 3) {
            e.decision = { retry: true, delay: 0 }
          }
          w(`hook:${name}`, { input: before, decisionAfter: name === "retry" ? e.decision : undefined })
        }),
      )
    }
    w("lifecycle", { phase: "ready" })
    return async () => {
      ctl.abort()
      await Promise.race([listener, new Promise((r) => setTimeout(r, 1000))])
      for (const r of regs) await r.dispose?.()
      w("lifecycle", { phase: "disposed" })
    }
  },
}
