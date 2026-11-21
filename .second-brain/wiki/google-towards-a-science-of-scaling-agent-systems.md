# Google/DeepMind: scaling principles for agent architectures (260-configuration study)

Type: source

## Summary

Controlled comparison of five coordination topologies — single-agent (SAS) plus Independent, Centralized, Decentralized, Hybrid — across six agentic benchmarks, three LLM families, and N=260 configurations, with tools, prompts and compute standardized to isolate architectural effects.

Setup: nine models spanning Intelligence Index 42–71 (GPT-5-nano/mini/5; Gemini 2.0 Flash, 2.5 Flash, 2.5 Pro; Claude Sonnet 3.7/4/4.5), giving 45 configurations per benchmark for BrowseComp-Plus, Finance Agent, PlanCraft and Workbench, and 40 each for SWE-bench Verified and Terminal-Bench (Sonnet 3.7 deprecated, so 8 models). Compute is matched by capping total iterations: MAS teams get fewer per-agent iterations, SAS gets proportionally more reasoning rounds. Tool counts range over {2,3,4,5,7,16}. Instance counts differ sharply — 50–100 per configuration on four benchmarks, 20-instance subsets on the two Docker-based coding benchmarks.

Per-benchmark relative change vs SAS:

- Finance Agent (decomposable): Centralized **+80.8%** (0.631 vs 0.349), Decentralized +74.5%, Hybrid +73.1%.
- PlanCraft (sequential planning): all MAS variants degrade — Hybrid −39.1%, Decentralized −41.5%, Centralized −50.3%, Independent **−70.0%**.
- Workbench (16 tools): Decentralized +5.6% (0.664 vs 0.629); Centralized and Hybrid −1.2%.
- BrowseComp-Plus: Decentralized +9.2% (0.347 vs 0.318), Centralized +0.2%, Independent −35%.
- SWE-bench Verified (SAS mean 0.522): Hybrid **−2.1%** (0.511), Centralized −3.1% (0.506), Decentralized −5.4% (0.494), Independent −14.9% (0.444).
- Terminal-Bench (SAS 0.344): Independent +1.7% (0.350), Centralized −19.2% (0.278).

Aggregate: overall mean MAS improvement **−0.3%** (95% CI [−58.7%, +77.2%], σ=37.5%) — i.e. no universal benefit, only domain-specific trade-offs.

The most robust finding is capability saturation: once the single-agent baseline exceeds **~45%**, additional agents yield negative returns (single-agent-baseline coefficient β=−0.236, p=0.004; survives cluster-robust inference and Holm–Bonferroni, p=0.018). Caveats: the threshold is corroborated by a 94% match rate across all 16 model×benchmark cells on SWE-bench Verified and Terminal-Bench (p<0.001, binomial), but those cells use n=20 instances, and per-cell bootstrap 95% CIs are typically ±20 percentage points — pairwise comparisons are underpowered.

Reliability: trace-level error amplification is 17.2× for Independent (95% CI [14.3, 20.1]) versus 4.4× for Centralized ([3.8, 5.0]), with Hybrid 5.1× and Decentralized 7.8×; centralized orchestrators act as validation bottlenecks. The paper itself notes that, after controlling for other coordination metrics, error amplification is *not* significant (β=0.014, p=0.658) — efficiency and overhead explain more of the variance.

Tool-heavy tasks: a tool-coordination trade-off (efficiency×tools β=−0.096, p=0.002, survives Holm correction at p=0.026), driven by coordination overhead — 58% (Independent) to 515% (Hybrid) extra token budget. Significance caveat: the separate overhead×tools interaction (β=−0.033) is p=0.211 in the six-benchmark model and is reported only as a directional pattern; it is significant (p<0.001) under naive OLS on the four-benchmark subset, i.e. it depends on specification.

Predictive model: mixed-effects regression on measurable task/coordination features reaches cross-validated R²=0.373 (±0.170) with the Intelligence Index and R²=0.413 (±0.130) with the task-grounded Agentic Capability Index, and selects the best architecture for 87% of held-out configurations (relative selection only; absolute cross-domain prediction is weaker).

