#!/usr/bin/env python3
"""Standalone TUI check for the plugin-owned `modeltier` provider, driven through tmux.

Runs `opencode --standalone` in an isolated root with the built dist/server.js plugin, a loopback
fake provider and no network. Steps: the model picker lists a ModelTier provider with the tiers;
picking `modeltier/standard` and prompting reaches the fake provider only as a real pool model.
Writes JSON evidence (and pane captures) to the given path. Not part of CI.
"""
from __future__ import annotations

import json
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.fake_provider import FakeProvider
from validation.harness.workspace import Workspace

MODELS = ["model-a", "model-b"]
SESSION = "modeltier-standalone"


def tmux(*args: str) -> str:
    return subprocess.run(["tmux", *args], capture_output=True, text=True).stdout


def pane() -> str:
    return tmux("capture-pane", "-p", "-t", SESSION)


def wait_for(text: str, timeout: float = 40, absent: bool = False) -> str:
    deadline = time.monotonic() + timeout
    last = ""
    while time.monotonic() < deadline:
        last = pane()
        if (text in last) != absent:
            return last
        time.sleep(0.5)
    return last


def run(scenario: str, out: Path) -> int:
    fake = FakeProvider(MODELS, MODELS)
    fake.behaviors = {m: "ok" for m in MODELS}
    fake.start()
    ws = Workspace.create(
        f"standalone-tmux-{scenario}",
        MODELS,
        MODELS,
        config={
            **({"default_agent": "tiered"} if scenario == "agent" else {}),
            "providers": {"fake": {"settings": {"baseURL": fake.url + "/v1"}}},
            "policies": [
                {"action": "provider.use", "resource": "*", "effect": "deny"},
                {"action": "provider.use", "resource": "fake", "effect": "allow"},
                {"action": "provider.use", "resource": "modeltier", "effect": "allow"},
            ],
        },
        extra_allowed_providers=("modeltier",),
    )
    result: dict = {"checks": {}}
    try:
        built = PROJECT_ROOT / "dist" / "server.js"
        ws.plugin_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(built, ws.plugin_dir / "server.js")
        (ws.plugin_dir / "package.json").write_text(
            json.dumps(
                {
                    "name": "modeltier-standalone",
                    "type": "module",
                    "exports": {"./server": "./server.js"},
                }
            )
        )
        cfgdir = ws.root / "config" / "opencode"
        cfgdir.mkdir(parents=True, exist_ok=True)
        (cfgdir / "modeltier.jsonc").write_text(
            json.dumps({"tiers": {"standard": ["fake/model-a", "fake/model-b"], "lowCost": ["fake/model-b"]}})
        )
        agents = ws.project / ".opencode" / "agents"
        agents.mkdir(parents=True, exist_ok=True)
        (agents / "tiered.md").write_text(
            "---\ndescription: tier test\nmode: primary\nmodelTier: standard\n---\nYou are a test agent.\n"
        )
        env = dict(ws.env)
        env.pop("OPENCODE_SERVER_PASSWORD", None)
        launcher = ws.root / "launch.sh"
        lines = ["#!/bin/sh", "exec env -i \\"]
        lines += [f"  {shlex.quote(k)}={shlex.quote(v)} \\" for k, v in env.items()]
        lines.append("  opencode --standalone")
        launcher.write_text("\n".join(lines) + "\n")
        launcher.chmod(0o700)

        tmux("kill-session", "-t", SESSION)
        subprocess.run(
            ["tmux", "new-session", "-d", "-x", "150", "-y", "45", "-s", SESSION,
             "-c", str(ws.project), f"sh {launcher}"],
            check=True,
        )
        p = wait_for("Ask anything", 60)
        result["start_pane"] = p
        result["checks"]["tui_started"] = "Ask anything" in p or "build" in p.lower()

        if scenario == "picker":
            # Model picker: leader (ctrl+x) then m.
            tmux("send-keys", "-t", SESSION, "C-x")
            time.sleep(0.3)
            tmux("send-keys", "-t", SESSION, "m")
            time.sleep(2.5)
            p = pane()
            result["picker_pane"] = p
            flat = p.lower().replace(" ", "")
            result["checks"]["picker_open"] = "selectmodel" in flat
            result["checks"]["picker_lists_modeltier_provider"] = "modeltier" in flat and "modeltierlocalfake" not in flat.split("selectmodel")[-1][:0] and p.count("ModelTier") >= 1
            result["checks"]["picker_lists_tiers"] = "standard" in flat and "low-cost" in flat

            # Pick the standard tier.
            tmux("send-keys", "-t", SESSION, "Standard")
            time.sleep(1)
            result["filtered_pane"] = pane()
            tmux("send-keys", "-t", SESSION, "Enter")
            time.sleep(1.5)
            p = pane()
            result["selected_pane"] = p
            result["checks"]["footer_shows_tier"] = "standard" in p.lower()


        tmux("send-keys", "-t", SESSION, "TMUX PROMPT HELLO", "Enter")
        p = wait_for("FAKE_OK", 60)
        result["reply_pane"] = p
        result["checks"]["reply_rendered"] = "FAKE_OK" in p
        time.sleep(2)
        models = [r.get("model") for r in fake.requests]
        result["fake_request_models"] = models
        if scenario == "agent":
            result["checks"]["agent_footer"] = "tiered" in pane().lower()
        result["checks"]["only_real_models_dispatched"] = bool(models) and all(m in MODELS for m in models)
        result["checks"]["tier_marker_never_dispatched"] = "standard" not in models
        log = ws.root / "state" / "opencode" / "modeltier.log"
        result["modeltier_log"] = log.read_text(errors="replace")[-3000:] if log.exists() else None
    finally:
        tmux("kill-session", "-t", SESSION)
        ws.cleanup()
        fake.shutdown()
        out.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["checks"], indent=2))
    return 0 if result["checks"] and all(result["checks"].values()) else 1


def main() -> int:
    base = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("standalone-tmux.json")
    rc = 0
    for scenario in ("picker", "agent"):
        print(f"== {scenario}")
        rc |= run(scenario, base.with_name(f"{base.stem}-{scenario}{base.suffix}"))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
