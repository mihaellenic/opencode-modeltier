import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Rpc } from "@opencode/plugin/rpc"
import { installGate6Tool } from "./tool"

const rpcID = "modeltier-gate6-sessions"
const markerPrefix = "tier-"
const models = ["model-a", "model-b", "model-c"]
const logPath = process.env.MODELTIER_HOOK_LOG
const tiersPath = process.env.MODELTIER_GATE6_TIERS

type TierMap = Record<string, string[]>

type Binding = {
  sessionID: string
  mode: "tier" | "fixed"
  source: string
  tier?: string
  pool?: string[]
  selected?: string
  model?: string
  attempted?: string[]
  recoveryModel?: string
  recoveryTierSnapshot?: string[]
  previousTier?: string
  previousPool?: string[]
  reason?: string
  createdAt: number
  updatedAt: number
}

function log(entry: Record<string, unknown>) {
  if (!logPath) return
  appendFileSync(logPath, JSON.stringify({ at: Date.now(), ...entry }) + "\n")
}

function loadTiers(): TierMap {
  if (!tiersPath || !existsSync(tiersPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(tiersPath, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: TierMap = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value) && value.length > 0) out[key] = value.map(String)
    }
    return out
  } catch (error) {
    log({ event: "tiers_read_error", error: String(error) })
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

function ref(modelID: string) {
  return { providerID: "fake", id: modelID }
}

function markerTier(modelID: string | undefined) {
  return modelID && modelID.startsWith(markerPrefix)
    ? modelID.slice(markerPrefix.length)
    : undefined
}

function bindingModel(binding: Binding | undefined) {
  if (!binding) return undefined
  return binding.mode === "tier" ? binding.selected : binding.model
}

function bindingKey(sessionID: string) {
  return `binding:${sessionID}`
}

function managedKey(sessionID: string) {
  return `managed:${sessionID}`
}

async function getBinding(ctx: any, sessionID: string): Promise<Binding | undefined> {
  const value = await ctx.storage.get(bindingKey(sessionID))
  return value && typeof value === "object" ? (value as Binding) : undefined
}

async function setBinding(ctx: any, binding: Binding) {
  binding.updatedAt = Date.now()
  await ctx.storage.set(bindingKey(binding.sessionID), binding as never)
}

let sequence = 0

function chooseMember(pool: string[]) {
  const requested = process.env.MODELTIER_GATE6_PICK
  if (requested && pool.includes(requested)) return requested
  const seed = Number(process.env.MODELTIER_GATE6_SEED ?? "0") >>> 0
  const index = (seed + sequence++) % pool.length
  return pool[index]
}

const definition = Rpc.define({
  id: rpcID,
  methods: {
    binding: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: {
          present: { type: "boolean" },
          binding: { type: "object" },
        },
        required: ["present", "binding"],
      },
    },
    dump: {
      input: {
        type: "object",
        properties: {},
      },
      output: {
        type: "object",
        properties: {
          entries: { type: "array", items: { type: "object" } },
        },
        required: ["entries"],
      },
    },
    corrupt: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
  },
  events: {},
})

async function applyOverlay(editor: any, directory: string, phase: "setup" | "post-config") {
  for (const item of editor.list()) {
    const definition = parseAgent(directory, String(item.id))
    if (!definition?.tier) continue
    const effective = ref(`${markerPrefix}${definition.tier}`)
    log({
      event: "agent_overlay",
      phase,
      agent: item.id,
      tier: definition.tier,
      before: item.model ?? null,
      effective,
    })
    item.model = effective
  }
}

