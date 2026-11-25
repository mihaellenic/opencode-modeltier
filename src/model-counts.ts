import { constants } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"

export type ModelCount = { tier: string; model: string; count: number }
export type ModelCounts = { counts: ModelCount[] }

export const MAX_LOGGED_SESSIONS = 1024
export const MAX_PAIRS = 1024
export const MAX_NAME = 256

const chunkSize = 64 * 1024
const maxRecordBytes = 1024 * 1024

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("Model count read aborted")
    error.name = "AbortError"
    throw error
  }
}

function parseLine(line: string): Record<string, unknown> | undefined {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!value || typeof value !== "object") return undefined
  return value as Record<string, unknown>
}

// attribution: info `selection` -> (tier, model); info `fallback` -> (tier, to); other events ignored
function eventPair(event: Record<string, unknown>): { tier: string; model: string } | undefined {
  if (event.level !== "info") return undefined
  const model =
    event.event === "selection" ? event.model : event.event === "fallback" ? event.to : undefined
  if (typeof event.tier !== "string" || typeof model !== "string") return undefined
  if (
    !event.tier.length ||
    event.tier.length > MAX_NAME ||
    !model.length ||
    model.length > MAX_NAME
  )
    throw new Error("Model count name exceeds maximum size")
  return { tier: event.tier, model }
}

function compareCodePoints(a: string, b: string): number {
  const left = [...a]
  const right = [...b]
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const difference = (left[index].codePointAt(0) ?? 0) - (right[index].codePointAt(0) ?? 0)
    if (difference !== 0) return difference
  }
  return left.length - right.length
}

// Same streaming shape as the sidebar reader: fixed chunks, one record per newline, abort between
// chunks, identity re-stat at the end and a partial trailing line left unread.
async function streamLines(
  path: string,
  onLine: (line: string) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  checkAbort(signal)
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }

  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error(`Not a regular file: ${path}`)
    let offset = 0
    let pending = Buffer.alloc(0)
    const buffer = Buffer.alloc(chunkSize)
    while (offset < info.size) {
      checkAbort(signal)
      const length = Math.min(buffer.length, info.size - offset)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      if (bytesRead === 0) break
      offset += bytesRead
      pending = Buffer.concat([pending, buffer.subarray(0, bytesRead)])
      if (pending.length > maxRecordBytes && pending.indexOf(0x0a) === -1) {
        throw new Error("Model count record exceeds maximum size")
      }
      while (true) {
        const newline = pending.indexOf(0x0a)
        if (newline === -1) break
        const lineBytes = pending.subarray(0, newline)
        if (lineBytes.length > maxRecordBytes)
          throw new Error("Model count record exceeds maximum size")
        const line = lineBytes.toString("utf8")
        pending = pending.slice(newline + 1)
        onLine(line)
      }
    }
    checkAbort(signal)
    const endInfo = await handle.stat()
    if (endInfo.dev !== info.dev || endInfo.ino !== info.ino || endInfo.size < info.size) {
      throw new Error("Model count log changed during read")
    }
    if (pending.length > maxRecordBytes) throw new Error("Model count record exceeds maximum size")
    return true
  } finally {
    await handle.close()
  }
}

export async function readModelCounts(
  path: string,
  scope: "all" | ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<ModelCounts | undefined> {
  const sessionIDs = scope === "all" ? undefined : new Set(scope)
  const counts = new Map<string, Map<string, number>>()
  let pairs = 0
  const found = await streamLines(
    path,
    (line) => {
      const event = parseLine(line)
      if (!event) return
      if (sessionIDs && (typeof event.sessionID !== "string" || !sessionIDs.has(event.sessionID)))
        return
      const pair = eventPair(event)
      if (!pair) return
      let models = counts.get(pair.tier)
      if (!models) {
        models = new Map<string, number>()
        counts.set(pair.tier, models)
      }
      if (!models.has(pair.model)) {
        if (pairs >= MAX_PAIRS) throw new Error("Model count pair limit exceeded")
        pairs += 1
      }
      models.set(pair.model, (models.get(pair.model) ?? 0) + 1)
    },
    signal,
  )
  if (!found) return undefined
  const output: ModelCount[] = []
  for (const [tier, models] of counts) {
    for (const [model, count] of models) output.push({ tier, model, count })
  }
  output.sort((a, b) => compareCodePoints(a.tier, b.tier) || compareCodePoints(a.model, b.model))
  return { counts: output }
}

export async function listLoggedSessions(
  path: string,
  signal?: AbortSignal,
): Promise<ReadonlySet<string> | undefined> {
  const sessions = new Set<string>()
  const found = await streamLines(
    path,
    (line) => {
      const event = parseLine(line)
      if (!event) return
      if (!eventPair(event)) return
      if (typeof event.sessionID !== "string") return
      if (!sessions.has(event.sessionID)) {
        if (sessions.size >= MAX_LOGGED_SESSIONS)
          throw new Error("Model count session limit exceeded")
        sessions.add(event.sessionID)
      }
    },
    signal,
  )
  if (!found) return undefined
  return sessions
}