## Evidence

- Study scope, model roster, config counts, matched-iteration compute, tool-count range, instance counts: https://arxiv.org/html/2512.08296v3 — §4.1 Setup (Benchmarks; LLMs and Intelligence Scaling); retrieved 2026-11-21.
- Per-benchmark deltas with absolute means (Finance, Workbench, BrowseComp-Plus, PlanCraft, SWE-bench Verified, Terminal-Bench): same URL — §4.2 Main Results, "MAS exhibits domain-dependence with architectural variation", and Figure 2 caption; retrieved 2026-11-21.
- Aggregate −0.3% mean improvement, 95% CI [−58.7%, +77.2%], σ=37.5%: same URL — §4.2, paragraph beginning "Aggregating across all six benchmarks"; retrieved 2026-11-21.
- 45% capability ceiling, β=−0.236, p=0.004: same URL — §1 Introduction and §4.3 "Intelligence Shows Linear Positive Effect"; cluster-robust and Holm results in §4.5; retrieved 2026-11-21.
- 94% match rate across 16 model×benchmark configurations, n=20 per cell, ±20 pp bootstrap CIs: same URL — §5 Limitations (v) and §4.5 "Cluster-robust inference"; p<0.001 binomial test stated in §5; retrieved 2026-11-21.
- Error amplification 17.2× [14.3, 20.1] vs 4.4× [3.8, 5.0]; Hybrid 5.1×, Decentralized 7.8×, SAS 1.0×: same URL — §4.4 "Error absorption mechanisms" and Table 5; retrieved 2026-11-21.
- Non-significance of error amplification after controls (β=0.014, p=0.658; interaction p=0.332): same URL — §4.3 "Error Amplification Exhibits Architecture-Dependent Catastrophic Failure Modes"; retrieved 2026-11-21.
- Overhead percentages (58/263/285/515%) and tool-coordination coefficients incl. β=−0.033, p=0.211 and 4-benchmark OLS p<0.001: same URL — §4.1 "Agent Architectures and Complexity" and §4.3 "Overhead Scales Non-Linearly…"; retrieved 2026-11-21.
- R² values (0.373 ±0.170; 0.413 ±0.130; train 0.463/0.481), 87% held-out architecture accuracy: same URL — §4.3 "Regression Model Achieves Cross-Validated R²=0.413…"; retrieved 2026-11-21.
- Abstract-level claims (+80.8% to −70.0%, 260 configurations, R²): https://arxiv.org/abs/2512.08296 — Abstract; retrieved 2026-11-21.
- Author list, v1 9 Dec 2025 / v3 8 Apr 2026, no venue listed: same abstract page — Submission history; retrieved 2026-11-21.
- Preprint status: no journal/conference venue is stated on the arXiv page or in the HTML version — `unknown`; retrieved 2026-11-21.
- Blog summary states **180 configurations across four benchmarks**, R²=0.513, "+81%", "-70%" and 17.2× vs 4.4×: https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/ — blog body ("Defining 'agentic' evaluation"; "A predictive model for agent design"), dated 28 Jan 2026; retrieved 2026-11-21. These numbers predate arXiv v3 (260 configs, six benchmarks, R²=0.373/0.413) and disagree with it.

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

- Preprint only: arXiv v3 (Apr 2026) lists no venue, while secondary write-ups describe it as published — the venue claim is `unknown`/unverified here.
- Matched *iteration* budget is not matched *token/dollar* budget in the wild; overhead of 58–515% means real deployments pay 1.6–6.2× tokens at matched performance. Do the relative conclusions survive production cost budgets?
- SWE-bench Verified and Terminal-Bench use 20-instance subsets with ±20 pp per-cell CIs — how much of the "small decline" versus "−19.2% centralized" result is sampling noise?
- The 45% saturation threshold is fitted on six benchmarks that are themselves correlated; whether it transfers to other domains (embodied, long-horizon, multi-user) is untested.