export default {
  id: "modeltier-gate6",
  async setup(ctx) {
    const directory = ctx.location.directory

    await ctx.model.transform((editor: any) => {
      for (const tier of Object.keys(loadTiers())) {
        editor.update("fake", `${markerPrefix}${tier}`, (model: any) => {
          model.name = `${markerPrefix}${tier}`
        })
      }
    })

    await installGate6Tool(ctx, { log })

    await ctx.rpc.register(definition, {
      binding: async (input: any) => {
        const sessionID = String(input?.sessionID ?? "")
        const binding = await getBinding(ctx, sessionID)
        return { present: Boolean(binding), binding: binding ?? {} }
      },
      dump: async () => {
        const scan = await ctx.storage.scan({ prefix: "binding:", limit: 1000 })
        return { entries: scan.entries ?? [] }
      },
      corrupt: async (input: any) => {
        const sessionID = String(input?.sessionID ?? "")
        await ctx.storage.remove(bindingKey(sessionID))
        log({ event: "binding_corrupted", sessionID })
        return { ok: true }
      },
    })

    for (const kind of ["compaction", "title", "generate"] as const) {
      await ctx.session.hook(kind, async (event: any) => {
        const modelID = String(event.model?.id ?? "")
        const binding = await getBinding(ctx, event.sessionID)
        const expected = bindingModel(binding)
        log({
          event: "auxiliary",
          kind,
          sessionID: event.sessionID,
          model: modelID,
          bindingMode: binding?.mode ?? null,
          bindingModel: expected ?? null,
        })
        if (modelID.startsWith(markerPrefix)) {
          log({
            event: "auxiliary_marker_blocked",
            kind,
            sessionID: event.sessionID,
            model: modelID,
            bindingModel: expected ?? null,
          })
          throw new Error(
            `ModelTier: ${kind} selected unresolved tier marker ${modelID}; the stored binding ${expected ?? "is absent"} was not applied`,
          )
        }
        if (expected && modelID !== expected) {
          log({
            event: "auxiliary_model_mismatch",
            kind,
            sessionID: event.sessionID,
            model: modelID,
            bindingModel: expected,
          })
        }
      })
    }

    await ctx.session.hook("prompt", async (event: any) => {
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const sessionModel = String(session?.model?.id ?? "")
      const text = String(event.prompt?.text ?? "")
      const managed = Boolean(await ctx.storage.get(managedKey(event.sessionID)))
      let binding = await getBinding(ctx, event.sessionID)
      const tierName = markerTier(sessionModel)

      log({
        event: "prompt_enter",
        sessionID: event.sessionID,
        messageID: event.messageID,
        agent: session?.agent ?? null,
        text,
        model: sessionModel || null,
        markerTier: tierName ?? null,
        managed,
        bindingMode: binding?.mode ?? null,
      })

      if (!sessionModel) {
        const definition = parseAgent(
          directory,
          String(session?.agent ?? "worker"),
        )
        const agentTier = definition?.tier
        const pool = agentTier ? loadTiers()[agentTier] : undefined
        if (binding) {
          const expected = bindingModel(binding)
          if (!expected) {
            log({
              event: "binding_missing_diagnosed",
              sessionID: event.sessionID,
              model: "",
              reason: "stored-binding-has-no-concrete-model",
            })
            throw new Error(
              "ModelTier: the managed session binding is corrupt; refusing to reconstruct or reroll it",
            )
          }
          await ctx.storage.set(managedKey(event.sessionID), true)
          await ctx.session.switchModel({
            sessionID: event.sessionID,
            model: ref(expected) as never,
          })
          log({
            event: "binding_restored",
            sessionID: event.sessionID,
            tier: binding.tier ?? null,
            pool: binding.pool ?? null,
            selected: expected,
            recoveryModel: binding.recoveryModel ?? expected,
            recoveryTierSnapshot: binding.recoveryTierSnapshot ?? binding.pool ?? null,
            mode: binding.mode,
          })
          return
        }
        if (!managed && pool && pool.length > 0) {
          const selected = chooseMember(pool)
          const created: Binding = {
            sessionID: event.sessionID,
            mode: "tier",
            source: "agent-tier",
            tier: agentTier,
            pool: [...pool],
            selected,
            attempted: [selected],
            recoveryModel: selected,
            recoveryTierSnapshot: [...pool],
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }
          await setBinding(ctx, created)
          await ctx.storage.set(managedKey(event.sessionID), true)
          await ctx.session.switchModel({
            sessionID: event.sessionID,
            model: ref(selected) as never,
          })
          log({
            event: "binding_created",
            sessionID: event.sessionID,
            tier: agentTier ?? null,
            pool: created.pool,
            selected,
            recoveryModel: selected,
            recoveryTierSnapshot: created.recoveryTierSnapshot,
            source: created.source,
          })
          return
        }
        log({
          event: "prompt_no_model",
          sessionID: event.sessionID,
          agent: session?.agent ?? null,
          agentTier: agentTier ?? null,
        })
        return
      }

      if (sessionModel.startsWith(markerPrefix)) {
        if (binding) {
          const expected = bindingModel(binding)
          if (!expected) {
            log({
              event: "binding_missing_diagnosed",
              sessionID: event.sessionID,
              model: sessionModel,
              reason: "stored-binding-has-no-concrete-model",
            })
            throw new Error(
              "ModelTier: the managed session binding is corrupt; refusing to reconstruct or reroll it",
            )
          }
          if (binding.mode === "tier" && !(binding.pool ?? []).includes(expected)) {
            log({
              event: "binding_missing_diagnosed",
              sessionID: event.sessionID,
              model: sessionModel,
              reason: "selected-model-not-in-pool",
            })
            throw new Error(
              "ModelTier: the stored pool no longer contains the selected model; refusing to reconstruct it",
            )
          }
          await ctx.storage.set(managedKey(event.sessionID), true)
          await ctx.session.switchModel({
            sessionID: event.sessionID,
            model: ref(expected) as never,
          })
          log({
            event: "binding_restored",
            sessionID: event.sessionID,
            tier: binding.tier ?? null,
            pool: binding.pool ?? null,
            selected: expected,
            recoveryModel: binding.recoveryModel ?? expected,
            recoveryTierSnapshot: binding.recoveryTierSnapshot ?? binding.pool ?? null,
            mode: binding.mode,
          })
          return
        }
        if (managed) {
          log({
            event: "binding_missing_diagnosed",
            sessionID: event.sessionID,
            model: sessionModel,
            reason: "managed-session-without-binding",
          })
          throw new Error(
            "ModelTier: this managed session has no stored binding; refusing to reconstruct or reroll it. Start a new session or choose a concrete model explicitly.",
          )
        }
        const pool = loadTiers()[tierName ?? ""]
        if (!pool || pool.length === 0) {
          log({
            event: "marker_unknown",
            sessionID: event.sessionID,
            model: sessionModel,
            tier: tierName ?? null,
          })
          throw new Error(
            `ModelTier: marker tier ${tierName ?? "(empty)"} has no configured pool`,
          )
        }
        const selected = chooseMember(pool)
        const created: Binding = {
          sessionID: event.sessionID,
          mode: "tier",
          source: "marker",
          tier: tierName,
          pool: [...pool],
          selected,
          attempted: [selected],
          recoveryModel: selected,
          recoveryTierSnapshot: [...pool],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        // Persist the intended selection before switching the session model.
        await setBinding(ctx, created)
        await ctx.storage.set(managedKey(event.sessionID), true)
        await ctx.session.switchModel({
          sessionID: event.sessionID,
          model: ref(selected) as never,
        })
        log({
          event: "binding_created",
          sessionID: event.sessionID,
          tier: tierName,
          pool: created.pool,
          selected,
          recoveryModel: selected,
          recoveryTierSnapshot: created.recoveryTierSnapshot,
        })
        return
      }

      if (!binding) {
        if (managed) {
          log({
            event: "binding_missing_diagnosed",
            sessionID: event.sessionID,
            model: sessionModel,
            reason: "managed-session-binding-removed",
          })
          throw new Error(
            "ModelTier: this managed session has no stored binding; refusing to adopt or reconstruct it",
          )
        }
        const adopted: Binding = {
          sessionID: event.sessionID,
          mode: "fixed",
          source: "adopted-unbound",
          model: sessionModel,
          recoveryModel: sessionModel,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        await setBinding(ctx, adopted)
        await ctx.storage.set(managedKey(event.sessionID), true)
        log({
          event: "binding_adopted",
          sessionID: event.sessionID,
          model: sessionModel,
          source: adopted.source,
        })
        return
      }

      const expected = bindingModel(binding)
      if (binding.mode === "tier") {
        if (expected !== sessionModel) {
          const fixed: Binding = {
            ...binding,
            mode: "fixed",
            model: sessionModel,
            recoveryModel: sessionModel,
            previousTier: binding.tier,
            previousPool: binding.pool,
            reason: "manual-override",
          }
          await setBinding(ctx, fixed)
          log({
            event: "binding_fixed",
            sessionID: event.sessionID,
            model: sessionModel,
            previousTier: binding.tier ?? null,
            previousPool: binding.pool ?? null,
            reason: "manual-override",
          })
          return
        }
        await ctx.storage.set(managedKey(event.sessionID), true)
        log({
          event: "binding_continuation",
          sessionID: event.sessionID,
          model: expected,
          mode: "tier",
        })
        return
      }

      if (binding.mode === "fixed" && expected !== sessionModel) {
        const fixed: Binding = {
          ...binding,
          model: sessionModel,
          recoveryModel: sessionModel,
          reason: "manual-update",
        }
        await setBinding(ctx, fixed)
        log({
          event: "binding_fixed",
          sessionID: event.sessionID,
          model: sessionModel,
          reason: "manual-update",
        })
        return
      }
      await ctx.storage.set(managedKey(event.sessionID), true)
      log({
        event: "binding_continuation",
        sessionID: event.sessionID,
        model: expected ?? sessionModel,
        mode: binding.mode,
      })
    })

    await ctx.session.hook("retry", async (event: any) => {
      const binding = await getBinding(ctx, event.sessionID)
      if (!binding || binding.mode !== "tier") {
        log({
          event: "retry_unmanaged",
          sessionID: event.sessionID,
          model: String(event.model?.id ?? ""),
          mode: binding?.mode ?? null,
        })
        return
      }
      const failed = String(event.model?.id ?? "")
      const attempted = new Set(binding.attempted ?? [])
      if (failed) attempted.add(failed)
      const next = (binding.pool ?? []).find((member) => !attempted.has(member))
      if (!next) {
        binding.attempted = [...attempted]
        await setBinding(ctx, binding)
        event.decision = { retry: false }
        log({
          event: "fallback_exhausted",
          sessionID: event.sessionID,
          pool: binding.pool ?? [],
          attempted: [...attempted],
        })
        return
      }
      attempted.add(next)
      binding.attempted = [...attempted]
      binding.selected = next
      binding.recoveryModel = next
      await setBinding(ctx, binding)
      await ctx.session.switchModel({
        sessionID: event.sessionID,
        model: ref(next) as never,
      })
      event.decision = { retry: true, delay: 0 }
      log({
        event: "fallback_selected",
        sessionID: event.sessionID,
        from: failed || null,
        model: next,
        attempted: [...attempted],
        error: String(event.error?.message ?? event.error ?? ""),
        attempt: event.attempt,
      })
    })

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
      rpc: rpcID,
      tiers: loadTiers(),
      models,
      tiersPath: tiersPath ?? null,
    })

    return async () => {
      controller.abort()
      await registration.dispose()
      log({ event: "plugin_dispose" })
    }
  },
}
