import { stripVTControlCharacters } from "node:util"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { batch, createEffect, createSignal, onCleanup, untrack } from "solid-js"
import {
  type DashboardOutput,
  type DashboardScope,
  ModelCountsRpc,
  parseDashboard,
} from "./dashboard-rpc"
import {
  buildDashboardView,
  type DashboardRow,
  type DashboardState,
  nextScope,
} from "./dashboard-view"
import { registerManagementPage } from "./management/tui"
import type { TierCount } from "./route-counts"
import { parseTierCounts, RouteCountsRpc } from "./route-counts-rpc"

const POLL_MS = 2_000
const RPC_TIMEOUT_MS = 3_000
const DASHBOARD_RPC_TIMEOUT_MS = 8_000

type Route = ReturnType<Plugin.Context["ui"]["router"]["current"]>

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

export type DashboardAction = "scope" | "refresh" | "close"

export const dashboardKeys: Record<string, DashboardAction> = {
  g: "scope",
  r: "refresh",
  q: "close",
  escape: "close",
}

// Pure transition for a page key: next scope, and whether the page refetches or closes.
export function applyDashboardAction(action: DashboardAction, scope: DashboardScope) {
  if (action === "scope") return { scope: nextScope(scope), refetch: true, close: false }
  if (action === "refresh") return { scope, refetch: true, close: false }
  return { scope, refetch: false, close: true }
}

const DASHBOARD_HINT = "g scope · r refresh · q/esc close"

async function readDashboard(
  ctx: Plugin.Context,
  scope: DashboardScope,
  route: Route | undefined,
  signal: AbortSignal,
): Promise<DashboardOutput | undefined> {
  try {
    const sessionID = route?.type === "session" ? route.sessionID : undefined
    const location =
      (sessionID ? ctx.data.session.get(sessionID)?.location : undefined) ??
      ctx.location ??
      ctx.data.location.default()
    const output = await ctx.client.rpc(ModelCountsRpc).counts({ scope }, { location, signal })
    if (signal.aborted) return
    return parseDashboard(output)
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

    let returnRoute: Route | undefined
    const onDashboard = () => {
      const route = ctx.ui.router.current()
      return route.type === "plugin" && route.name === "modeltier"
    }
    const close = () => ctx.ui.router.navigate(returnRoute ?? { type: "home" })
    const [scope, setScope] = createSignal<DashboardScope>("global")
    const [refresh, setRefresh] = createSignal(0)
    const page = () => {
      const [state, setState] = createSignal<DashboardState>({ kind: "loading" })
      createEffect(() => {
        const current = scope()
        refresh()
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        setState({ kind: "loading" })
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(DASHBOARD_RPC_TIMEOUT_MS),
        ])
        void untrack(async () => {
          const output = await readDashboard(ctx, current, returnRoute, signal)
          if (controller.signal.aborted) return
          setState(output ? { kind: "ready", output } : { kind: "unavailable" })
        })
      })

      // Keys live with the page: the host drops the layer when the page unmounts.
      ctx.keymap.layer(() => ({
        commands: Object.keys(dashboardKeys).map((key) => ({
          title: `modeltier ${key}`,
          ...pageKey(key),
        })),
      }))

      const line = (children: string, tone: "base" | "muted" = "base") => text(children, tone)
      const row = ({ label, count }: DashboardRow) =>
        jsx("box", {
          flexDirection: "row",
          gap: 1,
          children: [text(label), text(String(count), "base", 0)],
        })
      return jsx("box", {
        flexDirection: "column",
        get children() {
          const view = buildDashboardView(state(), scope())
          const head = [line("/modeltier-stats [read-only]"), line(view.scopeLabel, "muted")]
          const foot = [line(view.disclaimer, "muted"), line(DASHBOARD_HINT, "muted")]
          if (view.kind !== "ready") return [...head, line(view.message, "muted"), ...foot]
          const body = view.tiers.flatMap(({ tier, rows }) => [line(tier), ...rows.map(row)])
          const stray = view.unconfigured.length
            ? [line("Unconfigured", "muted"), ...view.unconfigured.map(row)]
            : []
          return [
            ...head,
            ...(view.note ? [line(view.note, "muted")] : []),
            line("Times selected", "muted"),
            ...body,
            ...stray,
            ...foot,
          ]
        },
      })
    }

    const pageKey = (key: string) => ({
      bind: key,
      run: () => {
        const next = applyDashboardAction(dashboardKeys[key], untrack(scope))
        if (next.close) return close()
        batch(() => {
          setScope(next.scope)
          setRefresh((n) => n + 1)
        })
      },
    })

    const unregisterSlot = ctx.ui.slot({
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

        const heading = jsx("box", {
          flexDirection: "row",
          gap: 1,
          children: [text("ModelTier", "base", 0), text("· current session", "muted")],
        })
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
    // Hosts that reject the dashboard setup must not take the sidebar down with them.
    let releaseDashboard = () => {}
    try {
      const unregisterPage = ctx.ui.router.register({ name: "modeltier", render: page })
      // The command lives in an app-level slot so it is registered under the host's keymap provider.
      const unregisterApp = ctx.ui.slot({
        append: "app",
        render() {
          ctx.keymap.layer(() => ({
            mode: "global",
            commands: [
              {
                id: "modeltier.dashboard",
                title: "ModelTier dashboard",
                palette: true,
                slash: { name: "modeltier-stats" },
                run: () => {
                  // current() is live on some hosts and mutates on navigate, so keep a copy
                  if (!onDashboard()) returnRoute = { ...ctx.ui.router.current() }
                  setScope("global")
                  ctx.ui.router.navigate({ type: "plugin", name: "modeltier" })
                },
              },
            ],
          }))
          return null
        },
      })
      releaseDashboard = () => {
        unregisterApp()
        unregisterPage()
      }
    } catch {}
    let releaseManagement = () => {}
    try {
      releaseManagement = registerManagementPage(ctx)
    } catch {}
    return () => {
      unregisterSlot()
      releaseDashboard()
      releaseManagement()
    }
  },
})
