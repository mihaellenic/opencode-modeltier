import { appendFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"

export type LogLevel = "info" | "warn" | "error"
export type Logger = (level: LogLevel, event: string, data?: Record<string, unknown>) => void

export function defaultLogPath(env: NodeJS.ProcessEnv, home: string): string {
  const base = env.XDG_STATE_HOME ? env.XDG_STATE_HOME : join(home, ".local", "state")
  return join(base, "opencode", "modeltier.log")
}

export function createLogger(path: string | undefined): Logger {
  if (!path) return noopLogger
  return (level, event, data) => {
    try {
      const line = JSON.stringify({ at: new Date().toISOString(), level, event, ...data })
      mkdirSync(dirname(path), { recursive: true })
      appendFileSync(path, `${line}\n`)
    } catch {
      // logging must never break the plugin
    }
  }
}

export const noopLogger: Logger = () => {}
