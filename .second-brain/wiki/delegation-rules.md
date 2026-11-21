# Rules: delegate to a subagent or continue in-session

Type: query

## Summary

Default: **stay in-session.** Delegate only when a trigger fires and no veto applies. Delegation costs 1.4-3.3x the tokens (3-10x per Anthropic) and rarely saves wall-clock time, so it must buy something else: isolation, a clean-context check, or real parallel work.

**Vetoes (any one: stay in-session)**
1. **Small handoff.** The work you would hand off is under about 30k tokens of reading or tool output, or under about 3 tool calls (about 10k tokens if the child runs on a cheaper model). Judge the work you would hand off, not the size of the whole task.
2. **Shared decisions.** Pieces share types, names, state or sequence, or the next step needs the previous result.
3. **Role split.** Do not hand planning, implementation, tests and review of one feature to different agents. The agent that writes a feature also writes its tests.
4. **Parallel writers on overlapping files** or shared state.
5. **You will read those files anyway.** Do not spawn a read-only agent to locate or summarize files you are about to edit.
6. **Your own odds are good.** Strong single-agent baseline (above about 45% success) on a bounded task.
7. **Speed is the only goal.** Runtime rose in 14 of 15 agent/benchmark pairs in the large study.

**Triggers (any one, with no veto: delegate)**
1. **Context isolation.** A lookup, log scan or exploration will produce 1,000+ tokens (in practice tens of thousands) of mostly irrelevant material, and you can specify a short return (about 5-100 lines).
2. **Your own context is large and growing.** The bar for offloading noisy side work falls as your context grows: below about 100k tokens, only work expected to take 6+ turns; at 150-200k, 2+ turns; above about 250k, from the first turn.
3. **Clean-context review.** A reviewer gets only the diff and criteria and writes nothing. Run the tests yourself anyway; reviewers approved broken code in 14 of 15 runs in one experiment.
4. **3+ independent units on disjoint files**, each big enough that its work exceeds the spawn overhead (about 30-50k tokens of reading per child on the same model). Writable subagents each own their files; you merge once and run the full verification once.
5. **Breadth-first research over independent facets:** 2-4 subagents for a comparison, more only for complex research.
6. **Tool or capability specialization:** 15-20+ unrelated tools, or a task needing a different model's strength.

**How to delegate**
- Brief: objective, output format, tools or sources, boundaries, and the files the child owns.
- Writes stay single-threaded unless file ownership is disjoint. Children contribute intelligence or own whole files.
- Ask for a short report (5 lines or fewer). Verify the result yourself; never accept "done".
- Cap concurrency at about 2-3. Scale the number of agents to the task.

**Check before delegating:** "Will this child's isolated work exceed the cost of briefing it and re-reading the workspace?" If not, do it yourself.

## Evidence

- Vetoes 1, 6, 7 and the bounded-task regression: [arXiv 2610.10263](arxiv-2610-10263-dynamic-concurrency-coding-agents.md) (SWE-bench Verified pass-rate drops; runtime rises); [Google](google-towards-a-science-of-scaling-agent-systems.md) (45% saturation, small SWE-bench declines).
- Vetoes 2 and 3, triggers 1 and 6, "how to delegate" briefs: [Claude guidance](claude-when-to-use-multi-agent-systems.md) (context-centric decomposition, 1,000-token isolation threshold, 15-20+ tools).
- Veto 4 and parallel-writer risk: [Cognition 2025](cognition-dont-build-multi-agents.md); [Programming the Loop](programming-the-loop-split-spec-experiment.md) (62.4% for one agent against 53.9% for a one-coder team, with no wall-clock gain).
- Veto 5, trigger 4, concurrency cap and merge handling: [Corepass](corepass-why-read-only-subagents-fail.md).
- Trigger 3, single-writer pattern, review caveat: [Cognition 2026](cognition-multi-agents-whats-actually-working.md); [Programming the Loop](programming-the-loop-split-spec-experiment.md) (reviewer approvals of broken code).
- Trigger 5 and effort scaling: [Anthropic](anthropic-multi-agent-research-system.md).
- Cost multipliers: [Bytes of Purpose](bytes-of-purpose-skills-or-a-team-of-agents.md) (3.2x cost, 2.6x time); arXiv 2610.10263; Claude guidance; Anthropic.
- Veto 1, trigger 2 and the spawn-overhead figure come from practitioner write-ups, not the nine pages (retrieved 2026-11-21, not ingested as pages): parent-context break-even table and 6+/2+/first-turn cutoffs, [The Infinity](https://theinfinity.dev/articles/subagent-cost-measured) (one developer, 23,747 billed turns); about 54k-token spawn cost, 30-50k break-even on the same model and about 10k on a cheaper one, [Zeeshan Mahmood](https://zeeshank9.com/claude-code-subagent-spawn-cost-break-even-math/) (the author corrected an earlier 436k figure); short tasks (3 or fewer tool calls) do not pay, [FutureCraft](https://futurecraft.pro/blog/claude-code-subagents/); single-question spawns paid back 19% of the time, [TruPath Labs](https://trupathventures.net/labs/research/subagent-roi-audit); delegate volume, not difficulty, [AI//COST](https://aicost.tools/blog/parallel-agents-token-cost/).
- Peer-reviewed work gives no context-size threshold: context rot onset is unstable, with a 90K-character failure that did not reproduce and 299K characters risky only on one model-task pair ([arXiv 2607.17937](https://arxiv.org/abs/2607.17937)); length alone degrades performance 13.9-85% ([arXiv 2510.05381](https://arxiv.org/abs/2510.05381)).

## Related

- [Delegation versus in-session work: summary](delegation-vs-in-session-summary.md)

## Open questions

- The break-even cutoffs come from single-developer data with one caching and pricing setup; treat them as a shape, not exact values. Peer-reviewed work gives no threshold.
- Sources disagree on whether review subagents help (Cognition says yes, Programming the Loop found approvals unreliable); the rule keeps the review but requires running tests.
