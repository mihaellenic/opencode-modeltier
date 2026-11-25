// One bounded live comparison: the same task with delegation available and solo. Opt-in only.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { armCost, type Cost, loadPrices, type PriceTable } from "./cost";
import { createFixture, grade, PROMPT } from "./fixture";
import {
  type ArmConfig,
  childrenOf,
  collectTree,
  createSession,
  hostPath,
  modelRoutable,
  seedCredentials,
  startArm,
  stopArm,
  waitSettled,
} from "./host";
import {
  type ArmMeasurement,
  compare,
  type Grade,
  measureArm,
  skillLoads,
} from "./measurement";

const SUBAGENT_ALLOW = [{ action: "subagent", resource: "*", effect: "allow" }];
const SUBAGENT_DENY = [{ action: "subagent", resource: "*", effect: "deny" }];
// The shell tool's action is `shell`. Last match wins: deny everything, then allow only tsc.
const SHELL = [
  { action: "shell", resource: "*", effect: "deny" },
  { action: "shell", resource: "tsc*", effect: "allow" },
];
const NO_RECURSION = [{ action: "subagent", resource: "*", effect: "deny" }];

// Defined identically in both arms; in solo the subagent tool is hidden, so they are unreachable.
const agents = (model: string) => ({
  coder: {
    mode: "subagent",
    description:
      "Implements one assigned TypeScript file in the workspace. Give it the file name and the exact behaviour required.",
    system:
      "You are coder. Implement only the file(s) you are assigned, exactly as the doc comment specifies. Verify with `tsc -p .` when useful. Reply with one short sentence.",
    model,
    permissions: NO_RECURSION,
  },
  tester: {
    mode: "subagent",
    description:
      "Writes and runs type-level tests (typetests.ts) and runs `tsc -p .`, then reports failures. Does not fix implementations.",
    system:
      "You are tester. Write or extend type-level assertions as asked, run `tsc -p .`, and report exactly which assertions fail. Do not edit implementation files. Reply briefly.",
    model,
    permissions: NO_RECURSION,
  },
});

// Low-cost model the delegated subagents run on; the primary keeps `--model`.
const DEFAULT_SUB_MODEL = "ollama-cloud/glm-5.3-flash";

type ArmResult = {
  name: string;
  measurement: ArmMeasurement;
  grade: Grade;
  settled: boolean;
  ok: boolean;
  skills: Record<string, number>;
};

function parseArgs(argv: string[]): {
  agent: string;
  model: string;
  subModel: string;
  keep: boolean;
  timeoutMs: number;
  skill?: string;
} {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const agent = get("--agent");
  const model = get("--model");
  if (!agent || !model || agent.startsWith("--") || model.startsWith("--")) {
    console.error(
      "usage: bun run benchmarks/delegation/run.ts --agent <agent> --model <provider/model> [--sub-model <provider/model>] [--skill <name>] [--keep] [--timeout-ms <ms>]",
    );
    process.exit(2);
  }
  return {
    skill: get("--skill"),
    agent,
    model,
    subModel: get("--sub-model") ?? DEFAULT_SUB_MODEL,
    keep: argv.includes("--keep"),
    timeoutMs: Number(get("--timeout-ms") ?? 300_000),
  };
}

