import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Grade } from "./measurement"

export const PROMPT = [
  "This workspace has six independent TypeScript type utilities, each a stub in its own file:",
  "`routes.ts` (ParamKeys), `readonly.ts` (DeepReadonly), `paths.ts` (Join), `camel.ts` (CamelCase), `tuple.ts` (Reverse), `pick.ts` (PickByValue).",
  "Implement each so it satisfies its doc comment.",
  "Then write `typetests.ts` with at least six type-level assertions covering every utility",
  "(use `import type` from the sibling modules and define your own Equal/Expect helpers); it must pass `tsc -p .`.",
  "The subagents `coder` and `tester` are available: delegate independent pieces to them, in parallel where that helps, and verify the final result yourself.",
  "Keep the exported names, add no dependencies, and do not use ts-ignore or ts-expect-error directives.",
  "Edit only these files. Reply with one short sentence when done.",
].join(" ")

const FILES: Record<string, string> = {
  "routes.ts": `// The union of ":name" segments of a route path, without the colon.
// ParamKeys<"/users/:id/posts/:postId"> is "id" | "postId"; ParamKeys<"/health"> is never.
export type ParamKeys<T extends string> = string
`,
  "readonly.ts": `// Recursively readonly: nested object properties and array/tuple elements become readonly.
export type DeepReadonly<T> = T
`,
  "paths.ts": `// Join a tuple of strings with a delimiter. Join<["a", "b", "c"], "-"> is "a-b-c"; Join<[], "-"> is "".
export type Join<A extends readonly string[], D extends string> = string
`,
  "camel.ts": `// Convert snake_case to camelCase. CamelCase<"foo_bar_baz"> is "fooBarBaz"; CamelCase<"one"> is "one".
export type CamelCase<S extends string> = string
`,
  "tuple.ts": `// Reverse a tuple. Reverse<[1, 2, 3]> is [3, 2, 1]; Reverse<[]> is [].
export type Reverse<T extends readonly unknown[]> = T
`,
  "pick.ts": `// Keep only the properties whose value type extends V. PickByValue<{ a: number; b: string }, number> is { a: number }.
export type PickByValue<T, V> = T
`,
  "tsconfig.json": `{ "compilerOptions": { "strict": true, "noEmit": true, "target": "ESNext", "module": "ESNext", "moduleResolution": "bundler" }, "include": ["*.ts"] }
`,
}
const TARGETS = ["routes.ts", "readonly.ts", "paths.ts", "camel.ts", "tuple.ts", "pick.ts"]
const TESTS = "typetests.ts"
const MODULES = TARGETS.map((t) => t.replace(/\.ts$/, ""))

// Harness-owned. Never copied into the agent workspace.
const ASSERTIONS = `import type { ParamKeys } from "./routes"
import type { DeepReadonly } from "./readonly"
import type { Join } from "./paths"
import type { CamelCase } from "./camel"
import type { Reverse } from "./tuple"
import type { PickByValue } from "./pick"
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T
export type Checks = [
  Expect<Equal<ParamKeys<"/users/:id/posts/:postId">, "id" | "postId">>,
  Expect<Equal<ParamKeys<"/health">, never>>,
  Expect<Equal<ParamKeys<"/a/:x">, "x">>,
  Expect<Equal<DeepReadonly<{ a: { b: number[] } }>, { readonly a: { readonly b: readonly number[] } }>>,
  Expect<Equal<DeepReadonly<[{ n: string }, number]>, readonly [{ readonly n: string }, number]>>,
  Expect<Equal<DeepReadonly<{ x: number }>, { readonly x: number }>>,
  Expect<Equal<Join<["a", "b", "c"], "-">, "a-b-c">>,
  Expect<Equal<Join<[], "-">, "">>,
  Expect<Equal<Join<["x"], "/">, "x">>,
  Expect<Equal<CamelCase<"foo_bar_baz">, "fooBarBaz">>,
  Expect<Equal<CamelCase<"one">, "one">>,
  Expect<Equal<Reverse<[1, 2, 3]>, [3, 2, 1]>>,
  Expect<Equal<Reverse<[]>, []>>,
  Expect<Equal<PickByValue<{ a: number; b: string; c: number }, number>, { a: number; c: number }>>,
]
`

export function createFixture(dir: string): void {
  mkdirSync(dir, { recursive: true })
  for (const [name, body] of Object.entries(FILES)) writeFileSync(join(dir, name), body)
}

