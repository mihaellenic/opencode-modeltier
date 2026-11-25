import { randomUUID } from "node:crypto"
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, parse } from "node:path"

export const MAX_CONFIG_BYTES = 128 * 1024
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function checkedParents(dir: string) {
  if (!isAbsolute(dir)) throw new Error("Configuration path must be absolute.")
  if (dir === parse(dir).root) return
  checkedParents(dirname(dir))
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error("Unsafe configuration directory.")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

function readSafe(path: string) {
  checkedParents(dirname(path))
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new Error("Cannot open configuration file safely.")
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CONFIG_BYTES)
      throw new Error("Configuration file is not a bounded, regular file.")
    const bytes = Buffer.alloc(stat.size + 1)
    let count = 0
    while (count < bytes.length) {
      const size = readSync(fd, bytes, count, bytes.length - count, null)
      if (!size) break
      count += size
    }
    if (count !== stat.size) throw new Error("Configuration file changed while reading.")
    return { text: decoder.decode(bytes.subarray(0, count)), mode: stat.mode & 0o777 }
  } finally {
    closeSync(fd)
  }
}

export const readConfig = (path: string) => readSafe(path)?.text

export type FileChange = { path: string; before: string | undefined; after: string }

export function applyFile({ path, before, after }: FileChange) {
  const previous = readSafe(path)
  if (previous?.text !== before) throw new Error("Configuration changed. Generate a new preview.")
  if (Buffer.byteLength(after) > MAX_CONFIG_BYTES) throw new Error("Configuration is too large.")
  const parent = dirname(path)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  checkedParents(parent)
  const temp = join(parent, `.modeltier-${randomUUID()}.tmp`)
  const fd = openSync(temp, "wx", previous?.mode ?? 0o600)
  let failure: unknown
  try {
    try {
      writeFileSync(fd, after, "utf8")
    } finally {
      closeSync(fd)
    }
    if (readSafe(path)?.text !== before)
      throw new Error("Configuration changed. Generate a new preview.")
    if (previous) renameSync(temp, path)
    else linkSync(temp, path) // No replacement if someone creates the target first.
  } catch (error) {
    failure = error
  }
  try {
    unlinkSync(temp)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") failure ??= error
  }
  if (failure) throw failure
}