async function runArm(
  name: string,
  agent: string,
  model: string,
  subModel: string,
  timeoutMs: number,
  keep: boolean,
  skill?: string,
): Promise<ArmResult> {
  // Arms that may delegate: treatment (delegation mode) and skill/baseline (skill mode).
  const delegates = name !== "solo";
  const cfg: ArmConfig = delegates
    ? {
        agent,
        model,
        rules: [...SHELL, ...SUBAGENT_ALLOW],
        agents: agents(subModel),
        skills: name === "skill" && skill ? [skill] : undefined,
      }
    : {
        agent,
        model,
        rules: [...SHELL, ...SUBAGENT_DENY],
        agents: agents(subModel),
        policies: [
          { action: "tool.use", resource: "subagent:*", effect: "deny" },
        ],
      };
  const h = await startArm(cfg);
  let retain = true; // keep scratch unless the arm finishes comparable
  try {
    // Only the providers of the models in use get a credential; the arm never sees the rest.
    const wanted = delegates ? [model, subModel] : [model];
    const seeded = await seedCredentials(h, [
      ...new Set(wanted.map((m) => m.split("/")[0])),
    ]);
    if (seeded.length)
      console.error(`seeded credentials for: ${seeded.join(", ")}`);
    createFixture(h.project);
    // The model list only holds routes the arm has a credential for; a missing one fails mid-run otherwise.
    for (const w of wanted)
      if (!(await modelRoutable(h, w)))
        throw new Error(
          `model ${w} is not routable in the arm (no credential for its provider?)`,
        );
    const rootID = await createSession(h, agent);
    const rp = spawnSync(
      hostPath(),
      [
        "run",
        "--server",
        h.url,
        "--auto",
        "--session",
        rootID,
        "--agent",
        agent,
        "--model",
        model,
        PROMPT,
      ],
      {
        env: h.env,
        cwd: h.project,
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (rp.status !== 0) {
      const err = rp.stderr?.toString().trimEnd();
      if (err)
        for (const line of err.split("\n").slice(-5))
          console.error(`${name}: ${line}`);
    }
    const { settled } = await waitSettled(
      h,
      rootID,
      Math.min(timeoutMs, 60_000),
    );
    const tree = await collectTree(h, rootID);
    const measurement = measureArm(rootID, tree);
    // The treatment must actually run its children, and on the model we asked for.
    if (delegates) {
      for (const d of measurement.descendants) {
        if (d.totals.total === 0)
          measurement.problems.push(
            `child ${d.sessionID} has no usage (model unavailable?)`,
          );
        const others = Object.keys(d.byModel).filter((m) => m !== subModel);
        if (others.length)
          measurement.problems.push(
            `child ${d.sessionID} ran on ${others.join(", ")} not ${subModel}`,
          );
      }
    }
    // The children list must be consistent with the tree we collected.
    const kidIDs = new Set((await childrenOf(h, rootID)).map((c) => c.id));
    for (const id of measurement.calls.childSessions)
      if (!kidIDs.has(id))
        measurement.problems.push(
          `call child ${id} missing from parent listing`,
        );
    const gradeResult = await grade(h.project, tscPath);
    retain =
      !gradeResult.pass || measurement.problems.length > 0 || rp.status !== 0;
    const skills = skillLoads(
      tree.find((s) => s.id === rootID) ?? { id: rootID, messages: [] },
    );
    return {
      name,
      measurement,
      grade: gradeResult,
      settled,
      ok: rp.status === 0 && settled,
      skills,
    };
  } finally {
    await stopArm(h, { keep: keep || retain });
    if (keep || retain) console.error(`kept scratch for ${name}: ${h.root}`);
  }
}

function tsc(): string {
  const p = join(import.meta.dir, "../../node_modules/.bin/tsc");
  try {
    return realpathSync(p);
  } catch {
    console.error(
      "tsc not found: this comparison must be graded by the harness, not the agent. Run `bun install` first.",
    );
    process.exit(2);
  }
}

const num = (t: {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}) =>
  `in=${t.input} out=${t.output} reason=${t.reasoning} cacheRead=${t.cacheRead} cacheWrite=${t.cacheWrite} total=${t.total}`;

const usd = (n: number) => `$${n.toFixed(4)}`;

function report(r: ArmResult, prices: PriceTable): void {
  const m = r.measurement;
  console.log(`## ${r.name}`);
  console.log(
    `grade: ${r.grade.pass ? "pass" : `FAIL: ${r.grade.detail ?? "?"}`} | settled: ${r.settled} | run exit ok: ${r.ok}`,
  );
  console.log(
    `observed agent: ${m.primary.agent ?? "?"} | models: ${m.primary.models.join(", ") || "?"}`,
  );
  console.log(
    `delegation: executed=${m.calls.executed} failed=${m.calls.failed} denied=${m.calls.denied} resumes=${m.calls.resumes} children=${m.calls.childSessions.length}`,
  );
  console.log(`by target: ${JSON.stringify(m.calls.byTarget)}`);
  console.log(`skill loads: ${JSON.stringify(r.skills)}`);
  console.log(`root usage: ${num(m.root.totals)}`);
  for (const d of m.descendants)
    console.log(`child ${d.sessionID} (${d.agent}): ${num(d.totals)}`);
  console.log(`combined: ${num(m.combined)}`);
  const c = armCost(m, prices);
  if (c.missing.length)
    console.log(`cost: unavailable, no price for ${c.missing.join(", ")}`);
  else
    console.log(
      `cost: ${usd(c.usd)} (${Object.entries(c.byModel)
        .map(([k, v]) => `${k} ${usd(v)}`)
        .join(", ")})`,
    );
  for (const p of m.problems) console.log(`telemetry problem: ${p}`);
}

const tscPath = tsc();

const args = parseArgs(process.argv.slice(2));

// --skill: skill arm vs no-skill baseline, delegation allowed in both. Otherwise delegation vs solo.
const mode = args.skill ? "skill" : "delegation";
const [nameA, nameB] = args.skill
  ? ["skill", "baseline"]
  : ["treatment", "solo"];
let treatment: ArmResult, solo: ArmResult;
try {
  treatment = await runArm(
    nameA,
    args.agent,
    args.model,
    args.subModel,
    args.timeoutMs,
    args.keep,
    args.skill,
  );
  solo = await runArm(
    nameB,
    args.agent,
    args.model,
    args.subModel,
    args.timeoutMs,
    args.keep,
  );
} catch (e) {
  console.error(String(e));
  process.exit(1);
}
const prices = await loadPrices(join(import.meta.dir, "prices.json"));
report(treatment, prices);
report(solo, prices);
const cmp = compare(
  { measurement: treatment.measurement, grade: treatment.grade },
  { measurement: solo.measurement, grade: solo.grade },
  mode,
);
if (args.skill) {
  if (!treatment.skills[args.skill])
    console.log(
      `warning: ${args.skill} was never loaded in the skill arm; the delta is not attributable to it`,
    );
  if (Object.keys(solo.skills).length)
    console.log(
      `warning: baseline loaded skills ${JSON.stringify(solo.skills)}`,
    );
}
if (!cmp.comparable) {
  console.log("## comparison suppressed");
  for (const r of cmp.reasons) console.log(`reason: ${r}`);
} else {
  console.log("## delta (treatment - solo)");
  console.log(
    `tokens: ${cmp.delta?.tokens} (solo=${solo.measurement.combined.total})`,
  );
  if (cmp.delta?.percentOfSolo !== undefined)
    console.log(`percentOfSolo: ${cmp.delta.percentOfSolo.toFixed(2)}%`);
  const t: Cost = armCost(treatment.measurement, prices);
  const s: Cost = armCost(solo.measurement, prices);
  if (t.missing.length || s.missing.length)
    console.log("cost delta: unavailable (missing prices)");
  else {
    console.log(
      mode === "skill"
        ? `cost: ${nameB} ${usd(s.usd)} vs ${nameA} ${usd(t.usd)} (${args.model} + ${args.subModel} subagents), prices as of ${prices.fetchedAt}`
        : `cost: solo ${usd(s.usd)} (${args.model} only) vs delegate ${usd(t.usd)} (${args.model} + ${args.subModel} subagents), prices as of ${prices.fetchedAt}`,
    );
    console.log(
      `cost delta (delegate - solo): ${usd(t.usd - s.usd)} (${(((t.usd - s.usd) / s.usd) * 100).toFixed(2)}% of solo)`,
    );
  }
}
