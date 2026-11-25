import { randomBytes } from "node:crypto"
import { applyFile, type FileChange } from "./files"
import type { Planner, Proposal } from "./plan"

const TTL = 5 * 60_000
const MAX_PREVIEW = 32_000
const escapeControls = (text: string) =>
  text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, (char) =>
    char === "\t" ? "\\t" : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )

export function fileDiff({ path, before, after }: FileChange) {
  const a = before?.split(/(?<=\n)/) ?? []
  const b = after.split(/(?<=\n)/)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (a.length - end > start && b.length - end > start && a.at(-1 - end) === b.at(-1 - end))
    end++
  const removed = a.slice(start, a.length - end)
  const added = b.slice(start, b.length - end)
  const marked = (lines: string[], prefix: string) =>
    lines.flatMap((line, i) => [
      prefix + escapeControls(line.replace(/\n$/, "")),
      ...(i === lines.length - 1 && !line.endsWith("\n") ? ["\\ No newline at end of file"] : []),
    ])
  return [
    `--- ${before === undefined ? "(new file)" : escapeControls(path)}`,
    `+++ ${escapeControls(path)}`,
    `@@ -${removed.length ? start + 1 : start},${removed.length} +${added.length ? start + 1 : start},${added.length} @@`,
    ...marked(removed, "-"),
    ...marked(added, "+"),
  ].join("\n")
}

export function createPreviews(plan: Planner, now = Date.now, write = applyFile) {
  const pending = new Map<
    string,
    { id: string; revision: number; expiry: number; proposal: Proposal; basis: string }
  >()
  // A racing request cannot replace a newer preview, even when the model answers out of order.
  let revision = 0
  let applying = false
  const expire = () => {
    for (const [owner, entry] of pending) if (now() >= entry.expiry) pending.delete(owner)
  }
  const begin = (owner: string) => {
    expire()
    pending.delete(owner)
    const change = ++revision
    if (pending.size >= 32)
      throw new Error("Too many active ModelTier previews. Try again shortly.")
    // An unfinished intent has no usable ID.
    pending.set(owner, {
      id: "",
      revision: change,
      expiry: now() + TTL,
      proposal: { scope: "project", edits: [] },
      basis: "",
    })
    return change
  }
  return {
    begin,
    async preview(owner: string, proposal: Proposal, change = begin(owner)) {
      const planned = await plan(proposal)
      expire()
      if (pending.get(owner)?.revision !== change)
        throw new Error("This request was superseded. Run /modeltier again.")
      const id = randomBytes(16).toString("hex")
      const text = [
        `Preview — ${proposal.scope} config. No files changed.`,
        ...planned.notes,
        "",
        ...planned.changes.flatMap((file) => [fileDiff(file), ""]),
        `Approve from the same view: /modeltier apply ${id}`,
        `Discard: /modeltier cancel ${id}`,
      ].join("\n")
      if (text.length > MAX_PREVIEW)
        throw new Error("Preview is too large. Split the request into smaller changes.")
      pending.set(owner, {
        id,
        revision: change,
        expiry: now() + TTL,
        proposal,
        basis: planned.basis,
      })
      return { id, text }
    },
    cancel(owner: string, id: string) {
      expire()
      return !!id && pending.get(owner)?.id === id && pending.delete(owner)
    },
    async apply(owner: string, id: string, signal?: AbortSignal) {
      expire()
      const entry = pending.get(owner)
      if (!id || !entry || entry.id !== id)
        throw new Error("No matching preview for this session or view. Generate a new preview.")
      if (applying) throw new Error("Another ModelTier change is being applied. Try again shortly.")
      pending.delete(owner)
      applying = true
      try {
        const current = await plan(entry.proposal).catch(() => undefined)
        if (!current || current.basis !== entry.basis)
          throw new Error("Configuration or model availability changed. Generate a new preview.")
        signal?.throwIfAborted()
        current.assertCurrent()
        const written: string[] = []
        for (const file of current.changes) {
          try {
            write(file)
            written.push(escapeControls(file.path))
          } catch {
            return { written, failed: escapeControls(file.path) }
          }
        }
        return { written }
      } finally {
        applying = false
      }
    },
  }
}
