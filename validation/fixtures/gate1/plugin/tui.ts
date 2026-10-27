import { Plugin } from "@opencode/plugin/tui"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const originVariant = "modeltier-terminal-origin"
const logPath = process.env.MODELTIER_TUI_LOG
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
    mode: fields.mode,
  }
}

function poolFor(tier: string | undefined) {
  if (tier === undefined) return undefined
  const pool = tiers[tier]
  return pool && pool.length > 0 ? pool : undefined
}

function markerTier(modelID: string | undefined) {
  return modelID?.startsWith(markerPrefix)
    ? modelID.slice(markerPrefix.length)
    : undefined
}

export default Plugin.define({
  id: "modeltier-gate1-tui",
  setup(context) {
    log({ event: "setup" })

    context.keymap.layer(() => ({
      mode: "base",
      priority: 10,
      commands: [
        {
          id: "input.submit",
          title: "ModelTier Gate 1 preflight",
          run: async () => {
            const location = context.location ?? context.data.location.default()
            const directory = location.directory
            const defaults = config()
            const agentID = defaults.default_agent ?? "build"
            const definition = parseAgent(directory, agentID)
            const current = context.ui.model.current()
            log({
              event: "intercept",
              agent: agentID,
              providerID: current?.providerID ?? null,
              modelID: current?.modelID ?? null,
              variant: current?.variant ?? null,
              tier: definition?.tier ?? null,
              agentModel: definition?.model ?? null,
            })

            const block = async (message: string) => {
              log({
                event: "blocked",
                message,
                agent: agentID,
                modelID: current?.modelID ?? null,
              })
              await context.ui.dialog.alert({
                title: "ModelTier: selection required",
                message,
              })
              log({ event: "blocked_closed", agent: agentID })
            }

            const tier = definition?.tier
            const pool = poolFor(tier)
            const selectedMarkerTier = markerTier(current?.modelID)
            if (tier !== undefined && !pool) {
              await block(
                `Tier ${tier || "(empty)"} is undefined or empty. Select an explicit model or a valid tier before submitting.`,
              )
              return
            }
            if (!tier && !definition?.model && !selectedMarkerTier) {
              await block(
                "Select an explicit model or configure a nonempty tier before submitting.",
              )
              return
            }
            if (selectedMarkerTier !== undefined && !poolFor(selectedMarkerTier)) {
              await block(
                `Tier ${selectedMarkerTier || "(empty)"} is undefined or empty. Select an explicit model or a valid tier before submitting.`,
              )
              return
            }
            if (!current) {
              await block(
                "Select an explicit model or configure a nonempty tier before submitting.",
              )
              return
            }

            const choice = await context.ui.dialog.select({
              title: "ModelTier Gate 1 preflight",
              options: [
                { title: "Continue original prompt", value: "continue" },
              ],
            })
            log({ event: "choice", choice: choice ?? null })
            if (!choice) return

            const selected = context.ui.model.current()
            const tagged = context.ui.model.variant.set(originVariant)
            log({
              event: "tagged",
              tagged,
              modelID: selected?.modelID ?? null,
              variant: tagged ? originVariant : null,
            })
            if (!tagged) {
              await block(
                "ModelTier could not attach an exact origin token to this submission. Select an available model and try again.",
              )
              return
            }
            context.keymap.dispatch("prompt.submit")
            context.ui.model.variant.set(undefined)
            log({ event: "cleared", modelID: selected?.modelID ?? null })
          },
        },
      ],
    }))
  },
})
