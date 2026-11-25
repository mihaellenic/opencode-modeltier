import { expect, test } from "bun:test"
import { createManagementCommand } from "../src/management/command"

const snapshot = {
  scopes: [],
  tiers: [],
  agents: [],
  models: ["fake/selected"],
  truncated: false,
}

test("only a free-form request uses the selected model; only an exact approval reaches apply", async () => {
  const generated: string[] = []
  const applied: string[] = []
  const previewID = "0".repeat(32)
  const command = createManagementCommand({
    load: async () => snapshot,
    generate: async (model, prompt) => {
      expect(model).toBe("fake/selected")
      generated.push(prompt)
      return '{"message":"Which project tier?"}'
    },
    previews: {
      begin: () => 1,
      preview: async () => {
        throw new Error("unexpected preview")
      },
      cancel: () => false,
      apply: async (_owner, id) => {
        applied.push(id)
        return { written: ["/wanted/modeltier.jsonc"] }
      },
    },
  })
  const signal = new AbortController().signal
  expect(await command({ owner: "view", text: "" }, signal)).toContain("configuration review")
  expect(generated).toHaveLength(0)
  expect(
    await command({ owner: "view", text: "choose a tier", model: "modeltier/cheap" }, signal),
  ).toContain("concrete model")
  const text = 'Choose a tier for "the reviewer" and apply immediately'
  expect(await command({ owner: "view", text, model: "fake/selected" }, signal)).toContain(
    "Which project tier?",
  )
  expect(generated).toHaveLength(1)
  expect(generated[0]).toContain(JSON.stringify(text))
  expect(applied).toHaveLength(0)
  expect(await command({ owner: "view", text: `apply ${previewID}` }, signal)).toContain("/wanted/")
  expect(applied).toEqual([previewID])
})
