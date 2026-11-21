# Anthropic: when multi-agent systems pay for themselves

Type: source

## Summary

Anthropic's guidance on the orchestrator-subagent pattern, framed as a decision framework rather than an endorsement. The headline position: multi-agent is usually applied where a single agent would do better, and teams have spent months building elaborate architectures only to find improved prompting matched them.

**Three situations where multi-agent wins:**

1. **Context protection.** Subagents isolate context. Payoff conditions stated: the subtask generates high context volume (more than 1,000 tokens) while most of it is irrelevant to the main task; the subtask is well-defined with clear criteria for what to extract; the operation is a lookup/retrieval that requires filtering before use. Worked example: a support agent with order-history lookups injects 2,000+ tokens of noise, while a lookup subagent returns a 50-100 token summary.
2. **Parallelization.** A lead agent decomposes a query into independent facets, runs subagents concurrently, then synthesizes. Cited as valuable for search/research: better accuracy via a larger explored information space. The stated primary benefit is thoroughness, not speed — parallelism cuts total work time versus sequential execution, but multi-agent runs often take longer overall than single-agent because total computation is much higher.
3. **Specialization.** Three signals for tool-set specialization: quantity (often 20+ tools), domain confusion (tools spanning unrelated domains), and degraded performance on existing tasks after adding tools. Also system-prompt specialization (conflicting personas) and domain-expertise specialization. Example: a 40+ tool integration agent mis-selecting among CRM/marketing/messaging endpoints; split into agents with 8-10 tools each plus an orchestrator. Caveat: routing complexity and prompt maintenance grow; works best when domains are cleanly separable and routing is unambiguous.

**Token overhead:** multi-agent implementations typically use **3-10x more tokens** than single-agent for equivalent tasks, from duplicated context, coordination messages, and summarization at handoffs.

**Decomposition: context-centric beats problem-centric.** Splitting by type of work (one agent writes features, another tests, a third reviews) causes constant handoff loss — the "telephone game." Splitting by context boundary means the agent doing a feature also does its tests. One experiment with role-specialized agents (planner, implementer, tester, reviewer) spent more tokens coordinating than working. Good boundaries: independent research paths, separate components with clean interfaces, blackbox verification. Bad boundaries: sequential phases of the same work, tightly coupled components, work needing shared state.

**Signals a single agent is outgrown:** routinely large context use with degrading performance (noting compaction is reducing this limit); 15-20+ tools, where the Tool Search Tool is recommended first as it can cut token usage up to 85%; naturally parallelizable subtasks. Explicitly framed as shifting guidelines, not fundamental constraints.

**Verification subagent** is called the pattern that consistently works, because verification transfers little context. Main failure mode is the "early victory problem" — declaring pass after one or two tests. Mitigations: concrete criteria, comprehensive checks, negative tests, explicit full-suite instructions.

**Final checklist:** (1) genuine constraint exists that multi-agent solves (context limits, parallelization, specialization); (2) decomposition follows context, not problem type; (3) clear verification points exist that validate work without full context. Closing advice: start with the simplest approach that works and add complexity only on evidence.

## Evidence

- Multi-agent = multiple LLM instances with separate conversation contexts, coordinated through code; article scopes itself to the orchestrator-subagent pattern. — URL, "What is a multi-agent system?"
- Teams have built multi-agent systems where a single agent would perform better; some invested months before improved prompting on a single agent gave equivalent results. — URL, "What is a multi-agent system?"
- "In our testing, multi-agent implementations typically use 3-10x more tokens than single-agent approaches for equivalent tasks." Overhead from duplicated context, coordination messages, result summarization. — URL, "The case for starting with a single agent"
- Context protection is most effective when a subtask generates more than 1,000 tokens of mostly irrelevant context, is well-defined, and is a lookup/retrieval needing filtering. Example: 2,000+ token order history versus a 50-100 token summary injected into the main agent. — URL, "Context protection"
- Parallelization: decompose into independent facets, run concurrently, synthesize. Benefit stated as thoroughness, not speed; often longer total execution time than single-agent. — URL, "Parallelization"
- Tool-specialization signals: 20+ tools, tools across unrelated domains, adding tools degrades existing tasks. — URL, "Tool set specialization"
- Integration example: single agent with 40+ tools versus per-platform agents with 8-10 tools each plus an orchestrator. — URL, "Specialization"
- Outgrown signals: approaching context limits (compaction reduces this), 15-20+ tools (Tool Search Tool first; "up to 85%" token reduction claimed, linking to Anthropic's advanced-tool-use post), parallelizable subtasks; "practical guidelines, not fundamental constraints." — URL, "Outgrowing single-agent architectures"
- Problem-centric decomposition (features / tests / review) creates coordination overhead; context-centric means one agent owns a feature and its tests. Role-specialized experiment (planner, implementer, tester, reviewer) spent more tokens coordinating than working. — URL, "Context-centric decomposition"
- Recommended boundaries: independent research paths, clean interface components, blackbox verification. Avoid: sequential phases of same work, tightly coupled components, shared state. — URL, "Context-centric decomposition"
- Verification subagent works because it needs minimal context transfer; "early victory problem" mitigations listed. More capable orchestrators (Claude Opus 4.5 named) increasingly evaluate subagent work without a separate verifier. — URL, "The verification subagent pattern"
- Three-item decision checklist and "start with the simplest approach that works." — URL, "Choosing between single-agent and multi-agent systems"
- Article metadata: category Best practices, products Claude Platform and Claude Code, dated January 23, 2026, 17 min read; written by Cara Phillips with four contributors. — URL, page header and "Acknowledgements"
- Retrieval: page fetched 2026-11-21. No benchmark methodology, sample sizes or eval scores published in the article — `unknown`.

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

- No methodology, eval set, or sample size accompanies the 3-10x token figure or the "up to 85%" tool-search figure; both are vendor-reported without conditions.
- The 1,000-token context threshold and 20+ tool thresholds are asserted as observations, not measured breakpoints; no data on where quality actually degrades.
- The role-specialized "telephone game" experiment is described qualitatively — no token counts, task set, or comparison baseline.
- No cost model: whether 3-10x tokens is worth it depends on price and latency, which the article does not quantify.
- Effect of model generation is acknowledged ("thresholds will shift") but never bounded — unclear how much of the guidance survives a model upgrade.
- Verification-subagent reliability is not measured; the "early victory" mitigations are proposed, not evaluated.
- It is vendor guidance describing the vendor's own product patterns, not a controlled study.
