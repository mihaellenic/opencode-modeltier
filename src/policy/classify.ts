const QUALIFYING_STATUSES = new Set([401, 403, 429])
const NETWORK = /econnrefused|econnreset|fetch failed/i
const CANCEL_IDENTITY = /^(AbortError|ABORT_ERR|ERR_CANCELED|ECANCELED|ERR_ABORTED)$/i
const CANCELLED = /\b(abort(ed)?|cancel(l?ed)?)\b/i
// Only unambiguous context-overflow phrases; bare "token limit" / "too many
// tokens" also appear in 429 throttle messages.
const CONTEXT_OVERFLOW =
  /context[_ ]length|context window|maximum context|prompt is too long|context token limit/i
// Ambiguous: also used by per-minute throttles, so only overflow when nothing
// indicates throttling.
const AMBIGUOUS_OVERFLOW =
  /(prompt|input) token limit|token limit[^.]{0,30}\b(context|prompt|input)\b/i
const THROTTLE_HINT =
  /per[ -]?(minute|second|hour|day)|\brpm\b|\btpm\b|rate[ _-]?limit|throttl|quota|retry/i
const TOOL_NAME = /^Tool(?:[A-Z]\w*)?Error$/
const TOOL_TYPE = /^tool[_-]\w[\w-]*$|^toolerror$/i
const MODEL_MISSING = /model_not_found|model\b[^.]*\bnot found|model\b[^.]*does not exist/i
const RATE_LIMIT = /rate[ _-]?limit|overloaded/i

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function statusOf(error: Record<string, unknown>): number | undefined {
  const response = error.response as Record<string, unknown> | undefined
  for (const candidate of [error.status, error.statusCode, response?.status])
    if (typeof candidate === "number" && Number.isInteger(candidate)) return candidate
  return undefined
}

export function isQualifyingFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const e = error as Record<string, unknown>
  const response = e.response as Record<string, unknown> | undefined
  const name = str(e.name)
  const type = str(e.type)
  const message = str(e.message)
  const code = str(e.code)
  const text = `${message} ${str(response?.body)} ${code}`

  const status = statusOf(e)

  // Definite cancellation by identity; a bare message is ambiguous (e.g. a
  // gateway 502 saying "upstream aborted") so it only counts without a status.
  if ([name, type, code].some((v) => CANCEL_IDENTITY.test(v))) return false
  // A network error code is definite and wins over a vague "aborted" message.
  if (status === undefined && !NETWORK.test(code) && CANCELLED.test(message)) return false
  if (CONTEXT_OVERFLOW.test(text)) return false
  if (AMBIGUOUS_OVERFLOW.test(text) && status !== 429 && !THROTTLE_HINT.test(text)) return false
  if (TOOL_NAME.test(name) || TOOL_TYPE.test(type)) return false

  if (status !== undefined) {
    if (status === 404) return MODEL_MISSING.test(text)
    return QUALIFYING_STATUSES.has(status) || status >= 500
  }
  return NETWORK.test(text) || RATE_LIMIT.test(text)
}
