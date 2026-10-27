import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

type Options = {
  log: (entry: Record<string, unknown>) => void
  controlDir?: string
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
    if (signal.aborted)
      throw new Error("ModelTier: gate 4 tool step interrupted")
    if (Date.now() > deadline)
      throw new Error("ModelTier: gate 4 tool step was not released")
    await delay(50)
  }
}

export async function installGate4StepTool(ctx: any, options: Options) {
  await ctx.tool.transform((editor: any) => {
    editor.add({
      name: "gate4_step",
      description: "Gate 4 between-steps catalog-loss probe",
      input: {
        type: "object",
        properties: {
          pause: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { released: { type: "boolean" } },
        required: ["released"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (
        input: { pause?: string },
        context: { sessionID: string; signal: AbortSignal },
      ) => {
        const token = String(input?.pause ?? "")
        options.log({
          event: "tool_execute",
          tool: "gate4_step",
          token,
          sessionID: context.sessionID,
        })
        await waitForRelease(token, context.signal, options.controlDir)
        options.log({
          event: "tool_released",
          tool: "gate4_step",
          token,
          sessionID: context.sessionID,
        })
        return {
          output: { released: true },
          content: "gate4_step released after one side effect",
        }
      },
    })
  })
  options.log({ event: "tool_registered", tool: "gate4_step" })
}
