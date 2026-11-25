import type { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createSignal, onCleanup } from "solid-js"
import { ManagementRpc } from "./rpc"

const routeName = "modeltier-management"

function argumentsFrom(input?: string) {
  // Some host composer paths pass the full slash text. Others pass only arguments.
  return (input ?? "").replace(/^\/modeltier(?=\s|$)\s*/, "")
}

export function registerManagementPage(ctx: Plugin.Context) {
  const view = crypto.randomUUID()
  let returnRoute: ReturnType<Plugin.Context["ui"]["router"]["current"]> = { type: "home" }
  const unregisterPage = ctx.ui.router.register({
    name: routeName,
    render({ data }) {
      const [result, setResult] = createSignal("Loading ModelTier…")
      const controller = new AbortController()
      const sessionID = returnRoute.type === "session" ? returnRoute.sessionID : undefined
      const location =
        (sessionID ? ctx.data.session.get(sessionID)?.location : undefined) ??
        ctx.location ??
        ctx.data.location.default()
      onCleanup(() => controller.abort())
      ctx.keymap.layer(() => ({
        commands: ["q", "escape"].map((bind) => ({
          title: "Close ModelTier",
          bind,
          run: () => ctx.ui.router.navigate(returnRoute),
        })),
      }))
      const text = typeof data?.text === "string" ? data.text : ""
      const model = typeof data?.model === "string" ? data.model : undefined
      const apply = /^apply [0-9a-f]{32}$/.test(text.trim())
      if (text.length > 8192) setResult("Request is too long. Split it into smaller changes.")
      else
        void ctx.client
          .rpc(ManagementRpc)
          .invoke({ view, sessionID, text, model }, { location, signal: controller.signal })
          .then((raw) => {
            const output = raw as { text?: unknown } | undefined
            if (!controller.signal.aborted)
              setResult(
                typeof output?.text === "string"
                  ? output.text
                  : "ModelTier management unavailable.",
              )
          })
          .catch(() => {
            if (!controller.signal.aborted)
              setResult(
                apply
                  ? "Apply result unavailable. Check the config before retrying."
                  : "ModelTier management unavailable.",
              )
          })
      return jsx("box", {
        flexDirection: "column",
        flexGrow: 1,
        children: [
          jsx("text", { children: "/modeltier · q/esc back · scroll to read" }),
          jsx("scrollbox", {
            flexGrow: 1,
            focused: true,
            get children() {
              return jsx("text", { children: result(), wrapMode: "char" })
            },
          }),
        ],
      })
    },
  })
  try {
    const unregisterApp = ctx.ui.slot({
      append: "app",
      render() {
        ctx.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "modeltier.manage",
              title: "Manage ModelTier configuration",
              palette: true,
              slash: { name: "modeltier", arguments: true },
              run(input) {
                const route = ctx.ui.router.current()
                if (route.type === "plugin" && route.name === routeName) return
                returnRoute = { ...route }
                const text = argumentsFrom(input)
                const selected = text.trim() ? ctx.ui.model.current() : undefined
                const model = selected && `${selected.providerID}/${selected.modelID}`
                ctx.ui.router.navigate({ type: "plugin", name: routeName, data: { text, model } })
              },
            },
          ],
        }))
        return null
      },
    })
    return () => {
      unregisterApp()
      unregisterPage()
    }
  } catch (error) {
    unregisterPage()
    throw error
  }
}
