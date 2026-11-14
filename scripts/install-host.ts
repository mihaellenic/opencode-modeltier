// Installs the exact OpenCode host the e2e suite is pinned to into an empty directory, verifies
// the full dependency graph against the committed lock (scripts/host/<version>) plus a pinned
// root integrity hash and the reported version, and prints the binary path as the last stdout
// line. Usage: bun scripts/install-host.ts <empty-dir>
// Env: MODELTIER_E2E_HOST_VERSION overrides the version (only versions with a pinned integrity).
// Never publishes and makes no provider calls; it only downloads from the npm registry.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PINNED_HOST_VERSION } from "../test/e2e/harness"

/** Registry `dist.integrity` of @opencode/cli@<version> (from `npm view`, 2026-10-27). */
export const PINNED_HOST_INTEGRITY: Record<string, string> = {
  "2.1.4":
    "sha512-vtHFa/1frSylpx1cZRuzmM2ecHWn6YB8cNvhw8eWKPvSFvDnckZXugDbi3LJYD9TGjRx2U6JRo725qwqtwMUfQ==",
}

export function expectedIntegrity(version: string): string {
  const v = PINNED_HOST_INTEGRITY[version]
  if (!v) throw new Error(`no pinned integrity for @opencode/cli@${version}`)
  return v
}

export function hostBinaryPath(dir: string): string {
  return join(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe")
}

type LockPackage = { version?: string; integrity?: string; resolved?: string }
type Lock = { packages?: Record<string, LockPackage> }

/** Directory with the committed package.json + package-lock.json for the pinned host graph. */
export function hostLockDir(version: string): string {
  expectedIntegrity(version)
  return join(import.meta.dir, "host", version)
}

/**
 * Throws unless the whole lock (the root package and every platform/transitive package) is
 * exactly what is pinned: root integrity and version match, and every other package carries a
 * sha512 integrity, resolves from the npm registry and is at the pinned version.
 */
export function verifyLockIntegrity(lock: Lock, version: string): void {
  const pkgs = lock.packages ?? {}
  const pkg = pkgs["node_modules/@opencode/cli"]
  if (!pkg) throw new Error("@opencode/cli is not installed")
  if (pkg.version !== version) throw new Error(`installed version ${pkg.version} != ${version}`)
  if (pkg.integrity !== expectedIntegrity(version))
    throw new Error(`integrity mismatch for @opencode/cli@${version}: ${pkg.integrity}`)
  for (const [path, p] of Object.entries(pkgs)) {
    if (path === "") continue
    if (!p.integrity?.startsWith("sha512-")) throw new Error(`${path}: missing sha512 integrity`)
    if (!p.resolved?.startsWith("https://registry.npmjs.org/"))
      throw new Error(`${path}: not resolved from the npm registry: ${p.resolved}`)
    if (p.version !== version) throw new Error(`${path}: version ${p.version} != ${version}`)
  }
}

const ENV_ALLOW = ["PATH", "LANG", "LC_ALL", "TZ", "SystemRoot"]

/**
 * Minimal environment for installer subprocesses: no tokens, no CI variables, no npm config from
 * the caller, and a throwaway HOME. This limits accidental exposure; it is not a sandbox.
 */
export function sanitizedEnv(
  base: Record<string, string | undefined>,
  home: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of ENV_ALLOW) {
    const v = base[k]
    if (v !== undefined) env[k] = v
  }
  return { ...env, HOME: home, USERPROFILE: home, TMPDIR: home, ...extra }
}

function run(cmd: string[], cwd: string, env: Record<string, string>) {
  const r = Bun.spawnSync(cmd, { cwd, env, timeout: 300_000 })
  if (r.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${r.exitCode}): ${r.stderr.toString()}`)
  }
  return r.stdout.toString() + r.stderr.toString()
}

if (import.meta.main) {
  try {
    const arg = process.argv[2]
    if (!arg) throw new Error("usage: bun scripts/install-host.ts <empty-dir>")
    const dir = resolve(arg)
    const version = process.env.MODELTIER_E2E_HOST_VERSION || PINNED_HOST_VERSION
    expectedIntegrity(version)
    if (existsSync(dir) && readdirSync(dir).length > 0)
      throw new Error(`install directory is not empty: ${dir}`)
    mkdirSync(dir, { recursive: true })
    const lockDir = hostLockDir(version)
    for (const f of ["package.json", "package-lock.json"])
      copyFileSync(join(lockDir, f), join(dir, f))
    const home = mkdtempSync(join(tmpdir(), "modeltier-host-home-"))
    const env = sanitizedEnv(process.env, home, { OPENCODE_DISABLE_AUTOUPDATE: "true" })
    try {
      // `npm ci` installs exactly the committed lock (whole graph, per-package integrity) and
      // fails on any mismatch. Lifecycle scripts stay off; the vendor postinstall (which only
      // links the platform binary) runs explicitly afterwards, still with the sanitized env.
      run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], dir, env)
      verifyLockIntegrity(JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")), version)
      verifyLockIntegrity(
        JSON.parse(readFileSync(join(dir, "node_modules", ".package-lock.json"), "utf8")),
        version,
      )
      run(["node", join(dir, "node_modules", "@opencode", "cli", "postinstall.mjs")], dir, env)
      const bin = hostBinaryPath(dir)
      const out = run([bin, "--version"], dir, env)
      const reported = /(\d+\.\d+\.\d+)/.exec(out)?.[1]
      if (reported !== version) throw new Error(`host reports ${reported}, expected ${version}`)
      console.error(`opencode ${reported} installed from the pinned lock and verified`)
      console.log(bin)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  } catch (e) {
    console.error((e as Error).message)
    process.exit(1)
  }
}
