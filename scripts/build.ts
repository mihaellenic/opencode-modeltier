export {}

const outdir = process.env.MODELTIER_BUILD_OUTDIR ?? "dist"

const result = await Bun.build({
  entrypoints: ["src/server.ts"],
  outdir,
  target: "node",
  format: "esm",
  external: ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"],
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

console.log(`built ${outdir}/server.js (${result.outputs.length} outputs)`)
