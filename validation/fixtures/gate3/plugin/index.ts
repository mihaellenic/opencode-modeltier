import {
  appendFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

const markerPrefix = "tier-"
const tiers: Record<string, string[]> = {
  standard: ["model-a", "model-b"],
  lowCost: ["model-b"],
}
const controlDir = process.env.MODELTIER_GATE3_CONTROL
const logPath = process.env.MODELTIER_HOOK_LOG

function log(entry: Record<string, unknown>) {
  if (logPath)
    appendFileSync(
      logPath,
      JSON.stringify({ at: Date.now(), ...entry }) + "\n",
    )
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

function markerTier(modelID: string) {
  return modelID.startsWith(markerPrefix)
    ? modelID.slice(markerPrefix.length)
    : undefined
}

function choose(pool: string[]) {
  const requested = process.env.MODELTIER_CHOICE
  return requested && pool.includes(requested) ? requested : pool[0]
}

function ref(modelID: string) {
  return { providerID: "fake", id: modelID }
}

const gate3Tokens = [
  "MT3-INTERRUPT",
  "MT3-EXPLICIT",
  "MT3-CANCEL",
  "MT3-STICKY",
  "MT3-A",
  "MT3-B",
]

function tokenFor(text: string | undefined) {
  if (!text) return undefined
  return gate3Tokens.find((token) => text.includes(token))
}

function pendingPath(token: string) {
  return controlDir ? join(controlDir, `pending-${token}`) : undefined
}

function cancelPath(token: string) {
  return controlDir ? join(controlDir, `cancel-${token}`) : undefined
}

function removePending(token: string) {
  const file = pendingPath(token)
  if (!file) return
  try {
    unlinkSync(file)
  } catch {
    // The test may already have removed it; evidence is the log entry.
  }
}

function waitForCancellation(
  token: string,
  requestID: string,
  signal: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    const cancel = cancelPath(token)
    const pending = pendingPath(token)
    let finished = false
    let timer: ReturnType<typeof setInterval> | undefined
    const deadline = Date.now() + 30_000

    const cleanup = () => {
      if (timer !== undefined) clearInterval(timer)
      signal.removeEventListener("abort", onAbort)
    }

    const finish = (kind: "signal" | "file" | "timeout") => {
      if (finished) return
      finished = true
      cleanup()
      removePending(token)
      if (kind === "signal")
        log({ event: "signal_abort", token, requestID })
      if (kind === "file")
        log({ event: "cancel_file_observed", token, requestID })
      if (kind === "timeout")
        log({ event: "pending_timeout", token, requestID })
      log({ event: "pending_removed", token, requestID, reason: kind })
      if (kind === "signal")
        return reject(
          new Error(
            "ModelTier: subagent spawn interrupted; pending choice removed. Do not retry without a new user request.",
          ),
        )
      if (kind === "file")
        return reject(
          new Error(
            "ModelTier: subagent spawn cancelled before delegation. Do not retry without a new user request.",
          ),
        )
      reject(new Error("ModelTier: pending subagent choice timed out"))
    }

    const onAbort = () => finish("signal")
    if (signal.aborted) return onAbort()
    signal.addEventListener("abort", onAbort, { once: true })

    if (pending) {
      writeFileSync(
        pending,
        JSON.stringify({ token, requestID, at: Date.now() }) + "\n",
      )
    }
    timer = setInterval(() => {
      if (cancel && existsSync(cancel)) return finish("file")
      if (Date.now() > deadline) return finish("timeout")
    }, 25)
    void resolve
  })
}

