The sources agree that delegation pays off for large, separable, or context-heavy work, and costs more on small or tightly coupled work. Your Sol and Terra results fit that pattern.

**Where delegation helps**
- **Long-horizon tasks.** A study of three coding agents (Codex, Claude Code, Kimi Code) ran 2,124 executions with delegation on or off. Delegation helped most on the longest tasks and gave little or negative gains on bounded ones. Claude Code's pass rate fell 24 points on SWE-bench Verified and rose 14 points on the longest benchmark. [arXiv 2610.10263](https://arxiv.org/abs/2610.10263)
- **Complementary parallel work.** In the same study, delegation helped with separable pieces (delivery files and checks next to the core algorithm), with alternative solutions to the same problem, and with independent validation.
- **Breadth-first, read-heavy work.** Anthropic's research system (Opus lead, Sonnet subagents) beat single-agent Opus by 90.2% on its internal research eval. It cites tokens spent as explaining about 80% of the variance. [Anthropic](https://www.anthropic.com/research/multi-agent-research-system)
- **Three situations where multi-agent consistently wins.** Anthropic lists context pollution, parallelizable work, and specialization that improves tool selection. Outside those, "coordination costs typically exceed the benefits". [Claude](https://claude.com/resources/articles/building-multi-agent-systems-when-and-how-to-use-them)
- **Large, noisy side-work.** Delegation works best when a subtask produces over 1,000 tokens of context that the main task doesn't need, and when the subtask has clear criteria for what to return.
- **Writable subagents with disjoint file ownership.** A telemetry study (Corepass) had subagents own separate files in isolated worktrees. It cut wall-clock time by 29–47% on cleanly separable multi-file tasks and added overhead on small or coupled ones. Read-only exploration subagents gave no real gain, because the parent re-read the files anyway. [Corepass](https://www.corepass.com/research/why-read-only-subagents-fail)
- **Clean-context review.** Cognition reports that a reviewer with no shared context catches bugs the coder can't see. It averages 2 bugs per PR, about 58% severe. [Cognition](https://cognition.com/blog/multi-agents-working)

**Where in-session is better**
- **Small or bounded tasks.** A split coding experiment with three parallel coders scored 61.6% on hidden tests against 62.4% for one agent. The split cost $0.167 per run against $0.073. [Programming the Loop](https://programmingtheloop.com/experiments/split-spec/)
- **A subagent team on separable work.** One lead with `coder`, `tester` and reviewer subagents cost $1.92 per run against $0.60 for one agent with skills. It also took 6.5 minutes against 2.5, and the helpers ran one at a time, not in parallel. [Bytes of Purpose](https://blog.bytesofpurpose.com/craft/generative-ai/claude-code-techniques/skills-or-a-team-of-agents)
- **Token cost across the board.** Delegation used 1.41–3.31× the tokens in the 2,124-run study. Anthropic reports 3–10× for equivalent tasks in coding, and 15× for the research system.
- **Sequential, tightly coupled work.** Google/MIT tested 260 configurations. Every multi-agent variant lost 39–70% on a sequential planning benchmark, and each lost 2–15% on SWE-bench Verified. The gain on decomposable financial analysis was +81%. [Google Research](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/)
- **Strong single-agent baselines.** The same work found gains vanish once a single agent succeeds more than about 45% of the time. The authors call it an empirical rule, not a cutoff.
- **Splitting by role.** Anthropic warns against giving the planner, implementer, tester and reviewer to different agents. The handoffs lose context, and in one experiment the agents spent more tokens coordinating than working. Split by context boundary instead.
- **Parallel writers.** Cognition's original argument was that parallel writers make conflicting implicit decisions. In 2026 it says that still holds, and that setups with a single writer plus extra agents contributing intelligence work.

**How this fits your results**
- **GLM-5.3 saved tokens, with same-model subagents.** Its solo context grew to 1.6M tokens, which is the context-protection case. Delegation also gave a small saving in cost.
- **Sol and Terra cost more with delegation.** The task is small, and a solo run was short and cheap, at 46k–77k tokens. The root didn't offload its own work, and each subagent re-read the workspace. That matches the "bounded tasks" and "1.4–3.3× tokens" findings.
- **Terra resumed the same tester up to 4 times.** The sources describe this as coordination overhead.
- **The task favors delegation but is still small.** It has six independent files, which fits the clean-boundary condition, but each piece is tiny.

**What I'd test next**
- A larger task where solo context grows past about 300k tokens.
- A read-only job, such as a separate reviewer that only runs tests.

A plain cost comparison like ours doesn't capture the quality benefits (review, validation) that these sources describe.

The sources are blog posts, a preprint, and vendor writeups, so treat the numbers as indicative. Several used different models and benchmarks from yours.
