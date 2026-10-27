#!/usr/bin/env python3
"""Reject incomplete, malformed, or non-passing ModelTier gate results.

Gate 0 is required calibration evidence; gates 1-6 are the six hard gates.
The checker prints ``ALL GATES PASS`` only when gate 0 and every hard gate
contain exactly the expected cases, all passing with evidence and no stop
reason. Any failure exits nonzero and names the affected gate.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

EXPECTED_CASES: dict[int, tuple[str, ...]] = {
    0: (
        "implicit_default_before_first_request",
        "retry_switch_same_turn",
        "tui_preflight_confirm_and_cancel",
    ),
    1: (
        "new_session_real_model",
        "mixed_origin_same_session",
        "noninteractive_invalid_tier_native",
        "picker_tier_vs_concrete",
        "explicit_cli_model",
        "preflight_cancel",
        "child_origin_propagation",
        "missing_selection_rejected",
    ),
    2: (
        "post_config_tier_beats_model",
        "agent_model_without_tier_is_fixed",
        "invocation_beats_tier",
        "picker_marker_beats_agent_tier",
        "reload_preserves_precedence",
        "noninteractive_aux_no_marker",
    ),
    3: (
        "concurrent_siblings_first_retry",
        "foreground_and_background",
        "cancel_one_sibling",
        "interrupt_pending_spawn",
        "explicit_child_model",
        "existing_child_sticky",
    ),
    4: (
        "pool_twelve_first_eleven_fail",
        "no_repeat_duplicate_entries",
        "catalog_loss_before_context",
        "catalog_loss_between_tool_steps",
        "all_members_unavailable_is_exhaustion",
        "no_cross_tier",
    ),
    5: (
        "main_choose_tier",
        "main_choose_model",
        "child_choose_model",
        "replacement_is_session_local",
        "cancel_no_dispatch",
        "long_wait_then_choose",
        "missed_event_still_pending",
        "disconnect_cancels",
        "reload_cancels",
        "server_restart_cancels",
        "no_late_dispatch",
    ),
    6: (
        "snapshot_survives_restart",
        "config_change_does_not_reroll",
        "new_session_uses_new_pool",
        "adopt_unbound_fixed",
        "manual_concrete_override_ends_tier",
        "queued_prompts_same_choice",
        "partial_output_no_side_effect_replay",
        "auxiliary_no_marker",
        "variability_sample",
        "no_marker_at_provider",
    ),
}


def _is_gate_number(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def check_gate(results_dir: Path, gate: int) -> list[str]:
    """Return every contract violation for one gate file."""
    label = f"gate {gate}"
    path = results_dir / f"gate{gate}.json"
    expected = EXPECTED_CASES[gate]
    if not path.is_file():
        if gate == 0:
            return [f"{label}: missing calibration result file {path.name}"]
        return [f"{label}: missing result file {path.name}"]

    try:
        result = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        return [f"{label}: malformed JSON in {path.name}: {exc}"]

    if not isinstance(result, dict):
        return [f"{label}: result must be a JSON object"]

    errors: list[str] = []
    gate_number = result.get("gate")
    if not _is_gate_number(gate_number) or gate_number != gate:
        errors.append(
            f"{label}: gate number is {gate_number!r}, expected {gate}"
        )

    status = result.get("status")
    if status != "pass":
        errors.append(f"{label}: status is {status!r}, expected 'pass'")

    cases = result.get("cases")
    if not isinstance(cases, list) or not cases:
        errors.append(f"{label}: missing cases list")
        return errors

    names: list[str] = []
    for index, case in enumerate(cases):
        if not isinstance(case, dict):
            errors.append(f"{label}: case {index} is not an object")
            continue

        name = case.get("name")
        if not isinstance(name, str) or not name.strip():
            errors.append(f"{label}: case {index} has no case name")
        else:
            names.append(name)

        if case.get("status") != "pass":
            errors.append(
                f"{label}: case {name!r} status is "
                f"{case.get('status')!r}, expected 'pass'"
            )

        evidence = case.get("evidence")
        if not isinstance(evidence, str) or not evidence.strip():
            errors.append(f"{label}: case {name!r} has empty evidence")

        if case.get("status") == "pass" and case.get("stop_reason") is not None:
            errors.append(f"{label}: case {name!r} has stop_reason on a pass")

    duplicate_names = sorted({name for name in names if names.count(name) > 1})
    if duplicate_names:
        errors.append(
            f"{label}: duplicate case name(s): {', '.join(duplicate_names)}"
        )

    missing = [name for name in expected if name not in names]
    if missing:
        errors.append(f"{label}: missing case name(s): {', '.join(missing)}")

    unexpected = sorted(set(names) - set(expected))
    if unexpected:
        errors.append(f"{label}: unexpected case name(s): {', '.join(unexpected)}")

    return errors


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: check_results.py <results-dir>", file=sys.stderr)
        return 2

    results_dir = Path(argv[1])
    errors: list[str] = []
    for gate in sorted(EXPECTED_CASES):
        errors.extend(check_gate(results_dir, gate))

    if errors:
        for error in errors:
            print(f"FAIL {error}", file=sys.stderr)
        return 1

    print("ALL GATES PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
