// Verifies the npm tarball contents: only the built bundles, root entrypoints, and the
// metadata npm always includes. Run after `bun run build`.
export const ALLOWED_PACK_FILES = [
  "dist/server.js",
  "dist/tui.js",
  "server.js",
  "tui.js",
  "README.md",
  "LICENSE",
  "package.json",
] as const

const REQUIRED = ["server.js", "tui.js", "README.md", "LICENSE", "package.json"]

/** Returns a list of problems (empty when the file list is acceptable). */
export function checkPackFiles(files: string[], o: { requireBuilt: boolean }): string[] {
  const problems: string[] = []
  const allowed = new Set<string>(ALLOWED_PACK_FILES)
  for (const f of files) if (!allowed.has(f)) problems.push(`unexpected file in package: ${f}`)
  const required = o.requireBuilt ? [...REQUIRED, "dist/server.js", "dist/tui.js"] : REQUIRED
  for (const f of required) if (!files.includes(f)) problems.push(`missing file in package: ${f}`)
  return problems
}

if (import.meta.main) {
  const r = Bun.spawnSync(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"])
  if (r.exitCode !== 0) {
    console.error(r.stderr.toString())
    process.exit(1)
  }
  const files = (JSON.parse(r.stdout.toString())[0].files as { path: string }[]).map((f) => f.path)
  const problems = checkPackFiles(files, { requireBuilt: true })
  if (problems.length > 0) {
    for (const p of problems) console.error(p)
    process.exit(1)
  }
  console.log(`npm pack file list ok: ${files.join(", ")}`)
}
