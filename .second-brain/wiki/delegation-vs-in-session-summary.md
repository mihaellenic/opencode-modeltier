# Delegation versus in-session work: summary of the literature search

Type: source

## Summary

A web search on 2026-11-21 collected nine references on when delegating to subagents beats doing everything in one session. They agree that delegation pays off for large, separable, or context-heavy work, and costs more on small or tightly coupled work. The summary was written to interpret the delegation benchmark in `benchmarks/delegation/` (Sol, Terra and GLM-5.3 runs).

Delegation helps when:
- The task is long-horizon (arXiv 2610.10263), breadth-first and read-heavy (Anthropic), or has clean file boundaries with disjoint ownership (Corepass).
- A subtask produces much context (over 1,000 tokens) that the main task does not need, and has clear criteria for what to return (Claude article).
- A reviewer with a clean context checks the writer's work (Cognition 2026).

In-session is better when:
- The task is small or bounded, or the single-agent baseline is already strong (arXiv 2610.10263, Google, Programming the Loop).
- Work is sequential or tightly coupled, or is split by role instead of by context boundary (Google, Claude article, Bytes of Purpose).
- Writers would run in parallel and make conflicting implicit decisions (Cognition 2025).

Token overhead reported: 1.41-3.31x (arXiv 2610.10263), 3-10x (Claude article), about 15x for the research system (Anthropic).

How it fits the local benchmark: GLM-5.3 saved tokens when its solo context reached 1.6M tokens; Sol and Terra cost more with delegation on the same small task. A larger task and a read-only reviewer job are the proposed next tests.

## Evidence

- Raw source: [the saved summary](../raw/2026-11-21-delegation-vs-in-session-summary.md). Claims above come from its sections "Where delegation helps", "Where in-session is better", "How this fits your results" and "What I'd test next".
- Each referenced source has its own page; claim-level locators are on those pages:
  - [arXiv 2610.10263, dynamic concurrency in coding agents](arxiv-2610-10263-dynamic-concurrency-coding-agents.md)
  - [Anthropic, multi-agent research system](anthropic-multi-agent-research-system.md)
  - [Claude, when to use multi-agent systems](claude-when-to-use-multi-agent-systems.md)
  - [Corepass, why read-only subagents fail](corepass-why-read-only-subagents-fail.md)
  - [Cognition, multi-agents: what's actually working](cognition-multi-agents-whats-actually-working.md)
  - [Cognition, don't build multi-agents](cognition-dont-build-multi-agents.md)
  - [Programming the Loop, split-spec experiment](programming-the-loop-split-spec-experiment.md)
  - [Bytes of Purpose, skills or a team of agents](bytes-of-purpose-skills-or-a-team-of-agents.md)
  - [Google, towards a science of scaling agent systems](google-towards-a-science-of-scaling-agent-systems.md)
- The benchmark numbers (GLM-5.3, Sol, Terra) are from local runs recorded in the conversation, not in a saved file: `unknown` locator.

## Related

- Design of the local benchmark: `docs/superpowers/specs/2026-11-21-delegation-benchmark-design.md` (repository, outside this wiki).

## Open questions

- The sources are blog posts, a preprint and vendor write-ups with different models and benchmarks than the local runs; the numbers are indicative only.
- Whether a larger task or a read-only reviewer job changes the local cost result is untested.
- The raw summary says the sources describe Terra's repeated tester resumes as coordination overhead. None of the nine pages say that; the claim is unsupported and was left out of the rules. The raw file is immutable and was not edited.
