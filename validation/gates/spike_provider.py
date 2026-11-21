#!/usr/bin/env python3
"""Spike: can a plugin own a `modeltier` provider (provider.transform add) and is it dispatchable?

Fake provider only. Not a gate; writes JSON evidence to the given path.
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.fake_provider import FakeProvider
from validation.harness.workspace import Workspace

PLUGIN = Path(__file__).resolve().parents[1] / "fixtures" / "spike-provider" / "plugin"
MODELS = ["model-a", "model-b"]


def main() -> int:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("spike-provider.json")
    fake = FakeProvider(MODELS, MODELS)
    fake.behaviors = {m: "ok" for m in MODELS}
    fake.start()
    ws = Workspace.create(
        "spike-provider",
        MODELS,
        MODELS,
        config={
            "providers": {"fake": {"settings": {"baseURL": fake.url + "/v1"}}},
            "policies": [
                {"action": "provider.use", "resource": "*", "effect": "deny"},
                {"action": "provider.use", "resource": "fake", "effect": "allow"},
                {"action": "provider.use", "resource": "modeltier", "effect": "allow"},
            ],
        },
        extra_allowed_providers=("modeltier",),
    )
    result: dict = {}
    try:
        shutil.copytree(PLUGIN, ws.plugin_dir, dirs_exist_ok=True)
        log = ws.root / "hooks.jsonl"
        ws.env["MODELTIER_HOOK_LOG"] = str(log)
        ws.env["SPIKE_SWITCH"] = "1"
        ws.env["MODELTIER_FAKE_URL"] = fake.url + "/v1"
        ws.start_server()
        ws.api("GET", "/api/agent")
        models = ws.api("GET", "/api/model")
        items = models if isinstance(models, list) else models.get("items", models.get("data", models))
        result["host_models"] = sorted(
            f"{m.get('providerID')}/{m.get('id')}" for m in items if isinstance(m, dict)
        ) if isinstance(items, list) else str(items)[:500]
        try:
            result["providers"] = ws.api("GET", "/api/provider")
        except Exception as exc:  # noqa: BLE001
            result["providers"] = f"error: {exc}"
        completed = ws.run(["run", "--server", ws.url, "--model", "modeltier/standard", "SPIKE PROMPT"], timeout=60)
        result["run"] = {"rc": completed.returncode, "stdout": completed.stdout[-500:], "stderr": completed.stderr[-800:]}
        result["fake_request_models"] = [r.get("model") for r in fake.requests]
        result["hooks"] = [json.loads(l) for l in log.read_text().splitlines() if l.strip()] if log.exists() else []
        result["server_stderr_tail"] = (ws.logs / "server.stderr.log").read_text(errors="replace")[-1500:]
    finally:
        out.write_text(json.dumps(result, indent=2) + "\n")
        ws.cleanup()
        fake.shutdown()
    print(json.dumps(result, indent=2)[:6000])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
