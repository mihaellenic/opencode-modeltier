"""Unit tests for Gate 6 session-snapshot helpers and response evidence."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from validation.gates import gate6_session
from validation.harness.fake_provider import FakeProvider


def request(*messages: dict, model: str = "model-a") -> dict:
    return {"model": model, "messages": list(messages)}


def user(text: str) -> dict:
    return {"role": "user", "content": text}


class Gate6HelperTests(unittest.TestCase):
    def test_marker_detection_is_exact_and_prefix_only(self) -> None:
        self.assertTrue(gate6_session.is_marker("tier-standard"))
        self.assertEqual(gate6_session.marker_tier("tier-standard"), "standard")
        self.assertFalse(gate6_session.is_marker("model-a"))
        self.assertFalse(gate6_session.is_marker("not-tier-standard"))
        self.assertIsNone(gate6_session.marker_tier(None))

    def test_binding_tier_and_fixed_models_come_from_the_right_field(self) -> None:
        tier = {
            "mode": "tier",
            "pool": ["model-a", "model-b"],
            "selected": "model-b",
            "model": "ignored",
        }
        self.assertEqual(gate6_session.binding_mode(tier), "tier")
        self.assertEqual(gate6_session.binding_model(tier), "model-b")
        self.assertEqual(gate6_session.binding_pool(tier), ["model-a", "model-b"])

        fixed = {"mode": "fixed", "model": "model-c", "selected": "ignored"}
        self.assertEqual(gate6_session.binding_mode(fixed), "fixed")
        self.assertEqual(gate6_session.binding_model(fixed), "model-c")
        self.assertEqual(gate6_session.binding_pool(fixed), [])
        self.assertIsNone(gate6_session.binding_mode({}))
        self.assertIsNone(gate6_session.binding_model(None))

    def test_exact_request_text_normalizes_cli_quoting(self) -> None:
        payload = request(user('"MT6 CONFIG NEW"'))
        self.assertTrue(gate6_session.request_has_text(payload, "MT6 CONFIG NEW"))
        self.assertFalse(gate6_session.request_has_text(payload, "MT6 CONFIG OLD"))

    def test_title_requests_are_classified_by_auxiliary_prompt_shape(self) -> None:
        title = request(
            user("Here is the first message of the conversation:\nMT6 AUX")
        )
        self.assertTrue(gate6_session.is_title_request(title))
        self.assertFalse(gate6_session.is_title_request(request(user("MT6 AUX"))))

    def test_marker_requests_are_never_treated_as_concrete(self) -> None:
        rows = [
            request(user("a"), model="model-a"),
            request(user("b"), model="tier-standard"),
        ]
        self.assertEqual(
            gate6_session.concrete_request_models(rows), ["model-a"]
        )
        self.assertEqual(
            [row["model"] for row in gate6_session.marker_requests(rows)],
            ["tier-standard"],
        )

    def test_published_gate6_case_names_are_exact(self) -> None:
        self.assertEqual(
            gate6_session.CASE_NAMES,
            (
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
        )


class FakeProviderResponseEvidenceTests(unittest.TestCase):
    def test_response_evidence_records_partial_before_error_marker(self) -> None:
        provider = FakeProvider(["model-a"])
        provider._record_response(
            2,
            "model-a",
            "partial_then_rate_limit",
            200,
            partial_text="PARTIAL",
            error_after_partial=True,
        )
        self.assertEqual(
            provider.responses,
            [
                {
                    "sequence": 2,
                    "model": "model-a",
                    "behavior": "partial_then_rate_limit",
                    "status": 200,
                    "partial_text": "PARTIAL",
                    "error_after_partial": True,
                }
            ],
        )


if __name__ == "__main__":
    unittest.main()
