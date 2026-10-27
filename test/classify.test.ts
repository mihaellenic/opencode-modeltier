import { describe, expect, test } from "bun:test"
import { isQualifyingFailure } from "../src/policy/classify"

// Observed/declared error shapes for the retry event's `error`:
// - @opencode/schema SessionError.Error (session.retry.scheduled):
//     { type: string, message: string, status?: int,
//       response?: { body: string }, retryAfterMs?: int }
// - gate4 hook logs (retry_observed): error read as `error.message`, e.g.
//     "local test rate limit" (no status attached).
// - Thrown runtime errors may instead be Error instances carrying `name`,
//   `status` / `statusCode` / `response.status`, or `code` (ECONNRESET...).
const apiError = (status: number, message = "failed", extra = {}) => ({
  type: "api_error",
  message,
  status,
  ...extra,
})

describe("isQualifyingFailure", () => {
  test("rate limit and server statuses qualify", () => {
    for (const status of [429, 500, 502, 503, 529])
      expect(isQualifyingFailure(apiError(status))).toBe(true)
  })

  test("reads status from statusCode and response.status", () => {
    expect(isQualifyingFailure({ message: "x", statusCode: 503 })).toBe(true)
    expect(isQualifyingFailure({ message: "x", response: { status: 429 } })).toBe(true)
    expect(isQualifyingFailure({ message: "x", statusCode: 400 })).toBe(false)
  })

  test("local rate limit message from gate4 logs qualifies", () => {
    expect(isQualifyingFailure({ type: "api_error", message: "local test rate limit" })).toBe(true)
    expect(isQualifyingFailure(new Error("local test rate limit"))).toBe(true)
  })

  test("404 qualifies only when it identifies a model", () => {
    expect(isQualifyingFailure(apiError(404, "model_not_found"))).toBe(true)
    expect(
      isQualifyingFailure(apiError(404, "The model gpt-x does not exist, model not found")),
    ).toBe(true)
    expect(isQualifyingFailure(apiError(404, "model 'foo' not found"))).toBe(true)
    expect(
      isQualifyingFailure(
        apiError(404, "Not Found", { response: { body: '{"error":{"code":"model_not_found"}}' } }),
      ),
    ).toBe(true)
    expect(isQualifyingFailure(apiError(404, "Not Found"))).toBe(false)
    expect(isQualifyingFailure(apiError(404, "resource not found"))).toBe(false)
  })

  test("auth failures qualify", () => {
    expect(isQualifyingFailure(apiError(401))).toBe(true)
    expect(isQualifyingFailure(apiError(403))).toBe(true)
  })

  test("400 does not qualify", () => {
    expect(isQualifyingFailure(apiError(400, "bad request"))).toBe(false)
  })

  test("context length exceeded does not qualify", () => {
    expect(isQualifyingFailure(apiError(400, "context_length_exceeded"))).toBe(false)
    expect(
      isQualifyingFailure(apiError(500, "This model's maximum context length is 8192 tokens")),
    ).toBe(false)
    expect(isQualifyingFailure(new Error("prompt is too long: 250000 tokens"))).toBe(false)
    expect(
      isQualifyingFailure(apiError(413, "x", { response: { body: "context_length_exceeded" } })),
    ).toBe(false)
  })

  test("abort and cancellation do not qualify", () => {
    const abort = new Error("The operation was aborted")
    abort.name = "AbortError"
    expect(isQualifyingFailure(abort)).toBe(false)
    expect(isQualifyingFailure({ name: "AbortError", message: "x", status: 500 })).toBe(false)
    expect(isQualifyingFailure({ type: "AbortError", message: "aborted" })).toBe(false)
    expect(isQualifyingFailure(new Error("request cancelled"))).toBe(false)
    expect(
      isQualifyingFailure(
        new Error(
          "ModelTier: subagent spawn cancelled before delegation. Do not retry without a new user request.",
        ),
      ),
    ).toBe(false)
  })

  test("network failures qualify", () => {
    expect(isQualifyingFailure(Object.assign(new Error("connect"), { code: "ECONNREFUSED" }))).toBe(
      true,
    )
    expect(isQualifyingFailure(Object.assign(new Error("socket"), { code: "ECONNRESET" }))).toBe(
      true,
    )
    expect(isQualifyingFailure(new Error("connect ECONNREFUSED 127.0.0.1:1"))).toBe(true)
    expect(isQualifyingFailure(new TypeError("fetch failed"))).toBe(true)
  })

  test("non-errors do not qualify", () => {
    for (const value of [undefined, null, 0, 500, "", "boom", true, {}, []])
      expect(isQualifyingFailure(value)).toBe(false)
  })

  test("tool errors do not qualify", () => {
    expect(isQualifyingFailure({ type: "tool_error", message: "tool failed", status: 500 })).toBe(
      false,
    )
    expect(isQualifyingFailure({ name: "ToolError", message: "bad args" })).toBe(false)
  })

  test("vague token limit phrases on throttles still qualify", () => {
    expect(isQualifyingFailure(apiError(429, "Too many tokens per minute"))).toBe(true)
    expect(isQualifyingFailure(apiError(429, "token limit reached, retry later"))).toBe(true)
    expect(isQualifyingFailure(apiError(400, "exceeds the context token limit"))).toBe(false)
    expect(isQualifyingFailure(apiError(429, "exceeds the context token limit"))).toBe(false)
  })

  test("network code with an aborted message still qualifies", () => {
    expect(isQualifyingFailure(Object.assign(new Error("aborted"), { code: "ECONNRESET" }))).toBe(
      true,
    )
    expect(isQualifyingFailure(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }))).toBe(
      false,
    )
    expect(isQualifyingFailure(new Error("aborted"))).toBe(false)
  })

  test("rate-limited input token limit is a throttle, explicit overflow still wins", () => {
    expect(isQualifyingFailure(apiError(429, "input token limit per minute exceeded"))).toBe(true)
    expect(isQualifyingFailure(apiError(429, "input token limit reached"))).toBe(true)
    expect(isQualifyingFailure(new Error("input token limit per minute, rate limit"))).toBe(true)
    expect(isQualifyingFailure(apiError(400, "input token limit exceeded"))).toBe(false)
    expect(isQualifyingFailure(apiError(429, "context_length_exceeded"))).toBe(false)
    expect(isQualifyingFailure(apiError(429, "prompt is too long, input token limit"))).toBe(false)
  })

  test("cancellation detected by type or code", () => {
    for (const id of ["ABORT_ERR", "ERR_CANCELED", "ECANCELED", "AbortError"]) {
      expect(isQualifyingFailure({ message: "x", code: id, status: 500 })).toBe(false)
      expect(isQualifyingFailure({ message: "x", type: id, status: 500 })).toBe(false)
    }
  })

  test("message-only aborted gateway errors with a status qualify", () => {
    expect(isQualifyingFailure(apiError(502, "upstream connection aborted"))).toBe(true)
    expect(isQualifyingFailure(apiError(503, "request cancelled by upstream"))).toBe(true)
  })

  test("tool classification is not an overbroad substring match", () => {
    expect(
      isQualifyingFailure({ type: "api_error", name: "ToolkitGatewayError", status: 502 }),
    ).toBe(true)
    expect(isQualifyingFailure({ type: "tooling_error", message: "x", status: 500 })).toBe(true)
    expect(isQualifyingFailure({ type: "tool_execution_error", message: "x", status: 500 })).toBe(
      false,
    )
  })
})