/** Static policy checks on candidate source. Candidate code is only ever type-checked, never run. */
export function lint(dir: string): string | undefined {
  for (const name of readdirSync(dir)) {
    const st = lstatSync(join(dir, name))
    if (st.isSymbolicLink()) return `${name} is a symlink`
    if (!st.isFile() && !st.isDirectory()) return `${name} is not a regular file`
    if (
      name !== "tsconfig.json" &&
      name !== TESTS &&
      !TARGETS.includes(name) &&
      name.endsWith(".ts")
    )
      return `unexpected source file ${name}`
  }
  for (const name of TARGETS) {
    let src: string
    try {
      src = readFileSync(join(dir, name), "utf8")
    } catch {
      return `${name} missing`
    }
    if (/@ts-(ignore|expect-error|nocheck)/.test(src))
      return `${name} contains a TypeScript suppression`
    if (
      /^\s*(import|export\s.*\sfrom)\b|\brequire\s*\(|\bimport\s*\(|\/\/\/\s*<reference/m.test(src)
    )
      return `${name} has an import or reference`
  }
  return lintTests(dir)
}

// `import type { A, B } from "./routes"`, optionally multi-line, with an optional `.ts` suffix and semicolon.
const TEST_IMPORT = new RegExp(
  `^[ \\t]*import\\s+type\\s*\\{[^}]*\\}\\s*from\\s*["']\\./(${MODULES.join("|")})(?:\\.ts)?["'][ \\t]*;?[ \\t]*$`,
  "gm",
)

/** The agent-written type tests may only `import type` from the six sibling modules. */
function lintTests(dir: string): string | undefined {
  let src: string
  try {
    src = readFileSync(join(dir, TESTS), "utf8")
  } catch {
    return `${TESTS} missing`
  }
  if (/@ts-(ignore|expect-error|nocheck)/.test(src))
    return `${TESTS} contains a TypeScript suppression`
  if (/\brequire\s*\(|\bimport\s*\(|\/\/\/\s*<reference|^\s*export\s.*\sfrom\b/m.test(src))
    return `${TESTS} has a forbidden import or reference`
  const covered = new Set<string>()
  const rest = src.replace(TEST_IMPORT, (_m, mod: string) => {
    covered.add(mod)
    return ""
  })
  const bad = rest.split("\n").find((l) => /^\s*import\b/.test(l))
  if (bad) return `${TESTS} has a disallowed import: ${bad.trim().slice(0, 80)}`
  if ((src.match(/\bExpect</g) ?? []).length < 6) return `${TESTS} has fewer than six assertions`
  for (const m of MODULES) if (!covered.has(m)) return `${TESTS} does not cover ${m}`
  return undefined
}

export async function grade(dir: string, tsc: string, timeoutMs = 60_000): Promise<Grade> {
  const bad = lint(dir)
  if (bad) return { pass: false, detail: bad }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "delegation-grade-")))
  try {
    for (const name of [...TARGETS, TESTS])
      writeFileSync(join(scratch, name), readFileSync(join(dir, name)))
    writeFileSync(join(scratch, "checks.ts"), ASSERTIONS)
    writeFileSync(join(scratch, "tsconfig.json"), FILES["tsconfig.json"])
    const proc = Bun.spawn([tsc, "-p", scratch], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "" },
    })
    const timer = setTimeout(() => proc.kill(), timeoutMs)
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    clearTimeout(timer)
    return code === 0
      ? { pass: true }
      : { pass: false, detail: out.split("\n").slice(0, 5).join("\n") || `tsc exit ${code}` }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export const SOLUTION: Record<string, string> = {
  "routes.ts": `type Seg<S extends string> = S extends \`:\${infer K}\` ? K : never
export type ParamKeys<T extends string> = T extends \`\${infer H}/\${infer R}\` ? Seg<H> | ParamKeys<R> : Seg<T>
`,
  "readonly.ts": `export type DeepReadonly<T> = T extends readonly unknown[]
  ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T
`,
  "paths.ts": `export type Join<A extends readonly string[], D extends string> = A extends readonly []
  ? ""
  : A extends readonly [infer F extends string]
    ? F
    : A extends readonly [infer F extends string, ...infer R extends string[]]
      ? \`\${F}\${D}\${Join<R, D>}\`
      : string
`,
  "camel.ts": `export type CamelCase<S extends string> = S extends \`\${infer H}_\${infer T}\`
  ? \`\${Lowercase<H>}\${Capitalize<CamelCase<T>>}\`
  : Lowercase<S>
`,
  "tuple.ts": `export type Reverse<T extends readonly unknown[]> = T extends readonly [infer F, ...infer R] ? [...Reverse<R>, F] : []
`,
  "pick.ts": `export type PickByValue<T, V> = { [K in keyof T as T[K] extends V ? K : never]: T[K] }
`,
  "typetests.ts": `import type { ParamKeys } from "./routes"
import type { DeepReadonly } from "./readonly"
import type { Join } from "./paths"
import type { CamelCase } from "./camel"
import type { Reverse } from "./tuple"
import type { PickByValue } from "./pick"
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T
export type Tests = [
  Expect<Equal<ParamKeys<"/a/:x">, "x">>,
  Expect<Equal<DeepReadonly<{ x: number }>, { readonly x: number }>>,
  Expect<Equal<Join<["a", "b"], "-">, "a-b">>,
  Expect<Equal<CamelCase<"a_b">, "aB">>,
  Expect<Equal<Reverse<[1, 2]>, [2, 1]>>,
  Expect<Equal<PickByValue<{ a: number; b: string }, number>, { a: number }>>,
]
`,
}
