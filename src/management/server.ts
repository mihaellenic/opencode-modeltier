import type { Plugin } from "@opencode/plugin"
import { catalogEntries } from "../marker"
import { createManagementCommand } from "./command"
import { createManagementContext, type Locations } from "./context"
import { createPlanner } from "./plan"
import { createPreviews } from "./previews"
import { ManagementRpc } from "./rpc"

export function registerManagement(ctx: Plugin.Context, dirs: Locations) {
  const deps = {
    ...dirs,
    listAgents: async () => (await ctx.agent.list()).data.map(({ id }) => String(id)),
    listModels: async () =>
      (await ctx.model.list()).data
        .filter(({ enabled }) => enabled !== false)
        .flatMap(catalogEntries),
  }
  const execute = createManagementCommand({
    load: createManagementContext(deps),
    previews: createPreviews(createPlanner(deps)),
    generate: async (selected, prompt, signal) => {
      try {
        const model = (await ctx.model.list()).data.find(
          (m) => m.enabled !== false && `${m.providerID}/${m.id}` === selected,
        )
        if (!model) throw new Error("model unavailable")
        return (
          await ctx.generate.text(
            { model: { providerID: model.providerID, id: model.id }, prompt },
            { signal },
          )
        ).text
      } catch {
        throw new Error("The selected model could not interpret this request. No files changed.")
      }
    },
  })
  return ctx.rpc.register(ManagementRpc, {
    async invoke(input, { signal }) {
      try {
        const call = input as {
          view?: unknown
          sessionID?: unknown
          text?: unknown
          model?: unknown
        }
        if (
          typeof call?.view !== "string" ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(call.view) ||
          typeof call.text !== "string" ||
          call.text.length > 8192
        )
          return { text: "Invalid ModelTier view." }
        if (call.sessionID !== undefined) {
          if (typeof call.sessionID !== "string" || call.sessionID.length > 128)
            return { text: "Invalid ModelTier session." }
          const active = await ctx.session.get({ sessionID: call.sessionID }, { signal })
          if (active?.location.directory !== ctx.location.directory)
            return { text: "ModelTier session location has changed." }
        }
        const owner = JSON.stringify([call.view, call.sessionID ?? null])
        const model = typeof call.model === "string" ? call.model : undefined
        return { text: await execute({ owner, text: call.text, model }, signal) }
      } catch (error) {
        // Avoid leaking filesystem error paths, provider data, or stack traces into the UI.
        const message =
          error instanceof Error && !("code" in error) && error.name === "Error"
            ? error.message
            : "ModelTier could not complete this operation."
        return { text: message }
      }
    },
  })
}
