import { Rpc } from "@opencode/plugin/rpc"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const rpcID = "modeltier-gate5-recovery"
const logPath = process.env.MODELTIER_HOOK_LOG
const models = ["model-a", "model-b", "model-c"]
const tiers: Record<string, string[]> = {
  standard: ["model-a", "model-b"],
  lowCost: ["model-b"],
}
const disconnectWindowMs = 5_000
const absoluteTimeoutMs = 10 * 60_000

function log(entry: Record<string, unknown>) {
  if (!logPath) return
  appendFileSync(logPath, JSON.stringify({ at: Date.now(), ...entry }) + "\n")
}

function config() {
  try {
    return JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}")
  } catch {
    return {}
  }
}

function parseAgent(directory: string, agentID: string) {
  const candidates = [
    join(directory, ".opencode", "agents", `${agentID}.md`),
    join(directory, ".opencode", "agent", `${agentID}.md`),
  ]
  const file = candidates.find((candidate) => existsSync(candidate))
  if (!file) return undefined
  const text = readFileSync(file, "utf8")
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!frontmatter) return undefined
  const fields: Record<string, string> = {}
  for (const line of frontmatter[1].split(/\r?\n/)) {
    const index = line.indexOf(":")
    if (index === -1) continue
    const key = line.slice(0, index).trim()
    let value = line.slice(index + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    )
      value = value.slice(1, -1)
    fields[key] = value
  }
  return {
    id: agentID,
    tier: fields.modelTier,
    model: fields.model,
    mode: fields.mode,
  }
}

function poolFor(tier: string | undefined | null) {
  if (tier === undefined || tier === null || tier === "") return undefined
  const pool = tiers[tier]
  return pool && pool.length > 0 ? pool : undefined
}

function requiresRecovery(tier: string | undefined) {
  if (tier === undefined) return false // native current/default agent model
  return poolFor(tier) === undefined // unknown or empty referenced tier
}

function ref(modelID: string) {
  return { providerID: "fake", id: modelID }
}

function options() {
  const out: Array<Record<string, unknown>> = []
  for (const tier of Object.keys(tiers)) {
    const pool = tiers[tier]
    out.push({
      kind: "tier",
      tier,
      model: pool[0],
      title: `Tier ${tier} -> ${pool[0]}`,
      description: `Replacement pool: ${pool.join(", ")}`,
    })
  }
  for (const model of models) {
    out.push({
      kind: "model",
      model,
      title: `Model ${model}`,
      description: "Concrete replacement model",
    })
  }
  return out
}

