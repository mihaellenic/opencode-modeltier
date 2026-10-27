import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const originVariant = "modeltier-terminal-origin"
const logPath = process.env.MODELTIER_HOOK_LOG
const tiers: Record<string, string[]> = {
  standard: ["model-a", "model-b"],
  lowCost: ["model-b"],
}
const markerPrefix = "tier-"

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
    spawnChild: fields.spawnChild === "true",
    mode: fields.mode,
  }
}

function poolFor(tier: string | undefined) {
  if (tier === undefined) return undefined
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

function marker(tier: string) {
  return ref(`${markerPrefix}${tier}`)
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitAtBarrier(messageID: string) {
  const directory = process.env.MODELTIER_BARRIER_DIR
  if (!directory || !existsSync(join(directory, "active"))) return
  writeFileSync(join(directory, `entered-${messageID}`), "")
  const release = join(directory, `release-${messageID}`)
  const deadline = Date.now() + 30_000
  while (!existsSync(release)) {
    if (Date.now() > deadline)
      throw new Error(`ModelTier barrier timeout for ${messageID}`)
    await delay(20)
  }
}

export default {
  id: "modeltier-gate1",
  async setup(ctx) {
    const promptOrigins = new Map<
      string,
      { sessionID: string; origin: string; parentID: string | null }
    >()
    await ctx.provider.transform((editor) => {
      for (const modelID of ["model-a", "model-b", "model-c"]) {
        editor.models.update("fake", modelID, (model) => {
          model.variants = [
            ...(model.variants ?? []).filter((variant) => variant.id !== originVariant),
            { id: originVariant },
          ]
        })
      }
    })

    await ctx.model.transform((editor) => {
      for (const tier of Object.keys(tiers)) {
        editor.update("fake", `${markerPrefix}${tier}`, (model) => {
          model.name = `${markerPrefix}${tier}`
          model.variants = [{ id: originVariant }]
        })
      }
    })

    await ctx.session.hook("title", (event) => {
      event.result = "ModelTier Gate 1"
    })

    await ctx.session.hook("context", (event) => {
      const tier = markerTier(event.model.id)
      if (tier !== undefined) {
        log({
          event: "context_marker",
          sessionID: event.sessionID,
          model: event.model,
        })
        throw new Error(
          `ModelTier: unresolved tier marker ${event.model.id}; refusing provider dispatch`,
        )
      }
    })

    await ctx.session.hook("prompt", async (event) => {
      await waitAtBarrier(event.messageID)
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const defaults = config()
      const agentID = session.agent ?? defaults.default_agent ?? "build"
      const definition = parseAgent(ctx.location.directory, agentID)
      const model = session.model ?? null
      const modelID = model?.id ?? ""
      const tierFromModel = modelID ? markerTier(modelID) : undefined
      const tagged = model?.variant === originVariant
      const agentPool = poolFor(definition?.tier)
      const explicitCLI =
        !tagged &&
        agentPool !== undefined &&
        model !== null &&
        tierFromModel === undefined
      const origin = tagged ? "tui" : explicitCLI ? "cli" : "native"

      let action = "preserve-native"
      let tierName: string | undefined
      let resolved = model
      if (model && tierFromModel !== undefined) {
        tierName = tierFromModel
        const pool = poolFor(tierFromModel)
        if (!pool) {
          throw new Error(
            `ModelTier: tier ${tierFromModel || "(empty)"} is undefined or empty; choose a valid tier or explicit model`,
          )
        }
        resolved = ref(choose(pool))
        action = "resolve-tier"
      } else if (tagged) {
        // The variant is an explicit per-submission TUI origin token. Remove it
        // before dispatch; the concrete model or tier marker remains the input.
        resolved = model
          ? { providerID: model.providerID, id: model.id }
          : null
        action = "strip-origin"
      } else if (explicitCLI) {
        action = "preserve-explicit"
      } else if (!model && agentPool) {
        tierName = definition?.tier
        resolved = ref(choose(agentPool))
        action = "resolve-tier"
      }

      if (!model && tagged)
        throw new Error("ModelTier: TUI origin present without a selected model")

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

      let parentMessageID: string | null = null
      let parentOrigin: string | null = null
      if (session.parentID) {
        const context = await ctx.session.context({ sessionID: session.parentID })
        const parentPrompt = [...context]
          .reverse()
          .find((message) => message.type === "user")
        parentMessageID = parentPrompt?.id ?? null
        const associated = parentMessageID
          ? promptOrigins.get(parentMessageID)
          : undefined
        parentOrigin = associated?.origin ?? null
        if (!associated)
          throw new Error(
            `ModelTier: child origin unresolved for parent message ${parentMessageID ?? "(none)"}`,
          )
      }

      log({
        event: "prompt",
        sessionID: event.sessionID,
        messageID: event.messageID,
        parentID: session.parentID ?? null,
        parentMessageID,
        parentOrigin,
        agent: agentID,
        agentTier: definition?.tier ?? null,
        agentModel: definition?.model ?? null,
        text: event.prompt.text,
        observedModel: model,
        origin,
        action,
        tier: tierName ?? null,
        resolvedModel: resolved,
      })
      promptOrigins.set(event.messageID, {
        sessionID: event.sessionID,
        origin,
        parentID: session.parentID ?? null,
      })

      if (definition?.spawnChild && !session.parentID) {
        const childDefinition = parseAgent(ctx.location.directory, "child-worker")
        const childTier = childDefinition?.tier
        const childPool = poolFor(childTier)
        let childModel = childDefinition?.model
          ? childDefinition.model.includes("/")
            ? ref(childDefinition.model.split("/").slice(1).join("/"))
            : undefined
          : undefined
        if (childPool) childModel = marker(childTier as string)
        const child = await ctx.session.create({
          parentID: event.sessionID,
          agent: "child-worker",
          title: "Gate1 child",
          model: childModel,
        })
        log({
          event: "spawn",
          parentSessionID: event.sessionID,
          childSessionID: child.id,
          childAgent: "child-worker",
          childModel,
        })
        await ctx.session.prompt({
          sessionID: child.id,
          text: "GATE1 CHILD PROMPT",
        })
      }
    })
  },
}
