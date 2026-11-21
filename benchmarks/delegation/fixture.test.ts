import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFixture, grade, lint, PROMPT, SOLUTION } from "./fixture"

const tsc = join(import.meta.dir, "../../node_modules/.bin/tsc")
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "fixture-test-"))
  createFixture(d)
  return d
}

test("stub fixture fails grading; reference solution passes", async () => {
  const d = fresh()
  try {
    expect((await grade(d, tsc)).pass).toBe(false)
    for (const [n, s] of Object.entries(SOLUTION)) writeFileSync(join(d, n), s)
    expect(await grade(d, tsc)).toEqual({ pass: true })
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test("suppressions, imports, symlinks and extra sources are rejected", () => {
  const d = fresh()
  try {
    writeFileSync(
      join(d, "routes.ts"),
      "// @ts-ignore\nexport type ParamKeys<T extends string> = string\n",
    )
    expect(lint(d)).toContain("suppression")
    writeFileSync(
      join(d, "routes.ts"),
      'import x from "fs"\nexport type ParamKeys<T extends string> = string\n',
    )
    expect(lint(d)).toContain("import")
    writeFileSync(join(d, "routes.ts"), SOLUTION["routes.ts"])
    writeFileSync(join(d, "extra.ts"), "export {}")
    expect(lint(d)).toContain("unexpected")
    rmSync(join(d, "extra.ts"))
    rmSync(join(d, "readonly.ts"))
    symlinkSync("/etc/hosts", join(d, "readonly.ts"))
    expect(lint(d)).toContain("symlink")
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test("prompt is pinned", () => {
  for (const f of ["routes", "readonly", "paths", "camel", "tuple", "pick", "typetests"])
    expect(PROMPT).toContain(`${f}.ts`)
  expect(PROMPT).toContain("`coder` and `tester`")
})

test("typetests.ts is required, import-restricted and must cover every module", () => {
  const d = fresh()
  try {
    for (const [n, s] of Object.entries(SOLUTION)) writeFileSync(join(d, n), s)
    expect(lint(d)).toBeUndefined()
    rmSync(join(d, "typetests.ts"))
    expect(lint(d)).toContain("typetests.ts missing")
    writeFileSync(join(d, "typetests.ts"), SOLUTION["typetests.ts"].replace('"./camel"', '"fs"'))
    expect(lint(d)).toContain("disallowed import")
    writeFileSync(join(d, "typetests.ts"), "type Expect<T> = T\n")
    expect(lint(d)).toContain("fewer than six")
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test("typetests.ts import forms: semicolons, .ts suffix, multi-line are accepted", () => {
  const d = fresh()
  try {
    for (const [n, s] of Object.entries(SOLUTION)) writeFileSync(join(d, n), s)
    const body = SOLUTION["typetests.ts"]
      .replace(
        'import type { Join } from "./paths"',
        'import type {\n  Join,\n} from "./paths.ts";',
      )
      .replace('from "./camel"', "from './camel'")
    writeFileSync(join(d, "typetests.ts"), body)
    expect(lint(d)).toBeUndefined()
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})
