import { stripVTControlCharacters } from "node:util"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createEffect, createSignal, onCleanup, untrack } from "solid-js"
import type { TierCount } from "./route-counts"
import { parseTierCounts, RouteCountsRpc } from "./route-counts-rpc"

const POLL_MS = 2_000
const RPC_TIMEOUT_MS = 3_000

export function formatTierLabel(tier: string): string {
  return (
    stripVTControlCharacters(tier)
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, "")
      .trim() || "(unnamed tier)"
  )
}

type Result = { sessionID: string; counts: TierCount[] | undefined }

async function readCounts(ctx: Plugin.Context, sessionID: string, signal: AbortSignal) {
  try {
    const location =
      ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default()
    const output = await ctx.client.rpc(RouteCountsRpc).counts({ sessionID }, { location, signal })
    if (signal.aborted) return
    if (!output || typeof output !== "object" || !("counts" in output)) return
    if (!Array.isArray(output.counts)) return
    const counts = parseTierCounts(output)
    return counts.length === output.counts.length ? counts : undefined
  } catch {
    return undefined
  }
}

export default Plugin.define({
  id: "modeltier.tui",
  setup(ctx) {
    const text = (children: string, tone: "base" | "muted" = "base", flexShrink = 1) =>
      jsx("text", {
        get fg() {
          return ctx.theme.text[tone]
        },
        wrapMode: "none",
        truncate: true,
        flexShrink,
        children,
      })

    return ctx.ui.slot({
      append: "sidebar.content",
      render(input) {
        const [result, setResult] = createSignal<Result>()

        createEffect(() => {
          const sessionID = input.sessionID
          const controller = new AbortController()
          let timer: ReturnType<typeof setTimeout> | undefined
          const current = () => !controller.signal.aborted && input.sessionID === sessionID
          onCleanup(() => {
            controller.abort()
            clearTimeout(timer)
          })
          setResult(undefined)

          const poll = async () => {
            if (!current()) return
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(RPC_TIMEOUT_MS)])
            const counts = await readCounts(ctx, sessionID, signal)
            if (!current()) return
            setResult({ sessionID, counts })
            timer = setTimeout(poll, POLL_MS)
          }
          void untrack(poll)
        })

        const heading = text("ModelTier · current session")
        return jsx("box", {
          flexDirection: "column",
          get children() {
            const value = result()
            if (value?.sessionID !== input.sessionID) return [heading, text("Loading…", "muted")]
            if (!value.counts) return [heading, text("Routing counts unavailable", "muted")]
            const rows = value.counts.map(({ tier, count }) =>
              jsx("box", {
                flexDirection: "row",
                gap: 1,
                children: [text(formatTierLabel(tier)), text(String(count), "base", 0)],
              }),
            )
            return [heading, ...(rows.length ? rows : [text("No routing yet", "muted")])]
          },
        })
      },
    })
  },
})
