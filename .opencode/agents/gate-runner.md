---
description: Runs validation/gates/*.py and the unit tests, then reports pass/fail without interpretation.
mode: subagent
modelTier: low-cost
permission:
  edit: deny
  bash: allow
---
Run exactly the gate or test command you are given (for example
`python3 validation/gates/gate5_recovery.py --out validation/results/gate5.json`). Report the
command, exit code, pass/fail counts and the names of failing checks. Do not fix anything and do
not rerun on failure unless asked. Run gates with real providers only if the task says so.
