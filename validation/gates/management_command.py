#!/usr/bin/env python3
"""Pinned OpenCode PTY smoke for /modeltier. Uses only the loopback fake provider."""
from __future__ import annotations

import json
import re
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from validation.gates import dashboard_page as tui
from validation.harness.fake_provider import FakeProvider
from validation.harness.guard import APPROVED_TEMP_ROOT
from validation.harness.workspace import Workspace

REQUEST = 'Initialize project tier "standard" with fake/model-b; assign reviewer.'
SCOPE = {
    "scope": "project",
    "edits": [
        {"type": "set-pool", "tier": "standard", "models": ["fake/model-b"]},
        {"type": "assign-agent", "agent": "reviewer", "tier": "standard"},
    ],
}


class PlannerProvider(FakeProvider):
    def text_for(self, request: dict) -> str:
        if any("USER REQUEST:" in str(msg.get("content")) for msg in request["messages"]):
            return json.dumps(SCOPE)
        return super().text_for(request)


def open_command(raw: str, expected: str) -> str:
    tui.type_text(raw)
    tui.wait_until(lambda: expected in tui.pane(), 20, expected)
    return tui.pane()


def close_command() -> None:
    tui.press("q")
    tui.wait_until(lambda: "/modeltier · q/esc back" not in tui.pane(), 8, "command close")


def preview() -> str:
    open_command(f"/modeltier {REQUEST}", "Preview — project config. No files changed.")
    tui.wait_until(lambda: "+modelTier: \"standard\"" in tui.pane(), 8, "agent diff")
    match = re.search(r"/modeltier apply ([0-9a-f]{32})", tui.pane())
    if match is None:
        raise AssertionError("preview did not show approval ID")
    return match[1]


def main() -> int:
    binary = tui.host_binary()
    evidence_dir = Path(tempfile.mkdtemp(prefix="modeltier-management-evidence-", dir=APPROVED_TEMP_ROOT))
    evidence: dict = {"checks": {}}
    checks = evidence["checks"]
    models = ["model-a", "model-b"]
    ws = None
    try:
        with PlannerProvider(models) as fake:
            ws = Workspace.create(
                "management-command",
                models,
                config={
                    "default_agent": "reviewer",
                    "providers": {"fake": {"settings": {"baseURL": fake.url + "/v1"}}},
                    "policies": [
                        {"action": "provider.use", "resource": "*", "effect": "deny"},
                        {"action": "provider.use", "resource": "fake", "effect": "allow"},
                        {"action": "provider.use", "resource": "modeltier", "effect": "allow"},
                    ],
                },
                extra_allowed_providers=("modeltier",),
            )
            tui.pin_host(ws, binary)
            evidence["host_version"] = tui.preflight(ws)
            dist, _ = tui.resolve_dist(evidence_dir)
            tui.install_plugin(ws, dist)
            global_tiers = ws.config_path.with_name("modeltier.jsonc")
            global_tiers.unlink()
            project_tiers = ws.project / ".opencode" / "modeltier.jsonc"
            agent = ws.project / ".opencode" / "agents" / "reviewer.md"
            initial_agent = "---\ndescription: Reviewer\nmode: primary\n---\nCANARY_AGENT_BODY\n"
            agent.write_text(initial_agent)
            tui.launch(ws, [])
            tui.wait_until(lambda: "ctrl+p commands" in tui.pane(), 20, "initial composer")
            screen = open_command("/modeltier ", "ModelTier configuration review")
            checks["empty_review_without_model"] = "No effective tiers" in screen and not fake.requests
            checks["review_did_not_initialize"] = not project_tiers.exists() and not global_tiers.exists()
            close_command()

            global_tiers.write_text('{"tiers":{"standard":["fake/model-a"]}}\n')
            screen = open_command("/modeltier ", "standard [global]")
            checks["inherited_review"] = "fake/model-a" in screen
            close_command()
            project_tiers.write_text('{"tiers":{"standard":["fake/model-b"]}}\n')
            checks["override_review"] = "replaces global" in open_command("/modeltier ", "replaces global")
            close_command()
            project_tiers.write_text('{"tiers":{"standard":false}}\n')
            checks["invalid_project_review"] = "blocks all tiers" in open_command("/modeltier ", "blocks all tiers")
            close_command()
            project_tiers.unlink()

            cancel_id = preview()
            checks["preview_did_not_write"] = not project_tiers.exists() and agent.read_text() == initial_agent
            close_command()
            open_command(f"/modeltier cancel {cancel_id}", "Preview discarded")
            checks["cancel_did_not_write"] = not project_tiers.exists() and agent.read_text() == initial_agent
            close_command()
            preview_id = preview()
            close_command()
            open_command(f"/modeltier apply {preview_id}", "Applied the approved ModelTier preview")
            checks["applied_exact_values"] = (
                json.loads(project_tiers.read_text())["tiers"] == {"standard": ["fake/model-b"]}
                and agent.read_text() == initial_agent.replace("\n---", '\nmodelTier: "standard"\n---')
            )
            checks["global_config_unchanged"] = json.loads(global_tiers.read_text())["tiers"] == {
                "standard": ["fake/model-a"]
            }
            close_command()
            open_command(f"/modeltier apply {preview_id}", "No matching preview")
            close_command()
            checks["replay_rejected"] = True
            checks["only_preview_calls_model"] = len(fake.requests) == 2
            checks["request_verbatim_and_no_agent_body_or_tools"] = all(
                f"USER REQUEST: {json.dumps(REQUEST)}" in item["messages"][0]["content"]
                and "CANARY_AGENT_BODY" not in item["messages"][0]["content"]
                and not item["tools"]
                for item in fake.requests
            )
            open_command("/modeltier-stats", "/modeltier-stats [read-only]")
            checks["stats_command"] = True
            tui.press("q")

            tui.launch(ws, [])
            tui.wait_until(lambda: "ctrl+p commands" in tui.pane(), 20, "fresh composer")
            tui.pick_standard_model()
            tui.type_text("fresh-routing-check")
            tui.wait_until(lambda: "FAKE_OK" in tui.pane(), 20, "fresh session response")
            checks["new_session_routes_to_changed_pool"] = any(
                item["model"] == "model-b"
                and any("fresh-routing-check" in str(msg.get("content")) for msg in item["messages"])
                for item in fake.requests
            )
            screen = open_command("/modeltier ", "standard [project; replaces global]")
            checks["review_from_active_session"] = "reviewer → standard" in screen
            return 0 if all(checks.values()) else 1
    except (AssertionError, OSError) as error:
        evidence["error"] = str(error)
        print(error, file=sys.stderr)
        return 1
    finally:
        tui.tmux("kill-server")
        if ws is not None:
            ws.cleanup()
        path = evidence_dir / "result.json"
        path.write_text(json.dumps(evidence, indent=2, ensure_ascii=False))
        print(json.dumps(checks, indent=2))
        print(f"evidence: {path}")


if __name__ == "__main__":
    raise SystemExit(main())
