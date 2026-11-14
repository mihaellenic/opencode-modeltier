// Reproduction (diagnosis only): registerMarkers against a host whose model transform callback
// runs AFTER transform() and reload() have resolved, which is what the real opencode v2.2.0 host
// does (measured with an isolated `opencode serve`: callbacks ran ~25ms after both promises
// resolved, and then again on later catalog updates). The fake host below models exactly that
// deferral and nothing else; the provider is active from the start so only lifecycle timing differs.
import { describe, expect, test } from "bun:test"
import type { Logger } from "../src/log"
import { registerMarkers } from "../src/overlay"

type Logged = { level: string; event: string }

function deferredModelHost(providers: Record<string, string[]>) {
  const callbacks = new Set<(editor: unknown) => void>()
  const registry = new Map<string, { id: string; providerID: string; name?: string }>()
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
  // Both transform and reload resolve before any callback runs; callbacks run on a later macrotask.
  const ctx = {
    model: {
      async transform(cb: (editor: unknown) => void) {
        callbacks.add(cb)
        setTimeout(runCallbacks, 0)
        return { dispose: async () => void callbacks.delete(cb) }
      },
      async reload() {
        setTimeout(runCallbacks, 0)
      },
    },
  }
  return { ctx: ctx as unknown as { model: never }, registry }
}

function logs() {
  const out: Logged[] = []
  const logger: Logger = (level, event) => out.push({ level, event })
  return { out, logger }
}

describe("marker registration against a host that defers callbacks (repro)", () => {
  test("after await registerMarkers the marker index is already populated", async () => {
    const { logger } = logs()
    const host = deferredModelHost({ a: ["m"] })
    const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
    // registerMarkers' documented contract: await it before relying on index().
    expect(reg.index().get("a/tier-fast")).toBe("fast")
    await reg.dispose()
  })

  test("a successful registration never reports marker_registration_not_applied", async () => {
    const { out, logger } = logs()
    const host = deferredModelHost({ a: ["m"] })
    const reg = await registerMarkers(host.ctx as never, { fast: ["a/x"] }, { logger })
    // Let the host deliver its deferred callback, as it does in a real start.
    await new Promise((r) => setTimeout(r, 5))
    // The marker IS registered by the deferred callback; the warning is a false alarm produced by
    // checking `ran` before the host has had a chance to call back.
    expect(host.registry.has("a/tier-fast")).toBe(true)
    expect(out.map((l) => l.event)).not.toContain("marker_registration_not_applied")
    await reg.dispose()
  })
})
