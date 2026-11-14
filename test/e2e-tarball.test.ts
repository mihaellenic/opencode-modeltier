import { afterAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractVerifiedBundle, tarballFromEnv } from "./e2e/tarball"

const dir = mkdtempSync(join(tmpdir(), "modeltier-tgz-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function pack(name: string, files: Record<string, string>): { path: string; sha: string } {
  const root = join(dir, name)
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(root, f, ".."), { recursive: true })
    writeFileSync(join(root, f), c)
  }
  const path = join(dir, `${name}.tgz`)
  expect(Bun.spawnSync(["tar", "-czf", path, "-C", root, "package"]).exitCode).toBe(0)
  return { path, sha: createHash("sha256").update(readFileSync(path)).digest("hex") }
}

test("the bundle is extracted byte-for-byte from the verified tarball", () => {
  const t = pack("ok", { "package/dist/server.js": "export default 'tarball'\n" })
  const bundle = extractVerifiedBundle(t.path, t.sha)
  expect(readFileSync(bundle, "utf8")).toBe("export default 'tarball'\n")
})

test("a digest mismatch, a missing entry or a relative path is refused", () => {
  const t = pack("bad", { "package/dist/server.js": "x" })
  expect(() => extractVerifiedBundle(t.path, "0".repeat(64))).toThrow(/does not match/)
  expect(() => extractVerifiedBundle(t.path, "ABC")).toThrow(/64 lowercase hex/)
  expect(() => extractVerifiedBundle("rel.tgz", t.sha)).toThrow(/absolute/)
  const none = pack("none", { "package/other.js": "x" })
  expect(() => extractVerifiedBundle(none.path, none.sha)).toThrow(/does not contain/)
})

test("later tampering with the tarball path cannot change an already extracted bundle", () => {
  const t = pack("tamper", { "package/dist/server.js": "good" })
  const bundle = extractVerifiedBundle(t.path, t.sha)
  writeFileSync(t.path, "evil")
  expect(readFileSync(bundle, "utf8")).toBe("good")
  expect(() => extractVerifiedBundle(t.path, t.sha)).toThrow(/does not match/)
})

test("the environment variables are all-or-nothing; unset keeps the rebuild default", () => {
  expect(tarballFromEnv({})).toBeUndefined()
  expect(() => tarballFromEnv({ MODELTIER_E2E_TARBALL: "/x" })).toThrow(/together/)
  expect(() => tarballFromEnv({ MODELTIER_E2E_TARBALL_SHA256: "a" })).toThrow(/together/)
})
