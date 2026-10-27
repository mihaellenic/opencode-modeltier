import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const markerPrefix = "tier-"
const tiers: Record<string, string[]> = {
  standard: ["model-a", "model-b"],
  lowCost: ["model-b"],
}
const logPath = process.env.MODELTIER_HOOK_LOG

function log(entry: unknown) {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\n")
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
  return modelID.startsWith(markerPrefix) ? modelID.slice(markerPrefix.length) : undefined
}

function choose(pool: string[]) {
  const requested = process.env.MODELTIER_CHOICE
  return requested && pool.includes(requested) ? requested : pool[0]
}

function ref(modelID: string) {
  return { providerID: "fake", id: modelID }
}

function applyOverlay(
  editor: any,
  directory: string,
  phase: "setup" | "post-config",
) {
  for (const item of editor.list()) {
    const definition = parseAgent(directory, String(item.id))
    if (!definition?.tier) continue
    const pool = poolFor(definition.tier)
    if (!pool) {
      log({
        event: "overlay_skip",
        phase,
        agent: item.id,
        tier: definition.tier,
        reason: "undefined-or-empty",
        before: item.model ?? null,
      })
      continue
    }
    const effective = ref(`${markerPrefix}${definition.tier}`)
    log({
      event: "overlay",
      phase,
      agent: item.id,
      tier: definition.tier,
      rawModel: definition.model ?? null,
      before: item.model ?? null,
      effective,
    })
    item.model = effective
  }
}

export default {
  id: "modeltier-gate2",
  async setup(ctx) {
    const directory = ctx.location.directory

    await ctx.model.transform((editor) => {
      for (const tier of Object.keys(tiers)) {
        editor.update("fake", `${markerPrefix}${tier}`, (model) => {
          model.name = `${markerPrefix}${tier}`
        })
      }
    })

    await ctx.session.hook("context", (event) => {
      const id = String(event.model.id)
      if (markerTier(id) !== undefined) {
        log({
          event: "marker_blocked",
          path: "context",
          sessionID: event.sessionID,
          model: event.model,
        })
        throw new Error(
          `ModelTier: unresolved tier marker ${id}; refusing provider dispatch`,
        )
      }
    })

    await ctx.session.hook("title", (event) => {
      log({
        event: "title",
        kind: "title",
        sessionID: event.sessionID,
        model: event.model,
      })
      const id = String(event.model.id)
      if (markerTier(id) !== undefined) {
        log({
          event: "marker_blocked",
          path: "title",
          sessionID: event.sessionID,
          model: event.model,
        })
        throw new Error(
          `ModelTier: auxiliary title selected unresolved tier marker ${id}`,
        )
      }
      if (process.env.MODELTIER_GATE2_TITLE_DISPATCH !== "1") {
        event.result = "Gate 2 title"
      }
    })

    await ctx.session.hook("prompt", async (event) => {
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const defaults = config()
      const agentID = session.agent ?? defaults.default_agent ?? "build"
      const definition = parseAgent(directory, agentID)
      const info = await ctx.agent.get({ agentID })
      const effectiveAgentModel =
        (info as any)?.data?.model ?? (info as any)?.model ?? null
      const model = session.model ?? null
      const modelID = model?.id ?? ""
      const tierFromModel = modelID ? markerTier(modelID) : undefined

      let action = "preserve-native"
      let tierName: string | undefined
      let resolved = model
      if (model && tierFromModel !== undefined) {
        tierName = tierFromModel
        const pool = poolFor(tierFromModel)
        if (!pool) {
          throw new Error(
            `ModelTier: tier ${tierFromModel || "(empty)"} is undefined or empty`,
          )
        }
        resolved = ref(choose(pool))
        action = "resolve-tier"
      } else if (
        model &&
        effectiveAgentModel &&
        model.id !== effectiveAgentModel.id
      ) {
        action = "preserve-invocation"
      } else if (!model) {
        const pool = poolFor(definition?.tier)
        if (pool) {
          tierName = definition?.tier
          resolved = ref(choose(pool))
          action = "resolve-tier"
        }
      }

      if (
        resolved &&
        (!model ||
          resolved.id !== model.id ||
          resolved.variant !== model.variant)
      ) {
        await ctx.session.switchModel({
          sessionID: event.sessionID,
          model: resolved,
        })
      }

      log({
        event: "prompt",
        sessionID: event.sessionID,
        messageID: event.messageID,
        agent: agentID,
        agentTier: definition?.tier ?? null,
        agentModel: definition?.model ?? null,
        effectiveAgentModel,
        text: event.prompt.text,
        observedModel: model,
        action,
        tier: tierName ?? null,
        resolvedModel: resolved,
      })
    })

    let registration = await ctx.agent.transform((editor) =>
      applyOverlay(editor, directory, "setup"),
    )
    log({ event: "overlay_registered", phase: "setup" })

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: controller.signal,
        })) {
          if (event.type !== "agent.updated") continue
          const post = await ctx.agent.transform((editor) =>
            applyOverlay(editor, directory, "post-config"),
          )
          log({
            event: "overlay_registered",
            phase: "post-config",
            reason: "agent.updated",
          })
          // The setup transform ran before core agent configuration. Replace
          // it with the registration appended after the core transform.
          await registration.dispose()
          registration = post
          break
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          log({
            event: "overlay_listener_error",
            error: String(error),
          })
        }
      }
    })()

    return async () => {
      controller.abort()
      await registration.dispose()
    }
  },
}
