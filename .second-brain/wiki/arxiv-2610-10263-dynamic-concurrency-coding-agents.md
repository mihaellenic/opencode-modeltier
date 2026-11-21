# Dynamic Concurrency in Long-Horizon Coding Agents: Promises and Pitfalls (arXiv 2610.10263)

Type: source

## Summary

Han Li, HanHaoNing Li, Ziqian Jiang and Yiling Lou (Nanjing University, Central University of Finance and Economics, UIUC) study **dynamic concurrency** — the main agent deciding mid-execution whether, when and how to spawn sub-agents — as an execution policy in frontier coding agents. Submitted 7 Oct 2026, cs.SE, CC BY 4.0.

Setup: three agents with native scaffolds at highest reasoning effort, paired with their native models, chosen July 2026 — Codex multiagent v2 with GPT-5.4, Claude Code Dynamic Workflow (`ultracode`) with Claude Opus 5, Kimi Code AgentSwarm with Kimi K3. Each task run twice per agent, concurrency enabled vs. disabled (sequential), with model, prompt, environment and time budget held fixed. 354 tasks: 226 repository-generation (RepoZero Py2JS 100 + C2Rust 50, ProgramBench 50, NL2Repo 26), 28 LoopsBench sustained-evolution tasks, 100 SWE-bench Verified bounded tasks; sampled at 25% (20% for SWE-bench) per difficulty stratum. Total 2,124 executions, 11.2B recorded tokens, $20,780.02 at standard API rates.

Headline results:

- **Effect size is small and mixed**: task-pass resolution effect ranges from −11.9 to +2.3 percentage points. Claude Code drops 24.0 pp on SWE-bench Verified (83% → 59%) but gains 14.3 pp on LoopsBench (7.1% → 21.4%); Kimi falls 77% → 59% on SWE-bench Verified; Codex is flat on SWE-bench (71% → 71%). McNemar with Holm correction: Claude p=5.08e-7 and Kimi p=0.0132 significant declines; Codex p=0.229 not significant.
- **Cost**: tokens 1.41–3.31× sequential; shell calls rise for every agent/benchmark; runtime rises in 14 of 15 agent-benchmark combinations. Codex spends 24.12M tokens per solved task vs. 7.69M sequential.
- **Longer horizon, better payoff**: mean test-pass delta (averaged over agents) goes from −8.29 pp on RepoZero to −0.04 (NL2Repo), +1.24 (ProgramBench), +4.31 (LoopsBench). ProgramBench has 0% task pass for all agents in both modes.
- **Speedups exist but are rare**: of 366 tasks solved in both modes, concurrency was faster in 102 (27.9%) and ≥20% faster in 46 (12.6%).
- **Unique wins**: concurrency solves tasks sequential mode never solves (e.g. Claude Code 4 LoopsBench tasks exclusive to concurrent mode; on SWE-bench Verified Claude still uniquely solves 5 despite the aggregate loss; Codex uniquely solves 9 in each mode).
- **Delegation scales with difficulty**: mean created sub-agents 6.69 (easy) → 7.53 (medium) → 15.84 (hard); peak overlap 3.66 → 4.61 → 6.70. On hard LoopsBench, Claude Code creates 133.69 sub-agents/task (peak 25.46) and Kimi 67.00 (peak 37.46), while Codex stays at peaks of 1.21–3.00.
- **Temporal styles differ**: first sub-agent at median 4.0% of trace (Codex), 22.1% (Claude), 26.0% (Kimi); median sub-agent overlap fraction 23.9%, 52.7%, 15.6% respectively. Codex spawns sub-agents without any overlap in 24.3% of executions.
- **Failure taxonomy**: from 1,062 concurrent trajectories (κ=0.77), 650 contained failures, 804 pattern instances: task orchestration 229 (28.5%), execution governance 233 (29.0%), global context 75 (9.3%), shared state/merge 267 (33.2%). Largest individual patterns: Fan-out Budget Exhaustion 154 (19.2%), Early Sub-Agent Termination 128 (15.9%), Deliverable Overwrite 120 (14.9%), Artifact Leakage 54 (6.7%).
- **When it helps** (131 matched pairs): complementary parallel work with a main agent that integrates; parallel alternative solutions the main agent selects/combines; independent validation that corrects the main agent.

Practitioner guidance: enable selectively, not by default — long, clearly decomposable, or verification-heavy tasks; budget for multiplied tokens/tool calls and often longer wall time. Limitations: one run per cell, stochastic agents, three harnesses only, ProgramBench near-floor results, annotation subjectivity.

