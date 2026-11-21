# Programming the Loop SPS: splitting a feature across coding agents vs one agent

Type: source

## Summary

Controlled experiment `SPS` (published 26 Oct 2026) by Garry Meaburn / Programming the Loop, testing whether a planner that splits a feature into parts for several coders working at the same time beats one agent, and whether giving each coder only its own part's requirements loses detail at the joins. 144 runs, 6 runs per feature per setup, 6 features, agents: Codex CLI 0.157, hosted `gpt-5.6-luna` at medium reasoning effort in every agent and subagent; teams via Codex subagents (`multi_agent_v2`), up to 4 agents at once so up to 3 coders in parallel, each run in a fresh copy of the open-source Java shop `shopizer`.

Four setups:

- **One agent** — gets the task and does it.
- **Team, one coder** — planner (no code edits) briefs one coder, fresh reviewer checks, one fix round; task in repo, read by coder and reviewer.
- **Split, parts only** — planner writes one brief per part (behaviour, owned files, every applicable requirement in the task's exact words, what other parts provide); one coder per part, all at once, each reading only its brief; fresh reviewer reads the whole task and whole change; one fix round routed to the owning coder.
- **Split, whole task** — same, but every coder reads the whole task first, then its own brief.

Task set: the six features from the earlier swarm-tax experiment, unchanged — discount codes, quantity price tiers, wishlist, back-in-stock alerts, product questions with moderation, cart limits. Each feature has 13–16 hidden acceptance tests the agents never see. Score = share of hidden tests passed.

Pass rates (mean over features): one agent **62.4%**, team with one coder **53.9%**, split parts-only **61.6%**, split whole-task **52.9%**. H1 (parts-only − one agent) = −0.8 pts, 95% CI −11.5 to +9.3, Holm p 1.0; H2 (whole task − parts only) = −8.7 pts, CI −20.6 to +3.2, p 0.60; H3 (whole task − one-coder team) = −1.0 pt, CI −12.4 to +9.8, p 1.0. All three: no measurable difference.

Cost per run: $0.073 / $0.117 / $0.167 / $0.183 (same setup order). Cost per hidden test passed: $0.008 / $0.015 / $0.019 / $0.024. Median time per run: 2.3 / 3.9 / 3.8 / 3.7 minutes — the split teams ran all three coders concurrently in every run yet saved no wall-clock time; planning, review and the fix round consumed the gain.

**Planner-field propagation:** in the parts-only split, every field name and status code each task stated appeared in the planner's briefs, and 88% of them reached the code — more than in any other setup (one agent 84%). Requirement fidelity through the hand-off did not raise the score; failures were mostly behavioural (rounding, ordering, which records count), not naming.

**New failure mode — parts that don't fit:** the application would not start (so no hidden test could pass, run scores 0%) in 4 of 72 split runs, 1 of 36 one-coder team runs, 0 of 36 one-agent runs. Causes: two same-named controllers from different coders; a class one coder depended on that another never registered (the reviewer approved this run); twice a single coder's own wiring mistake nobody caught because no agent started the whole app.

**Reviewer signal:** 14 of 15 final reviewer approvals went to changes that failed hidden tests (one-coder team 4/4, parts-only 5/6, whole-task 5/5). Agents claimed success while hidden tests failed in 28–34 of 36 runs in every setup.

Stated limits: one model at one effort level, six moderately sized features in one Java codebase, team instructions written by the author; a gap under about 15 points would usually not be detected; "read only your part" was an instruction verified afterwards from coder commands; start-up failure causes come from post-hoc checks.

## Evidence

- Experiment id `SPS`, 144 runs, Codex CLI 0.157, `gpt-5.6-luna` medium effort — source URL, header block ("Experiment", "Runs", "Agents"); retrieved 2026-11-21.
- Four setups described; split = planner briefs 3 coders, concurrent — source URL, §Set-up, "Four setups" table; retrieved 2026-11-21.
- Six features, 13–16 hidden acceptance tests each, 6 runs per feature per setup — source URL, §Set-up, "The tasks" and "Scoring"; retrieved 2026-11-21.
- Mean pass rates 62.4% / 53.9% / 61.6% / 52.9% — source URL, §Results per-feature table, "Mean over features"; retrieved 2026-11-21.
- Hypothesis table H1 −0.8 (−11.5 to +9.3, Holm p 1.0), H2 −8.7 (−20.6 to +3.2, p 0.60), H3 −1.0 (−12.4 to +9.8, p 1.0) — source URL, §Results, "Hypotheses"; retrieved 2026-11-21.
- Cost per run $0.073/$0.117/$0.167/$0.183; per passed test $0.008/$0.015/$0.019/$0.024; median times 2.3/3.9/3.8/3.7 min — source URL, §Results, "Cost" table; retrieved 2026-11-21.
- 88% planner-field propagation in parts-only vs 84% for one agent; failures mostly behavioural — source URL, §Results, "Good briefs weren't enough"; retrieved 2026-11-21.
- Start-up failures 4/72 split, 1/36 one-coder, 0/36 one-agent; causes listed — source URL, §Results, "A new failure: parts that don't fit" and finding `SPS-2`; retrieved 2026-11-21.
- Reviewer approvals 14/15 on failing code; success claims in 28–34 of 36 runs — source URL, finding `SPS-3` and §Results, "The reviewer still approved broken code"; retrieved 2026-11-21.
- Limits as listed — source URL, §Limits; retrieved 2026-11-21.
- Number of split runs where coders worked concurrently: all 72 — source URL, §Results, "The split happened, and didn't help"; retrieved 2026-11-21.
- Full cost breakdown by token type, per-feature variance explained, token counts — `unknown` (not on this page).

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

- Single model (`gpt-5.6-luna`), medium effort only — does the result hold for a stronger or cheaper model, or higher effort?
- One Java codebase (`shopizer`) and six author-chosen features — generalisation to other stacks and feature shapes is untested.
- Team instructions were written by the experiment author; results may depend on their quality.
- With six features, effects under about 15 points are undetectable; the "no difference" verdict is a failure to detect, not proof of equality.
- Would a mandatory build-and-start step (proposed, not run) remove the parts-don't-fit failures at acceptable cost?
- Do larger features, where one agent's context fills, change the trade-off?
- Was the per-feature spread (e.g. cart limits +77.4% whole-task vs 50.0% one agent) signal or noise at n=6?
