import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { installGate4StepTool } from "./tool"

const markerPrefix = "tier-"
const logPath = process.env.MODELTIER_HOOK_LOG
const controlDir = process.env.MODELTIER_GATE4_CONTROL

type PoolState = {
  pool: string[]
  order: string[]
  attempted: Set<string>
  current?: string
}

function log(entry: Record<string, unknown>) {
  if (logPath)
    appendFileSync(
      logPath,
      JSON.stringify({ at: Date.now(), ...entry }) + "\n",
    )
}

function markerTier(modelID: string) {
  return modelID.startsWith(markerPrefix)
    ? modelID.slice(markerPrefix.length)
    : undefined
}

function ref(modelID: string) {
  return { providerID: "fake", id: modelID }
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
  }
}

function applyOverlay(editor: any, directory: string, phase: "setup" | "post-config") {
  for (const item of editor.list()) {
    const definition = parseAgent(directory, String(item.id))
    if (!definition?.tier) continue
    const effective = ref(`${markerPrefix}${definition.tier}`)
    log({
      event: "agent_overlay",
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

function configuredPool() {
  const raw = process.env.MODELTIER_GATE4_POOL
  if (!raw) return ["model-a"]
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed) || parsed.length === 0)
    throw new Error("ModelTier: MODELTIER_GATE4_POOL must be a nonempty array")
  return parsed.map(String)
}

function configuredOrder(pool: string[]) {
  const raw = process.env.MODELTIER_GATE4_ORDER
  if (raw) {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed))
      throw new Error("ModelTier: MODELTIER_GATE4_ORDER must be an array")
    return parsed.map(String)
  }
  // Controlled randomness: a reproducible shuffle derived from the configured
  // seed. The gate supplies an explicit order to prove exhaustion boundaries;
  // production behaviour is still a uniform shuffle of the configured pool.
  let seed = Number(process.env.MODELTIER_GATE4_SEED ?? "4242") >>> 0
  const next = () => {
    seed = (1664525 * seed + 1013904223) >>> 0
    return seed
  }
  const order = [...pool]
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = next() % (index + 1)
    const value = order[index]
    order[index] = order[swap]
    order[swap] = value
  }
  return order
}

async function registryIDs(ctx: any) {
  const result = await ctx.model.list()
  const models = Array.isArray(result) ? result : result?.data
  if (!Array.isArray(models))
    throw new Error("ModelTier: ctx.model.list returned no model array")
  return models.map((model: any) => String(model.id))
}

async function removeRegistryModels(ctx: any, ids: string[]) {
  await ctx.model.transform((editor: any) => {
    for (const id of ids) editor.remove("fake", id)
  })
  await ctx.model.reload()
  log({
    event: "registry_removed",
    requested: ids,
    registry: await registryIDs(ctx),
  })
}

