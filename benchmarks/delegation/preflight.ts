// Preflight: arm lifecycle without any model call. Opt-in, local only.
import {
  childrenOf,
  collectTree,
  createSession,
  messagesOf,
  startArm,
  stopArm,
  waitSettled,
} from "./host"
import { measureArm } from "./measurement"

const agent = process.argv[2] ?? "build"
const h = await startArm({
  agent,
  model: "preflight/none",
  rules: [{ action: "subagent", resource: "*", effect: "deny" }],
  agents: {},
})
try {
  const rootID = await createSession(h, agent)
  const agents = await (
    await fetch(`${h.url}/api/agent`, { headers: { authorization: h.auth } })
  ).json()
  const ids = ((agents.data ?? agents) as { id: string }[]).map((a) => a.id)
  console.log(`session=${rootID} agent listed=${ids.includes(agent)}`)
  console.log(
    `messages=${(await messagesOf(h, rootID)).length} children=${(await childrenOf(h, rootID)).length}`,
  )
  const settled = await waitSettled(h, rootID, 5_000)
  const tree = await collectTree(h, rootID)
  const m = measureArm(rootID, tree)
  console.log(
    `settled=${settled.settled} tree=${tree.length} problems=${JSON.stringify(m.problems)}`,
  )
  console.log("preflight OK")
} finally {
  await stopArm(h)
}
