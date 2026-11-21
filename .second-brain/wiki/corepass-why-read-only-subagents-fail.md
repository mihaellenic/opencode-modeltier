# Read-only subagents don't speed up the parent; file-owned writable forks do (Corepass, Nov 2026)

Type: source

## Summary

Corepass (vendor of Remy) measured whether delegated subagents break the serial bottleneck in multi-agent coding. Claimed scope: **85 DeepSWE trials** — a 25-trial exploration over 8 delegation architectures, then a pre-registered 60-trial repeated-measurement study (4 conditions × 3 rounds × 5 tasks: `adaptix`, `igel`, `tengo`, `testem`, `true-myth`). Model: `deepseek-v4p1-flash` at `effort: low`. Primitives wired into `remy-benchmark-exec`: `agent`, `await_task`, `list_tasks`, plus three subagent types — `code-explorer` (cold start, read-only), `fork-ro` (full transcript fork, read-only), `fork` (full fork, full write tools, isolated git worktree).

Results, 3 rounds × 5 tasks combined: parent total reads baseline **1,002**, `code-explorer` **854** (−15%), `fork-ro` **972** (−3%), `v4 + merge tool` **788** (−21%). Parent edits: baseline **315**, `code-explorer` **429** (+36%), `fork-ro` **504** (+60%), `v4` **149** (−53%) with **301** subagent edits. Read-only delegation does not reduce what the parent reads before editing — the parent must still open files to get exact line ranges and character-exact `old_string` targets for `edit_file`. Partial summaries instead increased trial-and-error edits.

Context inheritance bought nothing: across 12 matched pairs, `fork-ro` **12,308s** vs `code-explorer` **12,339s** (±0%, faster in 5/12, permutation *p* = 0.86). Cost per valid trial: **$0.620** vs **$0.504** (+23%), vs **$0.473** single-agent baseline (+31%) — every fork re-bills the parent transcript.

Only the writable file-owned architecture won: `v4 + merge tool` vs baseline over 11 clean matched pairs, **11,418s vs 13,893s** (−18%), 7/11 wins, *p* = 0.10 ("promising" by their pre-registered verdict), cost **$0.595**/valid trial (+26%). Per task (`v4` vs baseline median): `tengo` **1,128s vs 2,127s** (−47%), `testem` **678s vs 955s** (−29%), `true-myth` **605s vs 657s** (−8%), `adaptix` **1,835s vs 1,755s** (+5%, tightly coupled), `igel` **643s vs 545s** (+18%, ~9 min task, startup cost dominates). Pass rate: `v4` 13/15 (13/14 clean) vs baseline 10/15 (10/11 clean).

Measurement trap: an early cut counted only `read_file` calls and concluded read-only subagents cut parent reading 46%; including shell reads (`cat`, `sed -n`, `grep`, `head` inside `run_command`) dropped it to 3–15%.

## Evidence

