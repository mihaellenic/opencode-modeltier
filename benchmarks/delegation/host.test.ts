import { expect, test } from "bun:test"
import { type ArmHandle, collectTree } from "./host"
import { measureArm } from "./measurement"

const tok = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
const call = (id: string, child: string) => ({
  type: "tool",
  id,
  name: "subagent",
  state: { status: "completed", input: { agent: "coder" }, metadata: { sessionID: child } },
})
const asst = (id: string, content: unknown[] = []) => ({
  id,
  type: "assistant",
  agent: "build",
  model: { id: "m", providerID: "p" },
  content,
  tokens: tok,
  time: { completed: 1 },
})

test("collectTree links recursive children to their parent so measurement attributes them", async () => {
  const parents: Record<string, string[]> = { r: ["c1", "c2"], c1: ["g1"] }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url)
      const parentID = u.searchParams.get("parentID")
      if (u.pathname === "/api/session" && parentID)
        return Response.json({
          data: (parents[parentID] ?? []).map((id) => ({ id, parentID, agent: "coder" })),
          cursor: { next: null },
        })
      const m = u.pathname.match(/^\/api\/session\/([^/]+)(\/message)?$/)
      if (!m) return new Response("no", { status: 404 })
      if (m[2]) {
        const content = m[1] === "r" ? [call("t1", "c1"), call("t2", "c2")] : []
        return Response.json({ data: [asst(`${m[1]}-m`, content)], cursor: { next: null } })
      }
      return Response.json({ data: { id: m[1], agent: m[1] === "r" ? "build" : "coder" } })
    },
  })
  try {
    const h = { url: `http://127.0.0.1:${server.port}`, auth: "x" } as ArmHandle
    const tree = await collectTree(h, "r")
    expect(Object.fromEntries(tree.map((s) => [s.id, s.parentID]))).toEqual({
      r: undefined,
      c1: "r",
      g1: "c1",
      c2: "r",
    })
    const m = measureArm("r", tree)
    expect(m.problems).toEqual([])
    expect(m.calls.executed).toBe(2)
    expect(m.descendants.length).toBe(3)
  } finally {
    server.stop(true)
  }
})
