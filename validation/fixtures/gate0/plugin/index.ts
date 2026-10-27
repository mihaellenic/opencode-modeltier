import { appendFileSync } from "node:fs"

const logPath = process.env.MODELTIER_HOOK_LOG

function log(entry: unknown) {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\n")
}

export default {
  id: "modeltier-gate0",
  async setup(ctx) {
    await ctx.session.hook("title", (event) => {
      event.result = "ModelTier Gate 0"
    })

    await ctx.session.hook("prompt", async (event) => {
      const session = await ctx.session.get({ sessionID: event.sessionID })
      log({
        event: "prompt",
        text: event.prompt.text,
        observedModel: session.model ?? null,
      })
      if (event.prompt.text.includes("GATE0 IMPLICIT")) {
        await ctx.session.switchModel({
          sessionID: event.sessionID,
          model: { providerID: "fake", id: "model-b" },
        })
      } else if (event.prompt.text.includes("GATE0 RETRY")) {
        await ctx.session.switchModel({
          sessionID: event.sessionID,
          model: { providerID: "fake", id: "model-a" },
        })
      }
    })

    await ctx.session.hook("retry", async (event) => {
      log({
        event: "retry",
        model: event.model,
        status: event.error.status ?? null,
        attempt: event.attempt,
      })
      if (event.error.status === 429 && event.model.id === "model-a") {
        await ctx.session.switchModel({
          sessionID: event.sessionID,
          model: { providerID: "fake", id: "model-b" },
        })
        event.decision = { retry: true, delay: 0 }
      }
    })
  },
}
