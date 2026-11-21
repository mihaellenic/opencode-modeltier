# Don't Build Multi-Agents (Cognition, 2025)

Type: source

## Summary

Cognition's Walden Yan argues against multi-agent architectures for long-running production
agents, framing the post around two principles of "context engineering":

1. **Share context** — share full agent traces, not just individual messages.
2. **Actions carry implicit decisions** — and conflicting decisions carry bad results.

The motivating failure is a "build a Flappy Bird clone" task split across two subagents: one
builds a Super Mario Bros–style background, the other a bird that is not a game asset and does
not move like Flappy Bird's. The orchestrator is left reconciling two miscommunications. Passing
the original task down as well does not fix it, because in a real system the split itself came
from multi-turn conversation and tool calls that carry consequences for interpretation. Even
with full shared context the second failure appears: the two subagents cannot see each other's
work, so styles and assumptions diverge.

The recommended default is a single-threaded linear agent with continuous context. For very
large tasks where the window overflows, the post offers one alternative: a dedicated
context-compression model that reduces action/conversation history to key details, events and
decisions — described as hard to get right, possibly a fine-tuned smaller model (something
Cognition says it has done). Even that eventually hits a limit.

Two worked examples from practice:

- **Claude Code subagents (as of June 2025):** it spawns subtasks but never works in parallel
  with them, and the subagent is usually only asked to answer a question, not write code,
  because it lacks the main agent's context. The gain is that investigative work does not stay
  in the main history, allowing longer traces. Yan calls this a deliberately simple approach.
- **Edit apply models (2024):** coding agents, IDEs and app builders (including Devin) had large
  models emit markdown descriptions of edits and small models rewrite whole files, because that
  was more reliable than emitting a correct diff. It stayed faulty — slight ambiguities caused
  wrong edits. The decision and the application are now more often one model in one action.

Also covered: multi-agent "talking it out" is compared to human merge-conflict resolution, which
the author says agents cannot yet do reliably; OpenAI's swarm and Microsoft's autogen are called
out as pushing the wrong pattern; parallelism is expected to come later, for free, as
single-threaded agents get better at communicating.

## Evidence

- Author and date: "By Walden Yan 2025.06.12" — https://cognition.com/blog/dont-build-multi-agents (header).
- Two principles stated verbatim in the intro list: share context; actions carry implicit
  decisions — (section "Principles of Context Engineering").
- Flappy Bird example: subtask 1 builds a Super Mario Bros–like background, subtask 2 a bird that
  is not a game asset and moves unlike Flappy Bird's — (section "A Theory of Building Long-running
  Agents").
- Principle 1 statement: "Share context, and share full agent traces, not just individual
  messages" — (same section).
- Second failure mode: inconsistent visual styles because subagents cannot see each other's work;
  "Actions carry implicit decisions, and conflicting decisions carry bad results" — (same section).
- Claim that architectures violating the principles should be ruled out by default, while a wide
  space of compliant architectures remains — (same section).
- "The simplest way to follow the principles is to just use a single-threaded linear agent";
  continuous context; overflow risk on very large tasks — (same section).
- Compression model: purpose is to compress history of actions/conversation into key details,
  events and decisions; "hard to get right"; may warrant fine-tuning a smaller model, which
  Cognition says it has done; a limit is still eventually hit — (same section).
- Claude Code characterization: as of June 2025 spawns subtasks, never parallel, subagent usually
  only answers questions rather than writing code, lacks main-agent context; benefit is keeping
  investigative work out of main history; "purposefully simple approach" — (section "Applying the
  Principles → Claude Code Subagents").
- Edit apply models: 2024-era practice of large model producing markdown edit explanations and
  small model rewriting files; failed on slight ambiguities; now more often decision and
  application by one model in one action — (section "Applying the Principles → Edit Apply
  Models").
- Multi-agent discourse claim: agents are not yet able to sustain long-context proactive
  disagreement resolution more reliably than a single agent; in 2025 multi-agent collaboration
  "only results in fragile systems"; no dedicated effort seen on cross-agent context passing —
  (section "Multi-Agents").
- Critiques named: OpenAI swarm and Microsoft autogen "actively push concepts which I believe to
  be the wrong way of building agents" — (section "Principles of Context Engineering").
- Self-limitation: "our theories are likely not perfect", flexibility and humility required —
  (section "Toward a More General Theory").
- Any benchmark numbers, latency or cost measurements: `unknown` — none appear in the fetched text.
- The claimed 2026-04-22 follow-up post revising this view: `unknown` — not part of this source
  and not verified by this fetch.

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

The piece is a position essay: no benchmarks, no failure rates, no measured comparison of
single-threaded agents versus multi-agent ones, so the strength of the two principles rests on
argument and anecdote (Flappy Bird, edit-apply models) rather than data. Open threads:

- What does "share full agent traces" cost in tokens, and where is the crossover point against
  the compression model?
- If conflicting implicit decisions are the core hazard, what test would detect them before the
  merge step — and does the post's own claim that parallelism arrives "for free" have any
  evidence?
- The author states the theory is likely imperfect. A later revision (a 2026-04-22 post, per
  prior notes) is reported to update this view; that document is not this source and was not
  fetched here, so its content remains `unknown` in this page.
