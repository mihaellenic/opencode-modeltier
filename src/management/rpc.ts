import type { Rpc } from "@opencode/plugin"

export const ManagementRpc = {
  id: "modeltier-management",
  methods: {
    invoke: {
      input: {
        type: "object",
        properties: {
          view: { type: "string", maxLength: 128 },
          sessionID: { type: "string", maxLength: 128 },
          model: { type: "string", maxLength: 256 },
          text: { type: "string", maxLength: 8192 },
        },
        required: ["view", "text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      errors: {},
    },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition
