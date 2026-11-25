import { describe, expect, test } from "bun:test"
import type { DashboardOutput, DashboardScope } from "../src/dashboard-rpc"
import {
  buildDashboardView,
  type DashboardState,
  type DashboardView,
  DISCLAIMER,
  nextScope,
  sanitizeLabel,
} from "../src/dashboard-view"

const output = (overrides: Partial<DashboardOutput> = {}): DashboardOutput => ({
  scope: "global",
  recorded: true,
  counts: [],
  configured: [],
  excludedSessions: 0,
  ...overrides,
})

const state = (overrides: Partial<DashboardOutput> = {}): DashboardState => ({
  kind: "ready",
  output: output(overrides),
})

function ready(overrides: Partial<DashboardOutput> = {}, scope: DashboardScope = "global") {
  const view = buildDashboardView(state(overrides), scope)
  if (view.kind !== "ready") throw new Error(`expected a ready view, got ${view.kind}`)
  return view
}

function idle(
  input: DashboardState,
  scope: DashboardScope = "global",
): Exclude<DashboardView, { kind: "ready" }> {
  const view = buildDashboardView(input, scope)
  if (view.kind === "ready") throw new Error("expected a non-ready view")
  return view
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (value && typeof value === "object") return Object.values(value).flatMap(strings)
  return []
}

const control = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u

describe("configured rows", () => {
  test("shows every configured pair with count 0 when nothing was counted", () => {
    const view = ready({ configured: [{ tier: "premium", models: ["model-a", "model-b"] }] })
    expect(view).toEqual({
      kind: "ready",
      scopeLabel: "Scope: all projects",
      disclaimer: DISCLAIMER,
      tiers: [
        {
          tier: "premium",
          rows: [
            { label: "model-a", count: 0 },
            { label: "model-b", count: 0 },
          ],
        },
      ],
      unconfigured: [],
    })
  })

  test("keeps configured tier order and pool order and reads counts by exact pair", () => {
    const view = ready({
      configured: [
        { tier: "standard", models: ["model-b", "model-a"] },
        { tier: "premium", models: ["model-c"] },
      ],
      counts: [
        { tier: "premium", model: "model-c", count: 3 },
        { tier: "standard", model: "model-a", count: 2 },
        { tier: "standard", model: "model-b", count: 0 },
      ],
    })
    expect(view.tiers).toEqual([
      {
        tier: "standard",
        rows: [
          { label: "model-b", count: 0 },
          { label: "model-a", count: 2 },
        ],
      },
      { tier: "premium", rows: [{ label: "model-c", count: 3 }] },
    ])
    expect(view.unconfigured).toEqual([])
  })

  test("keeps duplicate model names across tiers as separate rows", () => {
    const view = ready({
      configured: [
        { tier: "premium", models: ["model-a"] },
        { tier: "standard", models: ["model-a"] },
      ],
      counts: [
        { tier: "standard", model: "model-a", count: 4 },
        { tier: "premium", model: "model-a", count: 1 },
      ],
    })
    expect(view.tiers).toEqual([
      { tier: "premium", rows: [{ label: "model-a", count: 1 }] },
      { tier: "standard", rows: [{ label: "model-a", count: 4 }] },
    ])
  })

  test("has no rows when nothing is configured or counted", () => {
    expect(ready().tiers).toEqual([])
    expect(ready().unconfigured).toEqual([])
  })
})

describe("unconfigured rows", () => {
  test("lists pairs with an unknown tier and with a missing model, sorted by tier then model", () => {
    const view = ready({
      configured: [{ tier: "premium", models: ["model-a"] }],
      counts: [
        { tier: "premium", model: "model-a", count: 2 },
        { tier: "premium", model: "model-ghost", count: 1 },
        { tier: "legacy", model: "model-b", count: 0 },
        { tier: "legacy", model: "model-a", count: 4 },
      ],
    })
    expect(view.tiers).toEqual([{ tier: "premium", rows: [{ label: "model-a", count: 2 }] }])
    expect(view.unconfigured).toEqual([
      { label: "legacy / model-a", count: 4 },
      { label: "legacy / model-b", count: 0 },
      { label: "premium / model-ghost", count: 1 },
    ])
  })
})

describe("states without rows", () => {
  test("loading carries the loading message and no rows", () => {
    const view = idle({ kind: "loading" })
    expect(view).toEqual({
      kind: "loading",
      message: "Loading…",
      scopeLabel: "Scope: all projects",
      disclaimer: DISCLAIMER,
    })
    expect("tiers" in view).toBe(false)
    expect("unconfigured" in view).toBe(false)
  })

  test("unavailable carries the unavailable message and no rows", () => {
    const view = idle({ kind: "unavailable" })
    expect(view).toEqual({
      kind: "unavailable",
      message: "Dashboard unavailable",
      scopeLabel: "Scope: all projects",
      disclaimer: DISCLAIMER,
    })
    expect("tiers" in view).toBe(false)
    expect("unconfigured" in view).toBe(false)
  })

  test("a missing log is empty and shows no fake zero rows", () => {
    const view = idle(
      state({
        recorded: false,
        configured: [{ tier: "premium", models: ["model-a"] }],
        counts: [{ tier: "premium", model: "model-a", count: 0 }],
      }),
    )
    expect(view).toEqual({
      kind: "empty",
      message: "Nothing recorded yet",
      scopeLabel: "Scope: all projects",
      disclaimer: DISCLAIMER,
    })
    expect("tiers" in view).toBe(false)
    expect("unconfigured" in view).toBe(false)
  })
})

describe("scope", () => {
  test("labels global and project scope", () => {
    expect(ready().scopeLabel).toBe("Scope: all projects")
    expect(ready({}, "project").scopeLabel).toBe("Scope: current project")
    expect(idle({ kind: "loading" }, "project").scopeLabel).toBe("Scope: current project")
    expect(idle({ kind: "unavailable" }, "global").scopeLabel).toBe("Scope: all projects")
    expect(idle(state({ recorded: false }), "project").scopeLabel).toBe("Scope: current project")
  })

  test("nextScope toggles", () => {
    expect(nextScope("global")).toBe("project")
    expect(nextScope("project")).toBe("global")
  })

  test("notes excluded sessions only in project scope and only when some exist", () => {
    const project = ready({ excludedSessions: 2 }, "project")
    expect(project.note).toBe("Excluded 2 logged sessions the host no longer knows about.")

    const singular = ready({ excludedSessions: 1 }, "project")
    expect(singular.note).toBe("Excluded 1 logged session the host no longer knows about.")

    const global = ready({ excludedSessions: 2 }, "global")
    expect("note" in global).toBe(false)

    const none = ready({ excludedSessions: 0 }, "project")
    expect("note" in none).toBe(false)
  })
})

describe("disclaimer", () => {
  test("says selection counts and not usage", () => {
    expect(DISCLAIMER).toContain("selection counts")
    expect(DISCLAIMER).toContain("not usage")
  })

  test("is on every view", () => {
    const views = [
      buildDashboardView({ kind: "loading" }, "global"),
      buildDashboardView({ kind: "unavailable" }, "project"),
      buildDashboardView(state({ recorded: false }), "global"),
      buildDashboardView(state(), "project"),
    ]
    for (const view of views) expect(view.disclaimer).toBe(DISCLAIMER)
  })
})

describe("sanitizeLabel", () => {
  test("keeps ordinary names", () => {
    expect(sanitizeLabel("premium", "(unnamed tier)")).toBe("premium")
    expect(sanitizeLabel("  model-a  ", "(unnamed model)")).toBe("model-a")
  })

  test("strips terminal control sequences, control characters and bidi marks", () => {
    expect(sanitizeLabel("\x1b[31mpremium\x1b[0m", "(unnamed tier)")).toBe("premium")
    expect(sanitizeLabel("model\n-a\r", "(unnamed model)")).toBe("model-a")
    expect(sanitizeLabel("\u202epremium\u202c", "(unnamed tier)")).toBe("premium")
    expect(sanitizeLabel("\u2028premium\u2029", "(unnamed tier)")).toBe("premium")
  })

  test("uses the fallback when nothing is left", () => {
    expect(sanitizeLabel("\x1b[31m\n", "(unnamed tier)")).toBe("(unnamed tier)")
    expect(sanitizeLabel("\u202e \u2028", "(unnamed model)")).toBe("(unnamed model)")
    expect(sanitizeLabel("", "(unnamed tier)")).toBe("(unnamed tier)")
  })
})

describe("terminal-control injection", () => {
  const tier = "\x1b[31mpremium\u202e"
  const model = "model\x1b[0m-a\n"

  test("cannot reach any output string from tier or model names", () => {
    const view = ready(
      {
        configured: [
          { tier, models: [model] },
          { tier: "standard", models: ["\n"] },
        ],
        counts: [
          { tier, model, count: 5 },
          { tier: "\u2028legacy", model: "\x1b[31mghost\u2028", count: 1 },
        ],
        excludedSessions: 3,
      },
      "project",
    )
    expect(view.tiers[0]).toEqual({ tier: "premium", rows: [{ label: "model-a", count: 5 }] })
    expect(view.tiers[1]).toEqual({
      tier: "standard",
      rows: [{ label: "(unnamed model)", count: 0 }],
    })
    expect(view.unconfigured).toEqual([{ label: "legacy / ghost", count: 1 }])

    for (const text of strings(view)) {
      expect(text).not.toContain("\x1b")
      expect(control.test(text)).toBe(false)
    }
  })

  test("falls back to fallback labels when a name strips to nothing", () => {
    const view = ready({
      configured: [{ tier: "\x1b[31m", models: ["\u202e\n"] }],
      counts: [{ tier: "\u2028\x1b[0m", model: "\x1b[31m\u202e", count: 2 }],
    })
    expect(view.tiers).toEqual([
      { tier: "(unnamed tier)", rows: [{ label: "(unnamed model)", count: 0 }] },
    ])
    expect(view.unconfigured).toEqual([{ label: "(unnamed tier) / (unnamed model)", count: 2 }])
    for (const text of strings(view)) expect(control.test(text)).toBe(false)
  })
})
