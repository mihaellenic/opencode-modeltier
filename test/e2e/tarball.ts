// Loads the plugin under test from an exact, digest-verified release tarball instead of a rebuild.
import { createHash } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"

export const TARBALL_ENTRY = "package/dist/server.js"

/**
 * Reads the tarball ONCE, checks its SHA-256 against the expected digest and extracts the bundle
 * from those same verified bytes (the verified bytes are copied to a private fresh directory, so
 * later changes to the original path cannot affect what is tested). Returns the bundle path.
 */
export function extractVerifiedBundle(tarball: string, sha256: string): string {
  if (!isAbsolute(tarball)) throw new Error(`MODELTIER_E2E_TARBALL must be absolute: ${tarball}`)
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("MODELTIER_E2E_TARBALL_SHA256 must be 64 lowercase hex characters")
  }
  const bytes = readFileSync(tarball)
  const actual = createHash("sha256").update(bytes).digest("hex")
  if (actual !== sha256) {
    throw new Error(`tarball ${tarball} digest ${actual} does not match expected ${sha256}`)
  }
  const dir = mkdtempSync(join(tmpdir(), "modeltier-tarball-"))
  const copy = join(dir, "release.tgz")
  writeFileSync(copy, bytes, { mode: 0o400 })
  const listing = Bun.spawnSync(["tar", "-tzf", copy])
  if (listing.exitCode !== 0) throw new Error(`cannot list tarball: ${listing.stderr.toString()}`)
  if (!listing.stdout.toString().split("\n").includes(TARBALL_ENTRY)) {
    throw new Error(`tarball does not contain ${TARBALL_ENTRY}`)
  }
  const out = Bun.spawnSync(["tar", "-xzOf", copy, TARBALL_ENTRY])
  if (out.exitCode !== 0) throw new Error(`cannot extract bundle: ${out.stderr.toString()}`)
  const bundle = join(dir, "server.js")
  writeFileSync(bundle, out.stdout, { mode: 0o400 })
  chmodSync(bundle, 0o400)
  return bundle
}

/** The tarball plugin source requested by the environment, if any (both variables or neither). */
export function tarballFromEnv(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const tarball = env.MODELTIER_E2E_TARBALL
  const sha = env.MODELTIER_E2E_TARBALL_SHA256
  if (!tarball && !sha) return undefined
  if (!tarball || !sha) {
    throw new Error("MODELTIER_E2E_TARBALL and MODELTIER_E2E_TARBALL_SHA256 must be set together")
  }
  return extractVerifiedBundle(tarball, sha)
}