export default {
  id: "modeltier-gate4",
  async setup(ctx) {
    const directory = ctx.location.directory
    const sessions = new Map<string, PoolState>()
    const pool = configuredPool()
    const order = configuredOrder(pool)

    await ctx.model.transform((editor: any) => {
      editor.update("fake", `${markerPrefix}standard`, (model: any) => {
        model.name = `${markerPrefix}standard`
      })
    })

    await installGate4StepTool(ctx, { log, controlDir })

    await ctx.session.hook("title", (event) => {
      event.result = "Gate 4"
    })

    await ctx.session.hook("prompt", async (event) => {
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const model = session.model ?? null
      const modelID = String(model?.id ?? "")
      log({
        event: "prompt_enter",
        sessionID: event.sessionID,
        model: modelID || null,
        agent: session.agent ?? null,
        directory: directory ?? null,
      })
      const definition = parseAgent(directory, String(session.agent ?? "gate4"))
      const tier = markerTier(modelID) ?? definition?.tier
      if (tier !== "standard") {
        log({
          event: "prompt_preserve_native",
          sessionID: event.sessionID,
          model: modelID || null,
          agent: session.agent ?? null,
          agentTier: definition?.tier ?? null,
        })
        return
      }
      if (sessions.has(event.sessionID)) {
        log({
          event: "prompt_continuation",
          sessionID: event.sessionID,
          model: sessions.get(event.sessionID)?.current ?? null,
        })
        return
      }
      const registry = await registryIDs(ctx)
      const available = new Set(registry)
      const first = order.find((member) => available.has(member))
      if (!first) {
        log({
          event: "exhausted_before_dispatch",
          sessionID: event.sessionID,
          pool: [...pool],
          registry,
        })
        throw new Error(
          "ModelTier: saved tier pool has no available member before dispatch",
        )
      }
      const state: PoolState = {
        pool: [...pool],
        order: [...order],
        attempted: new Set([first]),
        current: first,
      }
      sessions.set(event.sessionID, state)
      log({
        event: "pool_saved",
        sessionID: event.sessionID,
        tier: "standard",
        pool: state.pool,
        order: state.order,
        registry,
        first,
        mechanism: "test fixture; pool from MODELTIER_GATE4_POOL",
      })
      await ctx.session.switchModel({
        sessionID: event.sessionID,
        model: ref(first),
      })
      log({
        event: "selected",
        sessionID: event.sessionID,
        model: first,
        reason: "initial-tier-selection",
      })
    })

    await ctx.session.hook("retry", async (event) => {
      const state = sessions.get(event.sessionID)
      if (!state) {
        log({
          event: "retry_ignored",
          sessionID: event.sessionID,
          model: event.model,
          attempt: event.attempt,
        })
        return
      }
      const failed = String((event.model as any)?.id ?? "")
      if (failed && !failed.startsWith(markerPrefix)) state.attempted.add(failed)
      log({
        event: "retry_observed",
        sessionID: event.sessionID,
        model: failed || null,
        attempt: event.attempt,
        error: String((event.error as any)?.message ?? event.error ?? ""),
        attempted: [...state.attempted],
      })
      const registry = await registryIDs(ctx)
      const available = new Set(registry)
      const next = state.order.find(
        (member) => !state.attempted.has(member) && available.has(member),
      )
      if (!next) {
        event.decision = { retry: false }
        log({
          event: "exhausted",
          sessionID: event.sessionID,
          pool: state.pool,
          attempted: [...state.attempted],
          registry,
          decision: "retry:false",
        })
        return
      }
      state.attempted.add(next)
      state.current = next
      await ctx.session.switchModel({
        sessionID: event.sessionID,
        model: ref(next),
      })
      event.decision = { retry: true, delay: 0 }
      log({
        event: "fallback_selected",
        sessionID: event.sessionID,
        from: failed || null,
        model: next,
        attempted: [...state.attempted],
        registry,
      })
    })

    let timer: ReturnType<typeof setInterval> | undefined
    if (controlDir) {
      mkdirSync(controlDir, { recursive: true })
      timer = setInterval(() => {
        void (async () => {
          try {
            const reloadFile = join(controlDir, "reload")
            if (existsSync(reloadFile)) {
              unlinkSync(reloadFile)
              // Explicit supported reload. A fake /v1/models mutation is not
              // assumed to reach this statically configured provider registry.
              await ctx.model.reload()
              await ctx.provider.reload()
              log({
                event: "catalog_reload",
                mechanism: "ctx.model.reload+ctx.provider.reload",
                registry: await registryIDs(ctx),
              })
            }
            const removeFile = join(controlDir, "remove-models")
            if (existsSync(removeFile)) {
              const ids = JSON.parse(readFileSync(removeFile, "utf8"))
              unlinkSync(removeFile)
              await removeRegistryModels(ctx, ids.map(String))
            }
          } catch (error) {
            log({ event: "control_error", error: String(error) })
          }
        })()
      }, 50)
    }

    let registration = await ctx.agent.transform((editor: any) =>
      applyOverlay(editor, directory, "setup"),
    )
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: controller.signal,
        })) {
          if (event.type !== "agent.updated") continue
          const post = await ctx.agent.transform((editor: any) =>
            applyOverlay(editor, directory, "post-config"),
          )
          log({ event: "agent_overlay_registered", phase: "post-config" })
          await registration.dispose()
          registration = post
          break
        }
      } catch (error) {
        if (!controller.signal.aborted)
          log({ event: "agent_overlay_listener_error", error: String(error) })
      }
    })()

    log({
      event: "ready",
      pool,
      order,
      seeded: process.env.MODELTIER_GATE4_ORDER === undefined,
      controlDir: Boolean(controlDir),
    })

    return async () => {
      controller.abort()
      await registration.dispose()
      if (timer !== undefined) clearInterval(timer)
    }
  },
}
