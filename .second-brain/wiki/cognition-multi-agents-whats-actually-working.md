# Multi-agents that work: single-threaded writes, clean-context review

Type: source

## Summary

Cognition blog post by Walden Yan, dated 2026-04-22, revisiting "Don't Build Multi-Agents" (his post from roughly 10 months earlier, referenced as cognition.ai/blog/dont-build-multi-agents). The earlier argument was that parallel agents make conflicting implicit choices about style, edge cases and code patterns, so most teams should not build multi-agent systems. That still holds for parallel-writer swarms: the author says most ideas in that space see no meaningful adoption. What changed is a narrower class of setups in which several agents contribute intelligence to a task while **writes stay single-threaded**.

Reasons given for the shift: models are more naturally agentic (tool use, awareness of their own context limits, distilling context for collaborators), and agent usage in Cognition's largest enterprise segment grew roughly 8x over six months. Push factors are bottlenecks in managing, planning and reviewing many agents; pull factors are cost, with a "Mythos class" of larger models on the horizon. The author dismisses the demo wave (200k-LOC web browser, 100k-LOC C compiler, 10k+ iteration training-script optimisation) as sharing a simple verifiable success criterion that real software lacks.

Three experiments:

1. **Clean-context code-review loop.** Devin Review finds an average of 2 bugs per PR on PRs written by Devin, about 58% of them severe (logic errors, missing edge cases, security vulnerabilities). Looping review cycles keeps finding new bugs, which costs time; Devin and Devin Review now iterate natively so most bugs are fixed before a human opens the PR. Counterintuitively it works best when coder and reviewer share **no** context: the reviewer reasons backward from the diff without the spec, can question bad user instructions, and avoids Context Rot — a long-running coder accumulates hours of repo reads, commands and dead ends that dilute attention. The bridge back matters: the coding agent must filter review findings against its broader context to avoid loops and out-of-scope work. Conclusion: clean context sharpens a generator-verifier loop, but synthesis with the overall context keeps it coherent.

2. **"Smart friend" escalation.** A cheaper primary model calls a stronger model as a tool. Tried in Windsurf with SWE-1.5 (950 tok/sec sub-frontier model, October launch) plus Sonnet 4.5 for planning; that recovered part of the performance gap cheaply. It did not really work: SWE-1.5's gap to Sonnet 4.5 was widest exactly where the pattern needs strength — knowing when to escalate and what to ask. The quality ceiling was set by the primary. Two engineered fixes: for the weaker model, force at least one consult or use domain-prescriptive rules (e.g. always call on merge conflicts), and share a fork of the full context with broad questions ("what should I do?"); for the strong model, over-scope the answer — tell the primary to go read a missing file and come back, or volunteer guidance the primary did not ask for. SWE-1.6 narrowed the gap enough to pay off but is still short; the author believes this is a training problem. Across **frontier** models it did work: Claude and GPT paired in production for a meaningful stretch produced real gains on the trickiest scenarios, with different tuning problems — routing to whichever model is better at a sub-task (debugging, visual reasoning, test writing) rather than escalating on difficulty.

3. **Manager and child Devins.** A manager Devin decomposes a larger task, spawns child Devins, and coordinates via an internal MCP; live in Devin today for work on the scale of a feature spanning ten PRs or a migration across a dozen services. It needed more context engineering than expected: managers trained on small-scope delegation are overly prescriptive when they lack codebase depth; agents assume shared state with children that does not exist; children do not report discoveries upward by default, so cross-agent messages must be actively routed. Unstructured swarms of negotiating agents are called "mostly a distraction"; the practical shape is map-reduce-and-manage.

What works: a single writer augmented by intelligence-only agents — clean-context reviewer, frontier smart friend, manager coordinating scope. Open problems are all communication problems: when a weaker model should escalate, how a child surfaces a discovery that should change siblings' work, and how to transfer context without drowning the receiver. Prompting gets partway; the author expects training to close the rest. Stated direction: intelligence injected at every SDLC stage as a coordinated system that scales human taste, not a swarm of autonomous actors.

## Evidence

- Byline "By Walden Yan 2026.04.22"; opening line refers to "10 months ago, I wrote Don't Build Multi-Agents" — https://cognition.com/blog/multi-agents-working (header, opening paragraph).
- "most of the sexy ideas in that space still don't see meaningful adoption"; the durable pattern is "multiple agents contribute intelligence to a task while writes stay single-threaded" — same URL, opening section.
- Original two principles: share as much context as possible; actions carry implicit decisions — same URL, section "A Refresher on Context Engineering".
- Read-only subagents (web search, code search, Deepwiki in Devin) "mostly resemble tool calls rather than true multi-agent collaboration" — same URL, same section.
- ~8x Devin usage growth over six months in the largest enterprise segment — same URL, section "What Changed in the Last 10 Months".
- Demos cited: 200k LOC browser (cursor.com/blog/scaling-agents), 100k LOC C compiler (anthropic.com/engineering/building-c-compiler), 10k+ iterations (github.com/karpathy/autoresearch) — same URL, same section.
- "average of 2 bugs per PR, of which roughly 58% are severe (logic errors, missing edge cases, security vulnerabilities)" — same URL, section "1) The Code-Review-Loop that's so stupid it shouldn't work".
- Review works best with no shared context; Context Rot cited to trychroma.com/research/context-rot — same URL, same section.
- Communication bridge filtering findings to avoid looping and out-of-scope work — same URL, same section, "Takeaways".
- SWE-1.5 at 950 tok/sec, paired with Sonnet 4.5 for planning — same URL, section "2) Large, expensive models are back - introducing 'Smart Friend'".
- "SWE 1.5 was not good enough at being the primary model for this setup to really work"; SWE-1.6 at "Opus-4.5 level performance on SWE-bench" — same URL, subsection "What Actually Happened with Smart Friend".
- Claude and GPT run together in production "for a meaningful stretch"; delegation becomes "a capability router rather than a difficulty escalator" — same URL, same subsection.
- Manager Devin decomposing work, spawning child Devins, coordinating through an internal MCP; live in Devin today — same URL, section "Looking Ahead: Higher-Level Delegation".
- Three manager failure modes (over-prescriptive, assumed shared state, no default cross-agent messaging) — same URL, same section.
- Unstructured swarms "mostly a distraction"; shape is "map-reduce-and-manage" — same URL, same section.
- Closing list of open problems framed as communication problems — same URL, section "What We Know Today".
- Footnote 1: Anthropic published a related multi-agent research post "the next day"; footnote 2: Anthropic's "advisor strategy" beta — same URL, footnotes.
- Exact wall-clock date of the 2025 predecessor post, and any measurement methodology for the 2-bugs/58% figures (sample size, PR count, time window): `unknown`.
- Independent reproduction of any figure: `unknown` (none attempted here).
- Retrieved 2026-11-21.

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

- Vendor blog with internal data; the 2 bugs/PR and 58%-severe numbers have no published sample or methodology.
- Whether the 8x enterprise growth is Devin sessions, tokens, seats or spend — not stated.
- Frontier-pairing gains ("real gains in the trickiest scenarios") are unquantified, so not comparable to the review-loop numbers.
- If escalation is a training problem, does tuning a small model to escalate generalise, or is it domain-prescriptive rules in disguise?
- Manager/child coordination reportedly still improving; no failure rates or scale limits given.
- Nothing here is independently reproduced.