- Study scale and design: 85 DeepSWE trials total = 25-trial Phase 1 exploration over 8 delegation architectures + 60-trial pre-registered Phase 2 (4 conditions × 3 rounds × 5 tasks). Locator: https://www.corepass.com/research/why-read-only-subagents-fail — intro bullets and §1 "The serial bottleneck & study design". Retrieved 2026-11-21.
- Conditions and tool surfaces: `code-explorer` cold start, read-only (`read`, `grep`, `glob`, `list`); `fork-ro` full transcript fork, read-only; `fork` full fork with write tools, auto-isolated in `remy-agent-wt/…`. Locator: same URL, §1 table "Subagent primitive / Context model / Tool surface & isolation". Retrieved 2026-11-21.
- Parent read/edit counts (parent `read_file`, parent shell reads, total parent reads, parent edits, subagent edits, subagents spawned): Baseline 396 / 606 / **1,002** / 315 / 0 / —; `code-explorer` 321 / 533 / **854** (−15%) / 429 (+36%) / 0 / ×49; `fork-ro` 374 / 598 / **972** (−3%) / 504 (+60%) / 0 / ×48; `v4 + merge tool` 238 / 550 / **788** (−21%) / 149 (−53%) / 301 / ×57 (56/56 tool merges). Locator: same URL, §2 table "Condition (3 rounds × 5 tasks combined)". Retrieved 2026-11-21.
- Parent still re-read target files despite being told to trust subagent schemas and not re-read: stated as qualitative finding, no separate counts given for the instructed subset (`unknown`). Locator: same URL, §2 prose after the table. Retrieved 2026-11-21.
- Matched-pair comparison table: `code-explorer` vs baseline 9 pairs, 10,437s vs 11,588s, −10%, 6/9 wins, *p* = 0.27; `fork-ro` vs baseline 11 pairs, 13,259s vs 13,893s, −5%, 3/11, *p* = 0.94; `fork-ro` vs `code-explorer` 12 pairs, 12,308s vs 12,339s, ±0%, 5/12, *p* = 0.86; `v4` vs baseline 11 pairs, 11,418s vs 13,893s, −18%, 7/11, *p* = 0.10. Costs per valid trial: $0.504 / $0.620 / $0.620 vs $0.504 / $0.595. Locator: same URL, §4 table "Clean matched comparison (Phase 2)". Retrieved 2026-11-21.
- Per-task medians and causal reasons (separable multi-file vs coupled/small): `tengo` 2,127s → 1,128s (2 runs); `testem` 955s → 678s (3); `true-myth` 657s → 605s (3); `adaptix` 1,755s → 1,835s (3); `igel` 545s → 643s (3). Parenthetical = number of runs. Locator: same URL, §4 table "DeepSWE task / Baseline median / … / Why it behaves this way". Retrieved 2026-11-21.
- Shell-read trap: 46% claimed reduction from `read_file` alone collapsed to 3–15% once `run_command` inspection was counted. Locator: same URL, §2 blockquote "Measurement trap". Retrieved 2026-11-21.
- Harness fixes, five listed: deterministic worktree merge (`merge_isolated_agent_result(task_id)`; manual git in Phase 1 cost +16% runtime; Phase 2 got 56/56 first-try merges), registry pinning (`REMY_BENCH_SUBAGENT_ONLY`; model chose `fork-ro` 8/8 times over prompt-requested `fork`), async isolation metadata gap, `_strict_read_only_violations` false positives against `_REGISTRY`, stream amplification (1+3 = 4 concurrent streams; `CONC=5` → HTTP 502, lowered to `CONC=2`). Locator: same URL, §5 numbered list. Retrieved 2026-11-21.
- Round-to-round variance: Round 1 made `fork-ro` look 25% faster than `code-explorer`; by Round 3 the gap was 0.0%. Baseline round totals 3,853s / 5,981s / 5,749s (55% spread). `true-myth` ranged 646s–1,898s in Phase 1. 9 of 60 trials killed early by 502/stream drops, producing artificially low elapsed times. Locator: same URL, §6 and its round-totals table plus footnote. Retrieved 2026-11-21.
- Stated conclusions and follow-up plan: do not spawn subagents to summarize files the parent will read anyway; move `v4` from prompt rule to adaptive runtime default (single-threaded on 1–2 file fixes, writable forks only at 3+ independent files); tighter schema enforcement (13/19 tracked `v4` calls had `schema_status: unsatisfied`). Locator: same URL, §7. Retrieved 2026-11-21.
- Publication metadata: published Nov 9, 2026, Research team, 9 min read. Locator: same URL, page header and footer. Retrieved 2026-11-21.

## Related

- [delegation-vs-in-session-summary](delegation-vs-in-session-summary.md)

## Open questions

- Sample size is small: 5 tasks, 3 rounds, 9–12 clean matched pairs per comparison; the headline −18% has *p* = 0.10, i.e. not significant at conventional thresholds. The one clearly separable win (`tengo`, −47%) is n=2 runs.
- Vendor telemetry: Corepass sells Remy, and the harness fixes in §5 are their own product bugs. No independent replication, no raw trajectories or per-trial data published.
- Single model/harness: `deepseek-v4p1-flash` at `effort: low` only. The authors themselves argue results should shift for higher-effort models — untested.
- 9 of 60 trials were dropped by upstream 502s; whether the excluded runs correlate with heavier delegation is not reported.
- `code-explorer` passed 8/15 vs baseline 10/15 — the read-only condition's pass-rate drop is not explained, only runtime/cost are analyzed.
- What "valid trial" means precisely, and whether `adaptix`/`igel` regressions would still appear with selective 3+ file delegation, is unknown.
