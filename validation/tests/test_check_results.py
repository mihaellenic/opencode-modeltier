"""Contract tests for validation/check_results.py.

All synthetic result sets live below the approved temporary root. They are
never written into validation/results and never start OpenCode or a provider.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.guard import APPROVED_TEMP_ROOT

CHECKER = PROJECT_ROOT / "validation" / "check_results.py"

EXPECTED_CASES = {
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


def _passing_gate(gate: int) -> dict:
    return {
        "gate": gate,
        "status": "pass",
        "cases": [
            {
                "name": name,
                "status": "pass",
                "evidence": f"evidence/gate-{gate}/{name}",
                "stop_reason": None,
            }
            for name in EXPECTED_CASES[gate]
        ],
    }


class CheckResultsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.results = Path(tempfile.mkdtemp(
            prefix="modeltier-checker-", dir=str(APPROVED_TEMP_ROOT.resolve())
        ))

    def tearDown(self) -> None:
        shutil.rmtree(self.results, ignore_errors=True)

    def write_gates(self) -> None:
        for gate in EXPECTED_CASES:
            self.write_gate(gate, _passing_gate(gate))

    def write_gate(self, gate: int, result: dict) -> None:
        (self.results / f"gate{gate}.json").write_text(
            json.dumps(result), encoding="utf-8"
        )

    def run_checker(self) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(CHECKER), str(self.results)],
            cwd=str(PROJECT_ROOT),
            capture_output=True,
            text=True,
            check=False,
        )

    def assert_rejected(self, gate: str, fragment: str) -> None:
        completed = self.run_checker()
        output = completed.stdout + completed.stderr
        self.assertNotEqual(completed.returncode, 0, output)
        self.assertIn(gate, output)
        self.assertIn(fragment, output.lower())
        self.assertNotIn("ALL GATES PASS", output)

    def test_complete_six_gate_pass_and_calibration(self) -> None:
        self.write_gates()
        completed = self.run_checker()
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertIn("ALL GATES PASS", completed.stdout)

    def test_missing_gate_is_rejected(self) -> None:
        self.write_gates()
        (self.results / "gate3.json").unlink()
        self.assert_rejected("gate 3", "missing")

    def test_missing_calibration_is_rejected(self) -> None:
        self.write_gates()
        (self.results / "gate0.json").unlink()
        self.assert_rejected("gate 0", "calibration")

    def test_duplicate_case_is_rejected(self) -> None:
        self.write_gates()
        gate2 = _passing_gate(2)
        gate2["cases"].append(dict(gate2["cases"][0]))
        self.write_gate(2, gate2)
        self.assert_rejected("gate 2", "duplicate")

    def test_wrong_gate_number_is_rejected(self) -> None:
        self.write_gates()
        gate4 = _passing_gate(4)
        gate4["gate"] = 3
        self.write_gate(4, gate4)
        self.assert_rejected("gate 4", "gate number")

    def test_empty_case_list_is_rejected(self) -> None:
        self.write_gates()
        gate5 = _passing_gate(5)
        gate5["cases"] = []
        self.write_gate(5, gate5)
        self.assert_rejected("gate 5", "missing cases")

    def test_missing_expected_case_is_rejected(self) -> None:
        self.write_gates()
        gate6 = _passing_gate(6)
        gate6["cases"].pop()
        self.write_gate(6, gate6)
        self.assert_rejected("gate 6", "missing case")

    def test_nonpass_status_is_rejected(self) -> None:
        self.write_gates()
        gate1 = _passing_gate(1)
        gate1["cases"][0]["status"] = "fail"
        self.write_gate(1, gate1)
        self.assert_rejected("gate 1", "status")

    def test_blank_evidence_is_rejected(self) -> None:
        self.write_gates()
        gate2 = _passing_gate(2)
        gate2["cases"][0]["evidence"] = "   "
        self.write_gate(2, gate2)
        self.assert_rejected("gate 2", "evidence")

    def test_stop_reason_on_pass_is_rejected(self) -> None:
        self.write_gates()
        gate3 = _passing_gate(3)
        gate3["cases"][0]["stop_reason"] = "not expected on a pass"
        self.write_gate(3, gate3)
        self.assert_rejected("gate 3", "stop_reason")

    def test_malformed_json_is_rejected(self) -> None:
        self.write_gates()
        (self.results / "gate4.json").write_text("{not json", encoding="utf-8")
        self.assert_rejected("gate 4", "json")


if __name__ == "__main__":
    unittest.main()
