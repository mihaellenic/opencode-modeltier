import { appendFileSync } from "node:fs"
import { Plugin } from "@opencode/plugin/tui"

const rpcID = "modeltier-gate5-recovery"
const clientID = process.env.MODELTIER_GATE5_CLIENT ?? "tui-unknown"
const sessionID = process.env.MODELTIER_GATE5_SESSION ?? ""
const logPath = process.env.MODELTIER_GATE5_TUI_LOG
const missFirst = process.env.MODELTIER_GATE5_MISS_FIRST === "1"
const baseURL = process.env.MODELTIER_GATE5_BASE_URL ?? ""
const password = process.env.MODELTIER_GATE5_PASSWORD ?? ""
const location = process.env.MODELTIER_GATE5_LOCATION ?? ""

function log(entry: Record<string, unknown>) {
  if (!logPath) return
  appendFileSync(logPath, JSON.stringify({ at: Date.now(), ...entry }) + "\n")
}

function authorization() {
  return "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
}

async function rpc(method: string, input: Record<string, unknown>) {
  if (!baseURL) throw new Error("MODELTIER_GATE5_BASE_URL is unset")
  const query = new URLSearchParams({ "location[directory]": location })
  const response = await fetch(`${baseURL}/api/rpc/${rpcID}/${method}?${query}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: authorization(),
    },
    body: JSON.stringify({ input }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`RPC ${method} returned HTTP ${response.status}: ${text}`)
  const value = text ? JSON.parse(text) : {}
  return value.output ?? value.data ?? value
}

export default Plugin.define({
  id: "modeltier-gate5-tui",
  setup(ctx) {
    let ready = false
    let stopped = false
    let polling = false
    let dialogOpen = false
    let missedOnce = false
    let submitPending = false
    let active: any = null
    const seen = new Set<string>()

    async function register() {
      if (stopped) return
      try {
        const response = await rpc("prepare", {
          clientID,
          sessionID,
          headless: false,
          submitting: false,
        })
        ready = response?.ok === true
        log({ event: "client_ready", clientID, sessionID, response })
        if (!ready) setTimeout(register, 500)
      } catch (error) {
        log({ event: "prepare_error", clientID, error: String(error) })
        setTimeout(register, 500)
      }
    }

    function focusedSession() {
      try {
        const route = ctx.ui.router.current()
        return route.type === "session" ? route.sessionID : null
      } catch {
        return null
      }
    }

    async function poll() {
      if (!ready || stopped || polling) return
      polling = true
      try {
        const response = await rpc("pending", { clientID, sessionID })
        const requests = Array.isArray(response?.requests) ? response.requests : []
        if (dialogOpen || active) return
        const req = requests[0]
        if (!req) return
        if (missFirst && !missedOnce) {
          missedOnce = true
          log({
            event: "pending_poll_ignored",
            requestID: req.requestID,
            clientID,
            sessionID,
            notice: req.notice ?? null,
          })
          return
        }
        if (seen.has(req.requestID)) return
        seen.add(req.requestID)
        const notice = req.notice ?? {}
        const message =
          notice.message ??
          `Agent ${req.agent} references undefined or empty modelTier ${JSON.stringify(req.tier)}. Choose a tier or concrete model; the original request stays pending.`
        active = { req, notice, message }
        log({
          event: "notice",
          requestID: req.requestID,
          agent: notice.agent ?? req.agent,
          tier: notice.tier ?? req.tier,
          message,
          originSessionID: req.originSessionID,
          focusedSessionID: focusedSession(),
          kind: req.kind,
          hint: "Ctrl+G opens the tier/model chooser",
        })
        try {
          ctx.ui.toast.show({
            title: "ModelTier recovery",
            message: `${message} Press Ctrl+G to choose.`,
            duration: 20000,
            sessionID: req.originSessionID,
          })
        } catch (error) {
          log({ event: "toast_error", requestID: req.requestID, error: String(error) })
        }
        log({
          event: "chooser_available",
          requestID: req.requestID,
          clientID,
          originSessionID: req.originSessionID,
          focusedSessionID: focusedSession(),
        })
      } catch (error) {
        log({ event: "poll_error", clientID, error: String(error) })
      } finally {
        polling = false
      }
    }

    async function openChooser() {
      if (stopped) return
      if (dialogOpen) {
        log({ event: "chooser_rejected", reason: "dialog-open", clientID })
        return
      }
      if (!active) {
        log({ event: "chooser_rejected", reason: "no-pending", clientID })
        return
      }
      const { req, notice, message } = active
      const dialogOptions = Array.isArray(req.options)
        ? req.options.map((option: any) => ({
            title: String(option.title),
            value: option,
            description:
              typeof option.description === "string" ? option.description : undefined,
            category: option.kind === "tier" ? "Tiers" : "Models",
          }))
        : []
      dialogOpen = true
      log({
        event: "dialog_open",
        requestID: req.requestID,
        clientID,
        originSessionID: req.originSessionID,
        focusedSessionID: focusedSession(),
        kind: req.kind,
        notice,
        options: dialogOptions.map((option: any) => option.title),
      })
      let selected: any
      try {
        selected = await ctx.ui.dialog.select({
          title: "ModelTier recovery",
          placeholder: message,
          options: dialogOptions,
          size: "large",
        })
      } catch (error) {
        log({ event: "dialog_error", requestID: req.requestID, error: String(error) })
      }
      log({
        event: "dialog_closed",
        requestID: req.requestID,
        choice: selected ?? null,
      })
      try {
        if (selected) {
          const applied = await rpc("choose", {
            clientID,
            requestID: req.requestID,
            choice: selected,
          })
          log({
            event: "choose_applied",
            requestID: req.requestID,
            choice: selected,
            response: applied,
          })
          active = null
        } else {
          const cancelled = await rpc("cancel", {
            clientID,
            requestID: req.requestID,
            reason: "escape",
          })
          log({
            event: "cancel_applied",
            requestID: req.requestID,
            reason: "escape",
            response: cancelled,
          })
          active = null
        }
      } catch (error) {
        log({
          event: "dialog_failure",
          requestID: req.requestID,
          error: String(error),
        })
      } finally {
        dialogOpen = false
      }
    }

    log({ event: "setup", clientID, sessionID, missFirst })
    void register()
    setInterval(() => {
      if (submitPending) {
        submitPending = false
        log({ event: "native_submit_dispatch", clientID, sessionID })
        ctx.keymap.dispatch("prompt.submit")
        log({ event: "native_submit_dispatched", clientID, sessionID })
        return
      }
      void poll()
    }, 250)

    ctx.keymap.layer(() => ({
      mode: "base",
      priority: 10,
      commands: [
        {
          id: "input.submit",
          title: "ModelTier recovery submit",
          run: () => {
            log({ event: "submit_seen", clientID, sessionID })
            submitPending = true
          },
        },
        {
          id: "modeltier.gate5.open",
          title: "Open ModelTier recovery chooser",
          bind: "ctrl+g",
          run: () => {
            void openChooser()
          },
        },
      ],
    }))
  },
})
