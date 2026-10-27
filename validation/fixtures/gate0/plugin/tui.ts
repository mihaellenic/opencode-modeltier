import { Plugin } from "@opencode/plugin/tui"
import { appendFileSync } from "node:fs"

const logPath = process.env.MODELTIER_TUI_LOG

function log(entry: unknown) {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\n")
}

export default Plugin.define({
  id: "modeltier-gate0-tui",
  setup(ctx) {
    log({ event: "setup" })
    ctx.keymap.layer(() => ({
      mode: "base",
      priority: 10,
      commands: [
        {
          id: "input.submit",
          title: "ModelTier Gate 0 preflight",
          run: async () => {
            log({ event: "intercept" })
            const choice = await ctx.ui.dialog.select({
              title: "ModelTier Gate 0 preflight",
              options: [{ title: "Continue original prompt", value: "continue" }],
            })
            log({ event: "choice", choice: choice ?? null })
            if (choice) ctx.keymap.dispatch("prompt.submit")
          },
        },
      ],
    }))
  },
})
