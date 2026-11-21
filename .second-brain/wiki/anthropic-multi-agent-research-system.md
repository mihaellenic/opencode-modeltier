# Anthropic: How we built our multi-agent research system

Type: source

## Summary

Anthropic Engineering post (published Jun 13, 2025), written by Jeremy Hadfield, Barry Zhang, Kenneth Lien, Florian Scholz, Jeremy Fox and Daniel Ford, describing the architecture behind Claude's Research feature. The system is an orchestrator-worker design: a LeadResearcher agent plans, saves its plan to Memory (because context is truncated past 200,000 tokens), spawns parallel Subagents, then hands results to a CitationAgent before returning the answer.

Headline result: a multi-agent setup with Claude Opus 4 as lead and Claude Sonnet 4 subagents beat single-agent Claude Opus 4 by 90.2% on an internal research eval. Multi-agent works mainly by spending tokens: on BrowseComp, three factors explained 95% of performance variance, with token usage alone explaining 80%, tool-call count and model choice the other two.

Cost is the catch. Agents use about 4x the tokens of chat interactions; multi-agent systems about 15x. It fits breadth-first, highly parallelizable tasks, or cases where information exceeds one context window; it does not fit domains needing shared context across agents, or many inter-agent dependencies. Most coding tasks have fewer truly parallelizable subtasks than research.

Lessons on delegation and effort: short instructions like "research the semiconductor shortage" produced duplicated work and gaps, so subagents get an objective, output format, tool/source guidance and task boundaries. Effort is scaled explicitly — simple fact-finding is 1 agent with 3–10 tool calls, direct comparisons 2–4 subagents at 10–15 calls each, complex research more than 10 subagents. Parallel tool calling (3–5 subagents in parallel; 3+ tools per subagent) cut research time by up to 90% on complex queries.

Limitations: subagents run synchronously, so the lead cannot steer them mid-flight and one slow subagent blocks the batch; the authors flag asynchronous execution as future work. Evaluation is hard because paths vary, so they rely on outcome-based rubrics, an LLM judge over ~20 seed queries, and human review.

## Evidence

- Published Jun 13, 2025, Engineering team; contributors named at the end of the page. — source URL, header "Published"/"Team" and footer "Contributors". Retrieved 2026-11-21.
- Multi-agent system with Claude Opus 4 lead and Claude Sonnet 4 subagents outperformed single-agent Claude Opus 4 by 90.2% on an internal research eval. — "Benefits of a multi-agent system". Retrieved 2026-11-21.
- Three factors explained 95% of performance variance on BrowseComp; token usage alone explained 80%; the others were number of tool calls and model choice. — "Benefits of a multi-agent system". Retrieved 2026-11-21.
- Upgrading to Claude Sonnet 4 was a larger performance gain than doubling the token budget on Claude Sonnet 3.7. — "Benefits of a multi-agent system". Retrieved 2026-11-21.
- Agents typically use about 4x more tokens than chat; multi-agent systems about 15x more than chats. — "Benefits of a multi-agent system". Retrieved 2026-11-21.
- Poor fit: domains requiring all agents to share the same context or with many inter-agent dependencies; most coding tasks have fewer parallelizable subtasks than research. — "Benefits of a multi-agent system". Retrieved 2026-11-21.
- LeadResearcher saves its plan to Memory because the context window is truncated past 200,000 tokens; a CitationAgent assigns citations before the result is returned. — "Architecture overview for Research". Retrieved 2026-11-21.
- Early agents spawned 50 subagents for simple queries. — "Prompt engineering and evaluations for research agents". Retrieved 2026-11-21.
- Effort scaling rules: 1 agent with 3–10 tool calls for simple fact-finding; 2–4 subagents with 10–15 calls each for comparisons; more than 10 subagents for complex research. — "Prompt engineering and evaluations for research agents". Retrieved 2026-11-21.
- A tool-testing agent rewriting flawed MCP tool descriptions produced a 40% decrease in task completion time for later agents. — "Prompt engineering and evaluations for research agents". Retrieved 2026-11-21.
- Parallelization: 3–5 subagents spun up in parallel by the lead, 3+ tools in parallel per subagent; cut research time by up to 90% for complex queries. — "Prompt engineering and evaluations for research agents". Retrieved 2026-11-21.
- Evals started with about 20 queries; a single LLM judge call scoring 0.0–1.0 plus pass/fail was more consistent than multiple judges. — "Effective evaluation of agents". Retrieved 2026-11-21.
- Human testers found early agents preferred SEO-optimized content farms over authoritative sources such as academic PDFs. — "Effective evaluation of agents". Retrieved 2026-11-21.
- Production practices: resume-from-checkpoint on error, retry logic, full production tracing without monitoring conversation contents, rainbow deployments. — "Production reliability and engineering challenges". Retrieved 2026-11-21.
- Subagents execute synchronously today; asynchronous execution would add coordination, state-consistency and error-propagation complexity. — "Production reliability and engineering challenges". Retrieved 2026-11-21.
- Appendix recommends end-state evaluation for state-mutating agents, summarizing completed phases into external memory, and writing subagent output to a filesystem to pass lightweight references instead of full text. — "Appendix". Retrieved 2026-11-21.
- Actual wall-clock latency, per-query dollar cost, and the absolute score of either system on the internal eval are not on the page — `unknown`.

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

- What was the absolute accuracy of the single-agent baseline (the 90.2% is a relative improvement only)?
- What exactly does the internal research eval measure, and how large is it beyond the ~20-query seed set?
- How does the 4x/15x token multiplier translate to dollar cost per query, and at what task value does it pay off?
- Does the synchronous-subagent bottleneck account for any of the measured latency gap, or is it all parallelism?
- Which prompt-scaling rules (tool-call budgets, subagent counts) transfer to single-agent coding work, given the authors' claim that coding parallelizes poorly?