## Evidence

- Study scope, three agents and native models (GPT-5.4 / Claude Opus 5 / Kimi K3), July 2026 configuration — https://arxiv.org/html/2610.10263v1 §3.2 "Studied Agents"; retrieved 2026-11-21.
- Benchmarks, 25%/20% stratified sampling, 354 tasks, 2,124 cells, $20,780.02 — https://arxiv.org/html/2610.10263v1 §3.3 "Benchmarks", Table 1; retrieved 2026-11-21.
- Mode toggles (`multi_agent`, `ultracode`, `swarm_mode`) and controlled conditions — https://arxiv.org/html/2610.10263v1 §3.4 "Experimental Process"; retrieved 2026-11-21.
- Per-agent pass rates, shell calls, time and tokens per benchmark — https://arxiv.org/html/2610.10263v1 §4.1, Table 3; retrieved 2026-11-21.
- −11.9 to +2.3 pp resolution range, 1.41–3.31× tokens, 24.12M vs 7.69M tokens per solved task — https://arxiv.org/html/2610.10263v1 §4.2 "Resource Efficiency"; retrieved 2026-11-21.
- Runtime increase in 14/15 combinations; 102/366 (27.9%) and 46/366 (12.6%) faster cases — https://arxiv.org/html/2610.10263v1 §4.2; retrieved 2026-11-21.
- McNemar/Holm p-values (Claude 5.08348e-7, Kimi 0.0132176, Codex 0.229481) — https://arxiv.org/html/2610.10263v1 §4.1; retrieved 2026-11-21.
- Mean test-pass deltas −8.29 / −0.04 / +1.24 / +4.31 pp — https://arxiv.org/html/2610.10263v1 §4.1; retrieved 2026-11-21.
- Unique-success overlap analysis — https://arxiv.org/html/2610.10263v1 §4.1 "Overlap Analysis", Figure 3; retrieved 2026-11-21.
- Delegation counts and peaks by difficulty and agent — https://arxiv.org/html/2610.10263v1 §5.1, Figure 4; retrieved 2026-11-21.
- Delegation onset medians 4.0/22.1/26.0%, overlap fraction 23.9/52.7/15.6%, 24.3% no-overlap for Codex — https://arxiv.org/html/2610.10263v1 §5.2; retrieved 2026-11-21.
- 1,062 trajectories annotated, 650 with failures, 804 instances, κ=0.77, category and pattern counts — https://arxiv.org/html/2610.10263v1 §6.1–6.2, Table 4; retrieved 2026-11-21.
- 131 matched pairs and three benefit mechanisms — https://arxiv.org/html/2610.10263v1 §7; retrieved 2026-11-21.
- Practitioner guidance (selective enabling) — https://arxiv.org/html/2610.10263v1 §8.1 "Implications"; retrieved 2026-11-21.
- Validity threats: single run per cell, cost-limited repetition, scoped to tested agents/benchmarks — https://arxiv.org/html/2610.10263v1 §8.2 "Threats to Validity"; retrieved 2026-11-21.
- Artifact with manifest, trajectories and codebook — https://arxiv.org/html/2610.10263v1 "Data Availability"; retrieved 2026-11-21.
- Abstract phrasing "13 concurrency specific failure modes, 28 observable patterns" vs. body's "4 main categories, 13 subcategories, 28 patterns" — https://arxiv.org/abs/2610.10263 abstract; retrieved 2026-11-21. Body taxonomy used here.

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

- Per-run variance: every cell is a single execution; no confidence intervals or repeated-run distribution is reported, so the size of the −11.9/+2.3 pp effect relative to sampling noise is unknown. `unknown`
- Whether model capability or harness design drives the differing delegation styles — the authors control models per harness, so model and scaffold effects are confounded by design.
- Cost accounting details (cached vs. uncached tokens, per-provider rate cards) are not reported; only the aggregate $20,780.02.
- Transferability to other harnesses or non-frontier/served open-weight models is untested.
- ProgramBench sits at 0% task pass in both modes, so its +1.24 pp partial-progress signal is near-floor.
- No ablations of concurrency policies (cap on sub-agents, join deadlines) were run, so the guidance on "selective" enabling is not parameterized.
- Annotation of 1,062 trajectories used two of three annotators; single pooled κ=0.77 with no per-category agreement reported.
