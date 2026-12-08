// Loopback OpenAI-compatible chat-completions server for end-to-end runs. It never leaves
// 127.0.0.1, records every request, and scripts per-model behavior.

export type Behavior = "ok" | "429" | "404" | "500"
export type ToolCall = { name: string; arguments: Record<string, unknown> | string; id?: string }
export type RecordedRequest = {
  model: string
  lastUser: string
  messages: unknown[]
  effort?: unknown
}

export type FakeProvider = {
  url: string
  requests: RecordedRequest[]
  behavior: Record<string, Behavior>
  /** Final-user-message trigger text -> tool calls emitted once for that turn. */
  toolCalls: Record<string, ToolCall[]>
  /** Optional per-request override of `behavior`; `undefined` falls back to it. */
  intercept?: (req: RecordedRequest) => Behavior | undefined
  stop(): Promise<void>
}

export function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((p) =>
        p && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "",
      )
      .join("\n")
  }
  return ""
}

const ERRORS: Record<string, { status: number; type: string }> = {
  "429": { status: 429, type: "rate_limit_error" },
  "404": { status: 404, type: "not_found_error" },
  "500": { status: 500, type: "server_error" },
}

export async function startFakeProvider(): Promise<FakeProvider> {
  const state = {
    requests: [] as RecordedRequest[],
    behavior: {} as Record<string, Behavior>,
    toolCalls: {} as Record<string, ToolCall[]>,
  }
  let sequence = 0
  const provider = { intercept: undefined } as Pick<FakeProvider, "intercept">
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
        return Response.json({ object: "list", data: [] })
      }
      if (req.method !== "POST" || path !== "/v1/chat/completions") {
        return Response.json({ error: { message: "unknown fake endpoint" } }, { status: 404 })
      }
      const body = (await req.json()) as { model?: unknown; messages?: unknown[]; stream?: boolean }
      if (typeof body.model !== "string") {
        return Response.json({ error: { message: "request requires a model" } }, { status: 400 })
      }
      const messages = Array.isArray(body.messages) ? body.messages : []
      const last = messages[messages.length - 1] as { role?: string } | undefined
      const lastUser = last?.role === "user" ? messageText(last) : ""
      const effort = (body as { reasoning_effort?: unknown }).reasoning_effort
      state.requests.push({ model: body.model, lastUser, messages, effort })
      const id = ++sequence

      const behavior =
        provider.intercept?.(state.requests[state.requests.length - 1] as RecordedRequest) ??
        state.behavior[body.model] ??
        "ok"
      const failure = ERRORS[behavior]
      if (failure) {
        return new Response(
          JSON.stringify({
            error: {
              message: `fake ${behavior} for ${body.model}`,
              type: failure.type,
              code: failure.status,
            },
          }),
          {
            status: failure.status,
            headers: { "content-type": "application/json", "retry-after": "0" },
          },
        )
      }

      let calls: ToolCall[] = []
      if (lastUser) {
        for (const [trigger, script] of Object.entries(state.toolCalls)) {
          if (lastUser.includes(trigger)) {
            calls = script
            break
          }
        }
      }
      const base = {
        id: `fake-${id}`,
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
      }
      const delta =
        calls.length > 0
          ? {
              role: "assistant",
              tool_calls: calls.map((c, index) => ({
                index,
                id: c.id ?? `call_fake_${id}_${index}`,
                type: "function",
                function: {
                  name: c.name,
                  arguments:
                    typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments),
                },
              })),
            }
          : { role: "assistant", content: `FAKE_OK from ${body.model}` }
      const finish = calls.length > 0 ? "tool_calls" : "stop"
      if (body.stream === false) {
        return Response.json({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: delta, finish_reason: finish }],
        })
      }
      const chunks = [
        { ...base, choices: [{ index: 0, delta }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
      ]
      const text = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`
      return new Response(text, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      })
    },
  })
  return {
    get intercept() {
      return provider.intercept
    },
    set intercept(fn) {
      provider.intercept = fn
    },
    url: `http://127.0.0.1:${server.port}`,
    requests: state.requests,
    behavior: state.behavior,
    toolCalls: state.toolCalls,
    stop: async () => {
      await server.stop(true)
    },
  }
}
