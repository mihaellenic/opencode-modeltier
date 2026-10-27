export {}

const outdir = process.env.MODELTIER_BUILD_OUTDIR ?? "dist"

const result = await Bun.build({
  entrypoints: ["src/server.ts"],
  outdir,
  target: "node",
  format: "esm",
  plugins: [
    {
      // jsonc-parser's "main" is a UMD build with dynamic requires that cannot be bundled;
      // its "module" entry is plain ESM, so resolve to that explicitly.
      name: "jsonc-parser-esm",
      setup(build) {
        build.onResolve({ filter: /^jsonc-parser$/ }, () => ({
          path: require.resolve("jsonc-parser/lib/esm/main.js"),
        }))
      },
    },
  ],
  external: ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"],
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

console.log(`built ${outdir}/server.js (${result.outputs.length} outputs)`)
