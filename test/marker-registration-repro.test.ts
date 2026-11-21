// Regression: registerMarkers against a host whose model transform callback runs ONLY when the
// catalog is read (ctx.model.list()), which is what opencode v2.3.0 does (measured with an
// isolated `opencode serve`: transform() and reload() never ran the callback; the first
// catalog read did, within ~5ms). The fake host below models exactly that and nothing else; the
// provider is active from the start so only lifecycle timing differs.
import { describe, expect, test } from "bun:test"
import type { Logger } from "../src/log"
import { registerMarkers } from "../src/overlay"

type Logged = { level: string; event: string }

function listOnlyModelHost(providers: Record<string, string[]>) {
  const callbacks = new Set<(editor: unknown) => void>()
  const registry = new Map<string, { id: string; providerID: string; name?: string }>()
  let lists = 0
  const runCallbacks = () => {
    registry.clear()
    for (const [p, ids] of Object.entries(providers))
      for (const id of ids) registry.set(`${p}/${id}`, { id, providerID: p })
    const editor = {
      list: (p?: string) =>
        [...registry.values()].filter((m) => p === undefined || m.providerID === p),
      get: (p: string, id: string) => registry.get(`${p}/${id}`),
      update(p: string, id: string, up: (m: { name?: string }) => void) {
        if (!(p in providers)) return // "cannot create an unavailable provider"
        const m = registry.get(`${p}/${id}`) ?? { id, providerID: p }
        up(m)
        registry.set(`${p}/${id}`, m)
      },
    }
    for (const cb of [...callbacks]) cb(editor)
  }
  const ctx = {
    model: {
      async transform(cb: (editor: unknown) => void) {
        callbacks.add(cb)
        return { dispose: async () => void callbacks.delete(cb) }
      },
      async reload() {},
      async list() {
        lists++
        runCallbacks()
        return { data: [] }
      },
    },
  }
  return { ctx: ctx as unknown as { model: never }, registry, lists: () => lists }
}

function logs() {
  const out: Logged[] = []
  const logger: Logger = (level, event) => out.push({ level, event })
  return { out, logger }
}

describe("marker registration against a host that runs callbacks only on catalog reads", () => {
  test("after await registerMarkers the marker index is already populated", async () => {
    const { logger } = logs()
    const host = listOnlyModelHost({ a: ["m"] })
    const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
    // registerMarkers' documented contract: await it before relying on index().
    expect(reg.index().get("a/tier-fast")).toBe("fast")
    expect(host.registry.has("a/tier-fast")).toBe(true)
    await reg.dispose()
  })

  test("a successful registration never reports marker_registration_not_applied", async () => {
    const { out, logger } = logs()
    const host = listOnlyModelHost({ a: ["m"] })
    const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
    expect(out.map((l) => l.event)).not.toContain("marker_registration_not_applied")
    await reg.dispose()
  })

  test("registration does not stall waiting for a callback it can trigger itself", async () => {
    const { logger } = logs()
    const host = listOnlyModelHost({ a: ["m"] })
    const started = Date.now()
    const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
    expect(Date.now() - started).toBeLessThan(500)
    expect(host.lists()).toBe(1)
    await reg.dispose()
  })

  test("a host that never runs the callback still reports it as not applied", async () => {
    const { out, logger } = logs()
    const ctx = {
      model: {
        transform: async () => ({ dispose: async () => {} }),
        reload: async () => {},
        list: async () => ({ data: [] }),
      },
    }
    const reg = await registerMarkers(ctx as never, { fast: ["a/x"] }, { logger })
    expect(out.map((l) => l.event)).toContain("marker_registration_not_applied")
    await reg.dispose()
  })
})
