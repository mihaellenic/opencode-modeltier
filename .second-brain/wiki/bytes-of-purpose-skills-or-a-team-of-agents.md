# Skills, or a Team of Agents? (BytesOfPurpose)

Type: source

## Summary

Omar Eid compares two ways of giving Claude Code the same three texts (coder, tester, reviewer):

1. **One agent with skills** — the texts installed as skills; one agent loads one when it wants it.
2. **A lead with subagents** — the same texts installed as subagents; a lead hands work out.

Conditions held constant: Opus 5.5 at medium effort for every agent, the same copy of the blog
repo, the same two tasks.

- **Task A** splits into parts: a comparison-table component, its styles, a docs page, tests.
- **Task B** is sequential: parse a run log, then draw a timeline from it.

Each setup ran each task 3 times — 12 runs total. Every run was scored by hidden tests it never
saw, plus a reviewer shown only the diff, blind to which setup produced it.

Results per run:

| | One agent + skills | Lead + subagents |
| --- | --- | --- |
| Cost | $0.60 | $1.92 |
| Wall time | 2.5 min | 6.5 min |
| Output tokens | ~11k | ~46k |
| Lines added | 292–449 | 583–762 |
| Hidden tests passed | 6 of 6 runs | 5 of 6 runs |

So 3.2× the cost and 2.6× the duration; the cost gap held in all six paired runs, on both tasks.
The team also produced roughly twice the code and "thought about five times as much".

Where the money went: every subagent re-reads the repo for itself. Across the team runs, 54–72%
of everything read went to subagents rather than the lead. The work is also largely invisible: in
one team run 49 messages were written, 34 of them by subagents, each surfacing in the terminal as a
single "Done" line. The corresponding one-agent run wrote 12 messages, all on screen.

No parallelism was observed, including on Task A where the split should have helped. The lead
delegated one helper at a time, every run — coder, tester, reviewer, coder again, tester again.

Quality came out roughly even when scored individually: 4.2 to 4.4 out of 5 for both. The reviewer
said the team's code read better, was better tested, and included things nobody asked for. Blind
side-by-side, results split: on the table task the reviewer ranked all three team versions first;
on the timeline task a skills version ranked first and a team version last. One team run failed a
hidden test because it added screen-reader text ("Not available") beside a dash in an empty cell,
while the test wanted the dash alone — counted as a fail per the rule set before the runs.

A small demo (add a `--shout` flag to a script) reproduces the pattern: lead + two subagents, $0.07
in 40s; one agent with two skills, $0.05 in 22s; both passed. A dark-mode-toggle demo ran 4 min 12 s
versus 1 min 21 s. The lead's own closing line in the small demo — that it had not run the tests
itself, so the result came from the tester's report — is presented as the "understanding cost" in
its own words.

Guidance: skills when the job is a side task inside your own work and you want to follow along;
subagents when the same job runs repeatedly in batches and each specialist needs narrow tools.
Author's own caveat: three runs a side and one reviewer cannot settle quality.

## Evidence

- Design: three texts installed once as skills, once as subagents; "Opus 5.5 at medium effort",
  same repo copy, two tasks, 3 runs each, 12 runs total; hidden tests plus a blind diff-only
  reviewer — https://blog.bytesofpurpose.com/craft/generative-ai/claude-code-techniques/skills-or-a-team-of-agents,
  sections "The urge" and "The experiment"; retrieved 2026-11-21.
- Task A (comparison-table component, styles, docs page, tests) and Task B (parse a run log, draw a
  timeline) — section "The experiment".
- Cost/time/tokens/LOC/tests table: $0.60 vs $1.92, 2.5 vs 6.5 min, ~11k vs ~46k output tokens,
  292–449 vs 583–762 lines added, 6 of 6 vs 5 of 6 runs — section "What it cost" (table).
- "3.2 times as much" cost, "2.6 times" duration, gap held in all 6 pairs — section "What it cost".
- No parallelism: "The lead handed work to one helper at a time, every run: coder, tester, reviewer,
  coder again, tester again. Nothing ran at once." — section "What it cost".
- 54–72% of reads went to subagents; five times the thinking; about twice the code — section
  "Where the money went".
- 49 messages, 34 from subagents, each a single "Done" line; one-agent run 12 messages — section
  "Where the money went".
- Quality 4.2–4.4 out of 5; reviewer comments on reading better, better tested, unasked-for
  features; pairwise split by task — section "Was the work better?".
- Failed run cause: "Not available" screen-reader text beside a dash; test expected the dash alone
  — section "Was the work better?".
- Pros/cons and "pick it when" guidance; one-agent con is context filling with everything read;
  subagent pro is narrow per-specialist tools — section "Pros and cons" (table).
- Dark-mode demo 4 min 12 s vs 1 min 21 s — section "Where the money went" (image caption).
- `--shout` demo: $0.07/40 s vs $0.05/22 s, both tests passed — section "See it for yourself".
- Task B component demo: team $1.86 and 7.8 min, skills $0.56 and 2.4 min, both passed all 8
  hidden tests — section "Play with what they built".
- Author's limitations: "Three runs a side and one reviewer can't settle quality" — section "What I
  take from it".
- Publication date, per-run variance ranges within each setup, and the repo size: `unknown` —
  not present in the fetched text.
- Cached-token or read-token totals in absolute numbers (only percentage shares given): `unknown`.

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

- With 12 runs on one repo and one model (Opus 5.5, medium effort), how much of the 3.2× is
  re-reading versus re-reasoning? The post gives a percentage of reads, not token counts.
- Would explicit instruction to run subagents concurrently change the 2.6× time figure, and at what
  coordination cost?
- The single hidden-test failure is a spec-compliance slip (extra accessible text), not a
  correctness failure; would a stricter or larger test suite separate the setups?
- Does the cost gap hold on a repo large enough that a single agent's context actually fills, which
  is the stated con for the skills approach?
- Are the $1.86/7.8 min figures in the Task B component section from a separate run than the 6.5
  min average, and how do they reconcile? Not stated.
