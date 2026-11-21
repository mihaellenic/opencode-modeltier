// Regression: registerMarkers against each host lifecycle the installed plugin types allow
// (Transform<T> = (cb: (input: T) => void) => Promise<Registration> says nothing about when the
// callback runs). The "catalog read" variant is the real opencode v2.3.x behaviour, measured
// with an isolated `opencode serve`: ctx.provider.transform() and reload() never ran the
// callback, the first catalog read (ctx.provider.list()) did, within ~5ms. registerMarkers
// therefore probes list() itself once transform+reload did not apply. The fake hosts model
// exactly that and nothing else; the seeded provider is a normal active provider so only
// lifecycle timing differs.
import { describe, expect, test } from "bun:test"
import type { Logger } from "../src/log"
import { registerMarkers } from "../src/overlay"

type Logged = { level: string; event: string }

// when: "registration"  = the callback runs synchronously inside transform();
//       "reload"        = it runs only when the host re-evaluates (ctx.provider.reload());
//       "catalog-read"  = it runs only when the catalog is read (ctx.provider.list()), the
//                         opencode v2.3.x behaviour;
//       "never"         = nothing registerMarkers can call ever runs it.
function providerHost(o: {
  providers?: Record<string, { name?: string; models?: string[] }>
  when: "registration" | "reload" | "catalog-read" | "never"
}) {
  const callbacks = new Set<(editor: unknown) => void>()
  const registry = new Map<
    string,
    {
      provider: { id: string; name: string }
      models: Map<string, { id: string; providerID: string }>
    }
  >()
  for (const [id, seed] of Object.entries(o.providers ?? {}))
    registry.set(id, {
      provider: { id, name: seed.name ?? id },
      models: new Map((seed.models ?? []).map((m) => [m, { id: m, providerID: id }])),
    })
  let reloads = 0
  let lists = 0
  const runCallbacks = () => {
    const editor = {
      list: () => [...registry.values()],
      get: (id: string) => registry.get(id),
      add({ info, models }: { info: { id: string; name: string }; models: { modelID: string }[] }) {
        registry.set(info.id, {
          provider: info,
          models: new Map(models.map((m) => [m.modelID, { id: m.modelID, providerID: info.id }])),
        })
      },
      remove: (id: string) => void registry.delete(id),
    }
    for (const cb of [...callbacks]) cb(editor)
  }
  const ctx = {
    provider: {
      async transform(cb: (editor: unknown) => void) {
        callbacks.add(cb)
        if (o.when === "registration") runCallbacks()
        return { dispose: async () => void callbacks.delete(cb) }
      },
      async reload() {
        reloads++
        if (o.when === "reload") runCallbacks()
      },
      async list() {
        lists++
        if (o.when === "catalog-read") runCallbacks()
        return { data: [] }
      },
    },
  }
  return {
    ctx: ctx as unknown as { provider: never },
    registry,
    reloads: () => reloads,
    lists: () => lists,
  }
}

function logs() {
  const out: Logged[] = []
  const logger: Logger = (level, event) => out.push({ level, event })
  return { out, logger }
}
const events = (out: Logged[]) => out.map((l) => l.event)

describe("marker registration against each host callback lifecycle", () => {
  test("after await registerMarkers the marker index is already populated", async () => {
    for (const when of ["registration", "reload", "catalog-read"] as const) {
      const { logger } = logs()
      const host = providerHost({ providers: { a: { models: ["m"] } }, when })
      const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
      // registerMarkers' documented contract: await it before relying on index().
      expect(reg.index().get("modeltier/fast")).toBe("fast")
      expect(host.registry.get("modeltier")?.models.has("fast")).toBe(true)
      await reg.dispose()
    }
  })

  test("a successful registration never reports marker_registration_not_applied", async () => {
    for (const when of ["registration", "reload", "catalog-read"] as const) {
      const { out, logger } = logs()
      const host = providerHost({ when })
      const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
      expect(events(out)).not.toContain("marker_registration_not_applied")
      await reg.dispose()
    }
  })

  test("registration does not stall waiting for a callback it can trigger itself", async () => {
    const { logger } = logs()
    const host = providerHost({ providers: { a: { models: ["m"] } }, when: "catalog-read" })
    const started = Date.now()
    const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
    expect(Date.now() - started).toBeLessThan(500)
    expect(host.reloads()).toBe(1) // transform did not apply, so registerMarkers reloaded...
    expect(host.lists()).toBe(1) // ...then read the catalog itself, which ran the callback
    await reg.dispose()
  })

  test("a host that never runs the callback still reports it as not applied", async () => {
    const { out, logger } = logs()
    const host = providerHost({ providers: { a: { models: ["m"] } }, when: "never" })
    const started = Date.now()
    const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
    expect(Date.now() - started).toBeLessThan(500)
    expect(host.reloads()).toBe(1)
    expect(host.lists()).toBe(1)
    expect(events(out)).toContain("marker_registration_not_applied")
    expect(reg.index().size).toBe(0)
    await reg.dispose()
  })
})
