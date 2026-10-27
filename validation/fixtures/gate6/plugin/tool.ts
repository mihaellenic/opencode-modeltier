import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

type Options = {
  log: (entry: Record<string, unknown>) => void
}

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

async function waitForRelease(
  token: string,
  signal: AbortSignal,
  controlDir: string | undefined,
) {
  if (!controlDir) return
  const release = join(controlDir, `release-${token}`)
  const waiting = join(controlDir, `tool-waiting-${token}`)
  writeFileSync(waiting, JSON.stringify({ token, at: Date.now() }) + "\n")
  const deadline = Date.now() + 30_000
  while (!existsSync(release)) {
    if (signal.aborted) throw new Error("ModelTier: gate 6 tool step interrupted")
    if (Date.now() > deadline)
      throw new Error("ModelTier: gate 6 tool step was not released")
    await delay(50)
  }
}

export async function installGate6Tool(ctx: any, options: Options) {
  await ctx.tool.transform((editor: any) => {
    editor.add({
      name: "gate6_side_effect",
      description: "Gate 6 once-only completed tool side effect probe",
      input: {
        type: "object",
        properties: {
          token: { type: "string" },
        },
        required: ["token"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { recorded: { type: "boolean" } },
        required: ["recorded"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (
        input: { token?: string },
        context: { sessionID: string; signal: AbortSignal },
      ) => {
        const token = String(input?.token ?? "")
        const sideEffectPath = process.env.MODELTIER_GATE6_SIDE_EFFECT
        if (sideEffectPath) {
          appendFileSync(
            sideEffectPath,
            JSON.stringify({
              token,
              sessionID: context.sessionID,
              at: Date.now(),
            }) + "\n",
          )
        }
        options.log({
          event: "tool_side_effect",
          tool: "gate6_side_effect",
          token,
          sessionID: context.sessionID,
        })
        await waitForRelease(
          token,
          context.signal,
          process.env.MODELTIER_GATE6_CONTROL,
        )
        options.log({
          event: "tool_released",
          tool: "gate6_side_effect",
          token,
          sessionID: context.sessionID,
        })
        return {
          output: { recorded: true },
          content: "gate6_side_effect recorded one side effect",
        }
      },
    })
  })
  options.log({ event: "tool_registered", tool: "gate6_side_effect" })
}
