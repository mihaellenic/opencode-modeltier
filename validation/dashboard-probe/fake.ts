// THROWAWAY loopback OpenAI-compatible fake for the dashboard probe (127.0.0.1 only). Adds what
// test/e2e/fake-provider.ts lacks: HTTP 400, a mid-stream stall that records client aborts, and
// per-request header/system capture. It never makes an outbound connection.
export type Plan = "ok" | "429" | "500" | "400" | "hang"
export type Seen = {
  n: number
  t: number
  model: string
  lastUser: string
  system: string
  stream: boolean
  headers: Record<string, string>
  plan: Plan
  aborted?: number
}
export type Fake = {
  url: string
  seen: Seen[]
  /** Decide per request; default "ok". */
  plan: (r: Seen) => Plan
  toolCalls: Record<string, { name: string; arguments: unknown }[]>
  stop(): Promise<void>
}

const text = (m: any): string =>
  typeof m?.content === "string"
    ? m.content
    : Array.isArray(m?.content)
      ? m.content.map((p: any) => p?.text ?? "").join("\n")
      : ""

export async function startFake(): Promise<Fake> {
  const seen: Seen[] = []
  const fake: Fake = { url: "", seen, plan: () => "ok", toolCalls: {}, stop: async () => {} }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === "GET") return Response.json({ object: "list", data: [] })
      if (path !== "/v1/chat/completions") return Response.json({ error: {} }, { status: 404 })
      const body: any = await req.json()
      const messages: any[] = body.messages ?? []
      const last = messages.at(-1)
      const headers: Record<string, string> = {}
      for (const [k, v] of req.headers.entries()) if (!/^authorization$/i.test(k)) headers[k] = v
      const rec: Seen = {
        n: seen.length + 1,
        t: Date.now(),
        model: body.model,
        lastUser: last?.role === "user" ? text(last) : "",
        system: text(messages.find((m) => m.role === "system")).slice(0, 80),
        stream: body.stream !== false,
        headers,
        plan: "ok",
      }
      seen.push(rec)
      rec.plan = fake.plan(rec)
      const err = { "429": 429, "500": 500, "400": 400 }[rec.plan as "429"]
      if (err) {
        return new Response(
          JSON.stringify({ error: { message: `fake ${rec.plan} for ${body.model}`, type: "probe_error", code: err } }),
          { status: err, headers: { "content-type": "application/json", "retry-after": "0" } },
        )
      }
      const base = { id: `fake-${rec.n}`, object: "chat.completion.chunk", created: 1, model: body.model }
      const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
      if (rec.plan === "hang") {
        const enc = new TextEncoder()
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode(sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "partial " } }] })))
            },
            cancel() {
              rec.aborted = Date.now()
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      let calls: { name: string; arguments: unknown }[] = []
      for (const [trigger, c] of Object.entries(fake.toolCalls)) if (rec.lastUser.includes(trigger)) calls = c
      const delta = calls.length
        ? {
            role: "assistant",
            tool_calls: calls.map((c, i) => ({
              index: i,
              id: `call_${rec.n}_${i}`,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.arguments) },
            })),
          }
        : { role: "assistant", content: `FAKE_OK from ${body.model}` }
      const finish = calls.length ? "tool_calls" : "stop"
      if (body.stream === false)
        return Response.json({ ...base, object: "chat.completion", choices: [{ index: 0, message: delta, finish_reason: finish }] })
      return new Response(
        sse({ ...base, choices: [{ index: 0, delta }] }) +
          sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  fake.url = `http://127.0.0.1:${server.port}`
  fake.stop = async () => {
    await server.stop(true)
  }
  return fake
}