const definition = Rpc.define({
  id: rpcID,
  methods: {
    prepare: {
      input: {
        type: "object",
        properties: {
          clientID: { type: "string" },
          sessionID: { type: "string" },
          headless: { type: "boolean" },
          submitting: { type: "boolean" },
        },
        required: ["clientID"],
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
    pending: {
      input: {
        type: "object",
        properties: {
          clientID: { type: "string" },
          sessionID: { type: "string" },
          all: { type: "boolean" },
        },
        required: ["clientID"],
      },
      output: {
        type: "object",
        properties: { requests: { type: "array", items: { type: "object" } } },
        required: ["requests"],
      },
    },
    choose: {
      input: {
        type: "object",
        properties: {
          clientID: { type: "string" },
          requestID: { type: "string" },
          choice: { type: "object" },
        },
        required: ["clientID", "requestID", "choice"],
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
    cancel: {
      input: {
        type: "object",
        properties: {
          clientID: { type: "string" },
          requestID: { type: "string" },
          reason: { type: "string" },
        },
        required: ["clientID", "requestID"],
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
  },
  events: {},
})

type Pending = {
  requestID: string
  kind: "prompt" | "child"
  sessionID: string
  originSessionID: string
  originClientID: string | undefined
  agent: string
  tier: string | undefined
  promptText: string
  options: Array<Record<string, unknown>>
  createdAt: number
  resolve: (result: Record<string, unknown>) => void
}

type Client = {
  clientID: string
  sessionID?: string
  headless: boolean
  submitting: boolean
  lastSeen: number
}

function publicPending(row: Pending) {
  return {
    requestID: row.requestID,
    kind: row.kind,
    sessionID: row.sessionID,
    originSessionID: row.originSessionID,
    originClientID: row.originClientID ?? null,
    agent: row.agent,
    tier: row.tier ?? null,
    promptText: row.promptText,
    options: row.options,
    createdAt: row.createdAt,
    notice:
      row.tier === undefined
        ? null
        : {
            agent: row.agent,
            tier: row.tier,
            message: `Agent ${row.agent} references undefined or empty modelTier ${JSON.stringify(row.tier)}. Choose a tier or concrete model; the original request stays pending.`,
          },
  }
}

export default {
  id: "modeltier-gate5",
  async setup(ctx) {
    const directory = ctx.location.directory
    const clients = new Map<string, Client>()
    const sessionClients = new Map<string, string>()
    const pending = new Map<string, Pending>()
    let counter = 0

    const settle = (
      row: Pending,
      result: Record<string, unknown>,
      reason?: string,
    ) => {
      if (!pending.has(row.requestID)) return false
      pending.delete(row.requestID)
      log({
        event: "pending_settled",
        requestID: row.requestID,
        kind: row.kind,
        reason: reason ?? null,
      })
      row.resolve(result)
      return true
    }

    const createPending = (input: {
      kind: "prompt" | "child"
      sessionID: string
      originSessionID: string
      originClientID: string | undefined
      agent: string
      tier: string | undefined
      promptText: string
    }) => {
      const requestID = `mt5-${++counter}-${Date.now()}`
      let resolveRow: (result: Record<string, unknown>) => void = () => {}
      const promise = new Promise<Record<string, unknown>>((resolve) => {
        resolveRow = resolve
      })
      const row: Pending = {
        ...input,
        requestID,
        options: options(),
        createdAt: Date.now(),
        resolve: resolveRow,
      }
      pending.set(requestID, row)
      log({
        event: input.kind === "child" ? "child_pending_created" : "pending_created",
        requestID,
        ...input,
        options: row.options,
      })
      return { row, promise }
    }

    const timer = setInterval(() => {
      const now = Date.now()
      for (const row of [...pending.values()]) {
        const client = row.originClientID
          ? clients.get(row.originClientID)
          : undefined
        if (client && !client.headless && now - client.lastSeen > disconnectWindowMs) {
          log({
            event: "admission_cancelled",
            requestID: row.requestID,
            kind: row.kind,
            reason: "client-disconnect",
            silent_ms: now - client.lastSeen,
          })
          settle(row, { cancelled: true, reason: "client-disconnect" }, "client-disconnect")
          continue
        }
        if (now - row.createdAt > absoluteTimeoutMs) {
          log({
            event: "admission_cancelled",
            requestID: row.requestID,
            kind: row.kind,
            reason: "timeout",
          })
          settle(row, { cancelled: true, reason: "timeout" }, "timeout")
        }
      }
    }, 100)

    await ctx.rpc.register(definition, {
      prepare: async (input: any) => {
        const clientID = String(input?.clientID ?? "")
        if (!clientID) return { ok: false }
        const client: Client = {
          clientID,
          sessionID: input?.sessionID ? String(input.sessionID) : undefined,
          headless: input?.headless === true,
          submitting: input?.submitting === true,
          lastSeen: Date.now(),
        }
        clients.set(clientID, client)
        if (client.sessionID) sessionClients.set(client.sessionID, clientID)
        log({
          event: "client_registered",
          clientID,
          sessionID: client.sessionID ?? null,
          headless: client.headless,
          submitting: client.submitting,
        })
        return { ok: true }
      },
      pending: async (input: any) => {
        const clientID = String(input?.clientID ?? "")
        const client = clients.get(clientID)
        if (client) client.lastSeen = Date.now()
        const all = input?.all === true
        const sessionID = input?.sessionID ? String(input.sessionID) : undefined
        const rows = [...pending.values()].filter((row) => {
          if (all) return true
          if (row.originClientID !== clientID) return false
          if (sessionID && row.originSessionID !== sessionID) return false
          return true
        })
        if (rows.length) {
          log({
            event: "pending_poll",
            clientID,
            sessionID: sessionID ?? null,
            requestIDs: rows.map((row) => row.requestID),
          })
        }
        return { requests: rows.map(publicPending) }
      },
      choose: async (input: any) => {
        const clientID = String(input?.clientID ?? "")
        const requestID = String(input?.requestID ?? "")
        const row = pending.get(requestID)
        if (!row || row.originClientID !== clientID) {
          log({ event: "choose_rejected", clientID, requestID })
          return { ok: false }
        }
        const choice = (input?.choice ?? {}) as Record<string, unknown>
        log({ event: "choice_received", clientID, requestID, choice })
        settle(row, { choice, by: clientID }, "choice")
        return { ok: true }
      },
      cancel: async (input: any) => {
        const clientID = String(input?.clientID ?? "")
        const requestID = String(input?.requestID ?? "")
        const row = pending.get(requestID)
        if (!row || row.originClientID !== clientID) {
          log({ event: "cancel_rejected", clientID, requestID })
          return { ok: false }
        }
        const reason = String(input?.reason ?? "cancel")
        log({ event: "cancel_received", clientID, requestID, reason })
        settle(row, { cancelled: true, reason }, "cancel")
        return { ok: true }
      },
    })

    await ctx.session.hook("title", (event) => {
      event.result = "Gate 5"
      log({ event: "title" })
    })

    await ctx.session.hook("prompt", async (event) => {
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const text = String(event.prompt?.text ?? "")
      const agentID = String((session as any)?.agent ?? config().default_agent ?? "build")
      if ((session as any)?.parentID) {
        log({
          event: "child_prompt",
          sessionID: event.sessionID,
          parentSessionID: (session as any).parentID,
          model: (session as any).model ?? null,
          promptText: text,
          messageID: event.messageID,
        })
        return
      }
      if (!text.includes("MT5-")) {
        log({
          event: "prompt_passthrough",
          sessionID: event.sessionID,
          agent: agentID,
          promptText: text,
        })
        return
      }
      const agent = parseAgent(directory, agentID)
      const tier = agent?.tier
      log({
        event: "prompt_hook",
        sessionID: event.sessionID,
        messageID: event.messageID,
        agent: agentID,
        tier: tier ?? null,
        promptText: text,
        observedModel: (session as any).model ?? null,
        requiresRecovery: requiresRecovery(tier),
      })
      if (!requiresRecovery(tier)) return
      const originClientID = sessionClients.get(event.sessionID)
      const { row, promise } = createPending({
        kind: "prompt",
        sessionID: event.sessionID,
        originSessionID: event.sessionID,
        originClientID,
        agent: agentID,
        tier,
        promptText: text,
      })
      log({
        event: "admission_waiting",
        requestID: row.requestID,
        sessionID: event.sessionID,
        originClientID: originClientID ?? null,
      })
      const result = await promise
      if (result.cancelled) {
        log({
          event: "admission_cancelled",
          requestID: row.requestID,
          kind: "prompt",
          reason: result.reason ?? "cancel",
          promptText: text,
        })
        throw new Error(
          "ModelTier: recovery cancelled; the original request was not admitted. Do not retry without a new submission.",
        )
      }
      const choice = (result.choice ?? {}) as Record<string, unknown>
      let modelID: string | undefined
      if (choice.kind === "tier") {
        modelID = poolFor(String(choice.tier))?.[0]
      } else if (choice.kind === "model") {
        modelID = models.includes(String(choice.model))
          ? String(choice.model)
          : undefined
      }
      if (!modelID) {
        log({
          event: "choice_invalid",
          requestID: row.requestID,
          choice,
        })
        throw new Error("ModelTier: recovery choice did not name a supported tier/model")
      }
      await ctx.session.switchModel({
        sessionID: event.sessionID,
        model: ref(modelID) as never,
      })
      log({
        event: "choice_applied",
        requestID: row.requestID,
        sessionID: event.sessionID,
        choice,
        model: modelID,
      })
      log({
        event: "admission_resumed",
        requestID: row.requestID,
        sessionID: event.sessionID,
        promptText: text,
        model: modelID,
      })
    })

    await ctx.tool.transform((editor) => {
      const current = editor.get("subagent")
      log({ event: "wrapper_transform", found: Boolean(current) })
      if (!current) return
      editor.update("subagent", (tool) => {
        const original = tool.execute
        tool.execute = async (input, context) => {
          const payload = (input ?? {}) as Record<string, unknown>
          const prompt = typeof payload.prompt === "string" ? payload.prompt : ""
          if (!prompt.includes("MT5-CHILD")) return original(payload, context)
          const agentID = String(payload.agent ?? "")
          const agent = parseAgent(directory, agentID)
          const tier = agent?.tier
          log({
            event: "child_wrapper_entry",
            sessionID: context.sessionID,
            messageID: context.messageID,
            callID: context.id,
            agent: agentID,
            tier: tier ?? null,
            promptText: prompt,
            model: payload.model ?? null,
          })
          if (!requiresRecovery(tier)) return original(payload, context)
          const originClientID = sessionClients.get(context.sessionID)
          const { row, promise } = createPending({
            kind: "child",
            sessionID: context.sessionID,
            originSessionID: context.sessionID,
            originClientID,
            agent: agentID,
            tier,
            promptText: prompt,
          })
          const onAbort = () => {
            log({
              event: "admission_cancelled",
              requestID: row.requestID,
              kind: "child",
              reason: "signal",
            })
            settle(row, { cancelled: true, reason: "signal" }, "signal")
          }
          context.signal.addEventListener("abort", onAbort, { once: true })
          const result = await promise
          context.signal.removeEventListener("abort", onAbort)
          if (result.cancelled) {
            log({
              event: "admission_cancelled",
              requestID: row.requestID,
              kind: "child",
              reason: result.reason ?? "cancel",
            })
            throw new Error(
              "ModelTier: child recovery cancelled before delegation. Do not retry without a new user request.",
            )
          }
          const choice = (result.choice ?? {}) as Record<string, unknown>
          let modelID: string | undefined
          if (choice.kind === "tier") modelID = poolFor(String(choice.tier))?.[0]
          else if (choice.kind === "model" && models.includes(String(choice.model)))
            modelID = String(choice.model)
          if (!modelID) {
            throw new Error("ModelTier: child recovery choice did not name a model")
          }
          log({
            event: "child_delegate",
            requestID: row.requestID,
            sessionID: context.sessionID,
            agent: agentID,
            model: modelID,
            promptText: prompt,
          })
          return original({ ...payload, model: `fake/${modelID}` }, context)
        }
      })
    })

    log({ event: "ready", rpc: rpcID, tiers, models })

    return async () => {
      clearInterval(timer)
      log({ event: "plugin_dispose", pending: pending.size })
      for (const row of [...pending.values()]) {
        log({
          event: "admission_cancelled",
          requestID: row.requestID,
          kind: row.kind,
          reason: "plugin-reload",
        })
        settle(row, { cancelled: true, reason: "plugin-reload" }, "plugin-reload")
      }
    }
  },
}
