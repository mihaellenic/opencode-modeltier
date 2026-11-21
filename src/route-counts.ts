import { constants } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { MAX_TIER_NAME, MAX_TIERS, type TierCount } from "./route-counts-rpc"

export type { TierCount }
export { MAX_TIER_NAME, MAX_TIERS }

export type RouteCountCursor = {
  device: number
  inode: number
  readonly sessionIDs: ReadonlySet<string>
  offset: number
  signature: string
  readonly counts: readonly TierCount[]
}

const chunkSize = 64 * 1024
const maxRecordBytes = 1024 * 1024

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("Route count read aborted")
    error.name = "AbortError"
    throw error
  }
}

export async function readRouteCounts(
  path: string,
  scope: string | ReadonlySet<string>,
  previous?: RouteCountCursor,
  signal?: AbortSignal,
): Promise<RouteCountCursor | undefined> {
  checkAbort(signal)
  const sessionIDs = typeof scope === "string" ? new Set([scope]) : new Set(scope)
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }

  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error(`Not a regular file: ${path}`)
    const sameFile =
      previous &&
      previous.sessionIDs.size === sessionIDs.size &&
      [...sessionIDs].every((id) => previous.sessionIDs.has(id)) &&
      previous.device === info.dev &&
      previous.inode === info.ino &&
      info.size >= previous.offset
    const signatureLength = Math.min(64, previous?.offset ?? 0)
    const signatureBuffer = Buffer.alloc(signatureLength)
    if (sameFile && signatureLength > 0) {
      await handle.read(signatureBuffer, 0, signatureLength, previous.offset - signatureLength)
    }
    const reusable =
      sameFile &&
      (signatureLength === 0 || signatureBuffer.toString("base64") === previous.signature)
    const counts = new Map<string, number>()
    if (reusable) for (const item of previous.counts) counts.set(item.tier, item.count)
    let offset = reusable ? previous.offset : 0
    let completeOffset = offset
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
        throw new Error("Route count record exceeds maximum size")
      }
      while (true) {
        const newline = pending.indexOf(0x0a)
        if (newline === -1) break
        const lineBytes = pending.subarray(0, newline)
        if (lineBytes.length > maxRecordBytes)
          throw new Error("Route count record exceeds maximum size")
        const line = lineBytes.toString("utf8")
        pending = pending.slice(newline + 1)
        completeOffset += newline + 1
        let value: unknown
        try {
          value = JSON.parse(line)
        } catch {
          continue
        }
        if (value && typeof value === "object") {
          const event = value as Record<string, unknown>
          if (
            typeof event.sessionID === "string" &&
            sessionIDs.has(event.sessionID) &&
            event.level === "info" &&
            (event.event === "selection" || event.event === "fallback") &&
            typeof event.tier === "string"
          ) {
            if (!event.tier.length || event.tier.length > MAX_TIER_NAME) {
              throw new Error("Route count tier name exceeds maximum size")
            }
            if (!counts.has(event.tier) && counts.size >= MAX_TIERS) {
              throw new Error("Route count tier limit exceeded")
            }
            counts.set(event.tier, (counts.get(event.tier) ?? 0) + 1)
          }
        }
      }
    }
    checkAbort(signal)
    const endInfo = await handle.stat()
    if (endInfo.dev !== info.dev || endInfo.ino !== info.ino || endInfo.size < info.size) {
      throw new Error("Route count log changed during read")
    }
    if (pending.length > maxRecordBytes) throw new Error("Route count record exceeds maximum size")
    const tailLength = Math.min(64, completeOffset)
    const tail = Buffer.alloc(tailLength)
    if (tailLength) await handle.read(tail, 0, tailLength, completeOffset - tailLength)
    return {
      device: info.dev,
      inode: info.ino,
      sessionIDs,
      offset: completeOffset,
      signature: tail.toString("base64"),
      counts: [...counts]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([tier, count]) => ({ tier, count })),
    }
  } finally {
    await handle.close()
  }
}

type CountsResult = { counts: TierCount[] }
type ResolveScope = (
  sessionID: string,
  signal?: AbortSignal,
) => Promise<ReadonlySet<string> | undefined>

const CACHE_SESSIONS = 4
const MAX_READS = 2

// Small per-session LRU of cursors with a cap on concurrent reads. A session already being read,
// or a full read pool, answers `undefined` (unavailable) instead of queueing, so pending work is
// bounded. A failed or aborted read drops that session's cursor. Nothing about the log or the
// exception escapes.
export function createRouteCounts(path: string, resolveScope?: ResolveScope) {
  const cursors = new Map<string, RouteCountCursor>()
  const reading = new Set<string>()

  return async (sessionID: string, signal?: AbortSignal): Promise<CountsResult | undefined> => {
    if (reading.has(sessionID) || reading.size >= MAX_READS || signal?.aborted) return undefined
    reading.add(sessionID)
    try {
      const scope = resolveScope ? await resolveScope(sessionID, signal) : sessionID
      if (!scope) {
        cursors.delete(sessionID)
        return undefined
      }
      const next = await readRouteCounts(path, scope, cursors.get(sessionID), signal)
      if (signal?.aborted) {
        cursors.delete(sessionID)
        return undefined
      }
      if (next) {
        cursors.delete(sessionID)
        cursors.set(sessionID, next)
        while (cursors.size > CACHE_SESSIONS) cursors.delete(cursors.keys().next().value as string)
      } else {
        cursors.delete(sessionID)
      }
      return { counts: (next?.counts ?? []).map((c) => ({ ...c })) }
    } catch {
      cursors.delete(sessionID)
      return undefined
    } finally {
      reading.delete(sessionID)
    }
  }
}
