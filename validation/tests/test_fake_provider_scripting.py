"""Unit tests for the Gate 3 fake-provider scripting extensions."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.fake_provider import FakeProvider


def request(*messages: dict, model: str = "model-a") -> dict:
    return {"model": model, "messages": list(messages)}


def user(text: str) -> dict:
    return {"role": "user", "content": text}


def tool(text: str) -> dict:
    return {"role": "tool", "content": text}


class FakeProviderScriptingTests(unittest.TestCase):
    def test_first_request_rate_limit_is_per_token_and_last_user_only(self) -> None:
        provider = FakeProvider(["model-a"])
        provider.behaviors = {"model-a": "ok"}
        provider.first_request_rate_limit = {"MT3-A"}

        self.assertEqual(
            provider.behavior_for(request(user("You are a subagent\nMT3-A"))),
            "rate_limit",
        )
        self.assertEqual(
            provider.behavior_for(request(user("You are a subagent\nMT3-A"))),
            "ok",
        )
        self.assertEqual(
            provider.behavior_for(request(user("MT3-B"))),
            "ok",
        )
        # A parent request later in the turn can quote the token in tool-call
        # arguments, but its last message is a tool result, not the prompt.
        self.assertEqual(
            provider.behavior_for(
                request(user("GATE3 PARENT"), tool("MT3-A result"))
            ),
            "ok",
        )

    def test_tool_call_scripts_support_multiple_calls(self) -> None:
        provider = FakeProvider(["model-a"])
        provider.tool_calls = {
            "GATE3 SIBLINGS": [
                {"id": "call_a", "name": "subagent", "arguments": "{}"},
                {"id": "call_b", "name": "subagent", "arguments": "{}"},
            ]
        }
        calls = provider.tool_calls_for(request(user("GATE3 SIBLINGS")))
        self.assertEqual([call["id"] for call in calls], ["call_a", "call_b"])
        self.assertEqual(len(provider.tool_calls_for(request(user("GATE3 OTHER")))), 0)
        self.assertEqual(
            len(
                provider.tool_calls_for(
                    request(user("GATE3 SIBLINGS"), tool("result"))
                )
            ),
            0,
        )

    def test_tool_call_trigger_does_not_replay_on_later_user_notification(self) -> None:
        provider = FakeProvider(["model-a"])
        provider.tool_calls = {
            "GATE3 SIBLINGS": {
                "id": "call_a",
                "name": "subagent",
                "arguments": "{}",
            }
        }
        # The initial prompt contains the trigger and may emit the call.
        self.assertEqual(
            len(provider.tool_calls_for(request(user("GATE3 SIBLINGS")))), 1
        )
        # A later background-completion notification is a user message but does
        # not contain the trigger in its final user text; an earlier prompt in
        # the transcript must not cause a duplicate call.
        self.assertEqual(
            provider.tool_calls_for(
                request(
                    user("GATE3 SIBLINGS"),
                    {"role": "assistant", "content": "working"},
                    user('<subagent sessionID="ses_child" state="completed">FAKE_OK</subagent>'),
                )
            ),
            [],
        )


if __name__ == "__main__":
    unittest.main()