export default {
  id: "modeltier-gate3",
  async setup(ctx) {
    const directory = ctx.location.directory
    let counter = 0
    const reservations = new Map<string, Record<string, unknown>>()
    const byToken = new Map<string, string>()
    const byInvocation = new Map<string, string>()

    await ctx.session.hook("title", (event) => {
      event.result = "Gate 3"
      log({ event: "title", result: "Gate 3" })
    })

    await ctx.session.hook("prompt", async (event) => {
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const token = tokenFor(event.prompt.text)
      if (session.parentID) {
        const requestID = token ? byToken.get(token) : undefined
        if (requestID) {
          const reservation = reservations.get(requestID)
          log({
            event: "reservation_attached",
            token,
            requestID,
            sessionID: event.sessionID,
            messageID: event.messageID,
            parentSessionID: session.parentID,
            model: session.model ?? null,
            reservationModel: reservation?.model ?? null,
            promptText: event.prompt.text,
          })
        } else {
          log({
            event: "child_prompt_without_reservation",
            token: token ?? null,
            sessionID: event.sessionID,
            messageID: event.messageID,
            parentSessionID: session.parentID,
            model: session.model ?? null,
            promptText: event.prompt.text,
          })
        }
        return
      }
      log({
        event: "parent_prompt",
        sessionID: event.sessionID,
        messageID: event.messageID,
        model: session.model ?? null,
        promptText: event.prompt.text,
      })
    })

    await ctx.session.hook("retry", (event) => {
      log({
        event: "retry",
        sessionID: event.sessionID,
        agent: event.agent,
        model: event.model,
        attempt: event.attempt,
        decision: event.decision,
      })
    })

    await ctx.session.hook("model.request", (event) => {
      log({
        event: "model_request",
        sessionID: event.sessionID,
        agent: event.agent,
        model: event.model,
        kind: event.kind,
      })
    })

    await ctx.tool.hook("execute.before", (event) => {
      if (event.tool !== "subagent") return
      const input = (event.input ?? {}) as Record<string, unknown>
      log({
        event: "execute_before",
        token: tokenFor(
          typeof input.prompt === "string" ? input.prompt : undefined,
        ),
        sessionID: event.sessionID,
        messageID: event.messageID,
        callID: event.id,
        input: {
          agent: input.agent ?? null,
          model: input.model ?? null,
          sessionID: input.sessionID ?? null,
          background: input.background === true,
          prompt: input.prompt ?? null,
        },
      })
    })

    await ctx.tool.hook("execute.after", (event) => {
      if (event.tool !== "subagent") return
      const input = (event.input ?? {}) as Record<string, unknown>
      const output =
        event.status === "completed" &&
        event.result &&
        typeof event.result.output === "object"
          ? (event.result.output as Record<string, unknown>)
          : undefined
      log({
        event: "execute_after",
        token: tokenFor(
          typeof input.prompt === "string" ? input.prompt : undefined,
        ),
        sessionID: event.sessionID,
        messageID: event.messageID,
        callID: event.id,
        status: event.status,
        error:
          event.status === "error" && event.error
            ? String(event.error.message ?? event.error)
            : null,
        outputStatus:
          output && typeof output.status === "string" ? output.status : null,
      })
    })

    await ctx.tool.transform((editor) => {
      const current = editor.get("subagent")
      log({ event: "wrapper_transform", found: Boolean(current) })
      if (!current) return
      editor.update("subagent", (tool) => {
        // Each replay captures the executor currently registered on the fresh
        // tool state; never retain an executor from an earlier replay.
        const original = tool.execute
        tool.execute = async (input, context) => {
          const payload = (input ?? {}) as Record<string, unknown>
          const prompt =
            typeof payload.prompt === "string" ? payload.prompt : ""
          const token = tokenFor(prompt)
          const invocationKey = `${context.sessionID}|${context.messageID}|${context.id}`
          const requestID = `mt3-${++counter}-${Date.now()}`
          log({
            event: "wrapper_entry",
            requestID,
            invocationKey,
            token: token ?? null,
            sessionID: context.sessionID,
            messageID: context.messageID,
            callID: context.id,
            signalAborted: context.signal.aborted,
            input: {
              agent: payload.agent ?? null,
              model: payload.model ?? null,
              sessionID: payload.sessionID ?? null,
              background: payload.background === true,
              prompt,
            },
          })

          if (typeof payload.model === "string" && payload.model.length > 0) {
            log({
              event: "explicit_model_preserved",
              requestID,
              invocationKey,
              token: token ?? null,
              model: payload.model,
            })
            return original(payload, context)
          }

          if (typeof payload.sessionID === "string" && payload.sessionID) {
            const existing = await ctx.session.get({
              sessionID: payload.sessionID as never,
            })
            log({
              event: "existing_child_sticky",
              requestID,
              invocationKey,
              token: token ?? null,
              sessionID: payload.sessionID,
              model: existing.model ?? null,
            })
            return original(payload, context)
          }

          if (
            token === "MT3-CANCEL" ||
            token === "MT3-INTERRUPT"
          ) {
            log({
              event: "pending_created",
              requestID,
              invocationKey,
              token,
              sessionID: context.sessionID,
              messageID: context.messageID,
              callID: context.id,
            })
            await waitForCancellation(token, requestID, context.signal)
            // waitForCancellation always rejects; this is unreachable.
            throw new Error("ModelTier: pending subagent choice did not settle")
          }

          const agentID = String(payload.agent ?? "")
          const definition = parseAgent(directory, agentID)
          const pool = poolFor(definition?.tier)
          if (!pool) {
            log({
              event: "preserve_native_no_tier",
              requestID,
              invocationKey,
              token: token ?? null,
              agent: agentID,
              tier: definition?.tier ?? null,
            })
            return original(payload, context)
          }

          if (byInvocation.has(invocationKey)) {
            log({
              event: "duplicate_invocation",
              requestID,
              invocationKey,
              token: token ?? null,
            })
            throw new Error(
              "ModelTier: duplicate subagent invocation reservation",
            )
          }

          const chosen = choose(pool)
          const reservation = {
            requestID,
            invocationKey,
            parentSessionID: context.sessionID,
            messageID: context.messageID,
            callID: context.id,
            token: token ?? null,
            agent: agentID,
            tier: definition?.tier ?? null,
            model: chosen,
            prompt,
          }
          reservations.set(requestID, reservation)
          byInvocation.set(invocationKey, requestID)
          if (token) byToken.set(token, requestID)
          log({ event: "reservation_created", ...reservation })
          const delegated = { ...payload, model: `fake/${chosen}` }
          log({
            event: "delegate",
            requestID,
            invocationKey,
            token: token ?? null,
            model: delegated.model,
            background: delegated.background === true,
          })
          return original(delegated, context)
        }
      })
    })

    log({ event: "ready", wrapper: true })
    void config
    void markerTier
    void ref
  },
}
