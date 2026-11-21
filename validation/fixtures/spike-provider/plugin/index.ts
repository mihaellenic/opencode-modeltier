import { appendFileSync } from "node:fs"

const logPath = process.env.MODELTIER_HOOK_LOG
function log(entry: unknown) {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\n")
}
function safe(fn: () => unknown) {
  try {
    return fn()
  } catch (error) {
    return { error: String(error) }
  }
}

export default {
  id: "modeltier-spike-provider",
  async setup(ctx: any) {
    // Step A: can a plugin create a provider and models?
    await ctx.provider.transform((editor: any) => {
      const compat = editor.list().find((r: any) => String(r.provider.package).includes("openai-compatible") && r.models.size > 0)
      log({ event: "provider_transform", template: compat ? String(compat.provider.id) : null, activation: compat?.provider.activation, pkg: compat?.provider.package })
      if (!compat) return
      const baseURL = process.env.MODELTIER_FAKE_URL
      const info = {
        ...structuredClone(compat.provider),
        id: "modeltier",
        name: "ModelTier",
        activation: "enabled",
        settings: { ...(compat.provider.settings ?? {}), baseURL },
      }
      delete (info as any).integrationID
      delete (info as any).canonical
      const models = [...compat.models.values()].slice(0, 1).map((m: any) => {
        const clone = structuredClone(m)
        clone.providerID = "modeltier"
        clone.id = "standard"
        clone.modelID = "model-a" // upstream api id
        clone.name = "ModelTier standard"
        clone.enabled = true
        delete clone.canonical
        clone.settings = { ...(clone.settings ?? {}), baseURL }
        return clone
      })
      const result = safe(() => editor.add({ info, models }))
      log({ event: "provider_add", result: result ?? "ok", modelIDs: models.map((m: any) => m.id) })
    })

    // Step C: can the prompt hook rebind a session off the plugin-owned provider?
    if (process.env.SPIKE_SWITCH === "1") {
      await ctx.session.hook("prompt", async (event: any) => {
        const session = await ctx.session.get({ sessionID: event.sessionID })
        const model = session.model ?? null
        log({ event: "prompt", observed: model ? `${model.providerID}/${model.id}` : null })
        if (model && String(model.providerID) === "modeltier") {
          try {
            await ctx.session.switchModel({ sessionID: event.sessionID, model: { providerID: "fake", id: "model-b" } })
            log({ event: "switched", to: "fake/model-b" })
          } catch (error) {
            log({ event: "switch_error", error: String(error) })
          }
        }
      })
      await ctx.session.hook("context", (event: any) => {
        if (String(event.model.providerID) === "modeltier") {
          log({ event: "marker_blocked", model: `${event.model.providerID}/${event.model.id}` })
          throw new Error("spike: modeltier model reached dispatch")
        }
      })
    }

    // Step B: which aisdk hooks fire for a modeltier model, and with what?
    for (const name of ["sdk", "language"] as const) {
      await ctx.aisdk.hook(name, (input: any) => {
        log({
          event: `aisdk_${name}`,
          provider: String(input.model.providerID),
          model: String(input.model.id),
          upstream: String(input.model.modelID),
          package: input.package ?? null,
          optionKeys: Object.keys(input.options ?? {}),
          hasSdk: input.sdk !== undefined,
        })
      }, { providerID: "modeltier" })
      await ctx.aisdk.hook(name, (input: any) => {
        log({ event: `aisdk_any_${name}`, provider: String(input.model.providerID) })
      })
    }
  },
}
