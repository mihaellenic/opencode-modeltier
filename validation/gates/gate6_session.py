#!/usr/bin/env python3
"""Gate 6: session, snapshot, manual override, and auxiliary behavior.

The gate uses an independent public-API fixture. A server plugin keeps a tier
binding in plugin storage keyed by session ID, snapshots the pool when the tier
is first resolved, and restores the stored concrete selection instead of
rerolling. Plugin storage is the supported `ctx.storage` API; the gate never
writes the database directly.

Evidence boundaries are explicit:

* the unbound session in `adopt_unbound_fixed` is created by the private server
  before the plugin is installed, not by writing a fake binding;
* missing/corrupt binding diagnosis is exercised through a fixture RPC method
  that removes the plugin storage entry using `ctx.storage`, not direct SQL;
* `partial_output_no_side_effect_replay` uses a real SSE partial response from
  the local fake provider followed by a 429, and a released fixture tool whose
  side effect is counted on disk;
* `/compact`, title generation, and `/generate` are exercised through public
  server endpoints and hooks; a path that fails is recorded as failed or
  unsupported, never converted into a marker dispatch;
* `variability_sample` proves only that more than one configured pool member
  can be selected with injected randomness. It says nothing about distribution
  quality or production randomness.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.fake_provider import FakeProvider
from validation.harness.guard import APPROVED_TEMP_ROOT, find_processes_for_root
from validation.harness.workspace import Workspace, WorkspaceAPIError

TARGET_VERSION = "2.1.4"
SOURCE_TAG = "v2.1.4"
SOURCE_COMMIT = "68bc26b7da1990ce10ffecfbc1e09eb13aa5d824"
GATE = 6
RPC_ID = "modeltier-gate6-sessions"
MODELS = ["model-a", "model-b", "model-c"]
MARKER_PREFIX = "tier-"
DEFAULT_TIERS: dict[str, list[str]] = {
    "standard": ["model-a", "model-b"],
    "lowCost": ["model-b"],
}
FIXTURE_PLUGIN = Path(__file__).resolve().parents[1] / "fixtures" / "gate6" / "plugin"
FIXTURE_AGENTS = Path(__file__).resolve().parents[1] / "fixtures" / "gate6" / "agents"
CASE_NAMES = (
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
)
TITLE_PREFIXES = (
    "Here is the first message of the conversation:",
    "Here is the conversation so far:",
)


# ---------------------------------------------------------------------------
# Small, unit-testable helpers


def is_marker(model: Any) -> bool:
    """True when a model id is a plugin tier marker, never a provider model."""
    return isinstance(model, str) and model.startswith(MARKER_PREFIX)


def marker_tier(model: Any) -> str | None:
    if not is_marker(model):
        return None
    return str(model)[len(MARKER_PREFIX) :]


def binding_mode(binding: Any) -> str | None:
    if not isinstance(binding, dict):
        return None
    mode = binding.get("mode")
    return mode if isinstance(mode, str) else None


def binding_model(binding: Any) -> str | None:
    """Return the concrete model a binding says must be used."""
    if not isinstance(binding, dict):
        return None
    if binding.get("mode") == "tier":
        value = binding.get("selected")
    else:
        value = binding.get("model")
    return value if isinstance(value, str) else None


def binding_pool(binding: Any) -> list[str]:
    if not isinstance(binding, dict):
        return []
    pool = binding.get("pool")
    if not isinstance(pool, list):
        return []
    return [str(value) for value in pool]


def request_models(requests: list[dict[str, Any]]) -> list[str]:
    return [str(request.get("model")) for request in requests]


def concrete_request_models(requests: list[dict[str, Any]]) -> list[str]:
    return [model for model in request_models(requests) if not is_marker(model)]


def marker_requests(requests: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [request for request in requests if is_marker(request.get("model"))]


def _message_text(message: Any) -> str:
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            part["text"]
            for part in content
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        )
    return ""


def _request_texts(request: dict[str, Any]) -> list[str]:
    messages = request.get("messages", [])
    if not isinstance(messages, list):
        return []
    return [_message_text(message) for message in messages]


def _normalize_text(text: str) -> str:
    return text.strip().strip('"').strip()


def request_has_text(request: dict[str, Any], text: str) -> bool:
    messages = request.get("messages", [])
    if not isinstance(messages, list):
        return False
    wanted = _normalize_text(text)
    return any(
        isinstance(message, dict)
        and message.get("role") == "user"
        and _normalize_text(_message_text(message)) == wanted
        for message in messages
    )


def is_title_request(request: dict[str, Any]) -> bool:
    return any(
        any(prefix in text for prefix in TITLE_PREFIXES)
        for text in _request_texts(request)
    )


# ---------------------------------------------------------------------------
# Runtime helpers


def _jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    rows: list[dict[str, Any]] = []
    for line in path.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def _events(path: Path, event: str) -> list[dict[str, Any]]:
    return [row for row in _jsonl(path) if row.get("event") == event]


def _wait(
    predicate: Callable[[], bool],
    *,
    timeout: float = 30,
    label: str = "condition",
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError(f"{label} not met within {timeout}s")


def _check_version() -> str:
    approved = APPROVED_TEMP_ROOT.resolve()
    approved.mkdir(parents=True, exist_ok=True)
    root = Path(
        tempfile.mkdtemp(prefix="modeltier-gate6-version-", dir=str(approved))
    ).resolve()
    try:
        (root / "home").mkdir()
        (root / "tmp").mkdir()
        env = {
            key: value
            for key, value in os.environ.items()
            if key
            in {
                "PATH",
                "LANG",
                "LC_ALL",
                "LC_CTYPE",
                "SHELL",
                "USER",
                "LOGNAME",
                "TERM",
            }
        }
        env.update(
            {
                "HOME": str(root / "home"),
                "TMPDIR": str(root / "tmp"),
                "XDG_CONFIG_HOME": str(root / "config"),
                "XDG_DATA_HOME": str(root / "data"),
                "XDG_CACHE_HOME": str(root / "cache"),
                "XDG_STATE_HOME": str(root / "state"),
            }
        )
        completed = subprocess.run(
            ["opencode", "--version"],
            cwd=str(root),
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        version = (completed.stdout + completed.stderr).strip()
        if TARGET_VERSION not in version:
            raise RuntimeError(
                f"installed OpenCode is {version!r}, expected {TARGET_VERSION}; STOP"
            )
        return version
    finally:
        if root.exists():
            shutil.rmtree(root, ignore_errors=True)


class Evidence:
    def __init__(self, destination: Path) -> None:
        self.destination = destination
        self.destination.mkdir(parents=True, exist_ok=True)
        self.summary: dict[str, Any] = {}

    def write(self) -> None:
        (self.destination / "summary.json").write_text(
            json.dumps(self.summary, indent=2) + "\n"
        )


def _save_evidence(
    workspace: Workspace,
    out_path: Path,
    run_name: str,
    fake: FakeProvider,
    summary: dict[str, Any],
) -> Evidence:
    destination = out_path.parent / "evidence" / run_name
    evidence = Evidence(destination)
    evidence.summary = {
        "gate": GATE,
        "version": TARGET_VERSION,
        "source_tag": SOURCE_TAG,
        "source_commit": SOURCE_COMMIT,
        "root": str(workspace.root),
        **summary,
    }
    if workspace.config_path.exists():
        shutil.copy2(workspace.config_path, destination / "config.json")
    tiers_path = workspace.project / ".opencode" / "modeltier-tiers.json"
    if tiers_path.exists():
        shutil.copy2(tiers_path, destination / "tiers.json")
    agents_dir = workspace.project / ".opencode" / "agents"
    if agents_dir.exists():
        shutil.copytree(agents_dir, destination / "agents", dirs_exist_ok=True)
    if workspace.logs.exists():
        shutil.copytree(workspace.logs, destination / "logs", dirs_exist_ok=True)
    artifacts = workspace.root / "evidence"
    if artifacts.exists():
        shutil.copytree(artifacts, destination / "artifacts", dirs_exist_ok=True)
    (destination / "requests.json").write_text(
        json.dumps(fake.requests, indent=2) + "\n"
    )
    responses = getattr(fake, "responses", [])
    (destination / "responses.json").write_text(
        json.dumps(responses, indent=2) + "\n"
    )
    evidence.write()
    return evidence


def _merge_errors(
    first: BaseException | None, second: BaseException | None
) -> BaseException | None:
    if first is None:
        return second
    if second is None:
        return first
    return RuntimeError(
        f"{type(first).__name__}: {first}; additionally "
        f"{type(second).__name__}: {second}"
    )


def _base_config(fake: FakeProvider) -> dict[str, Any]:
    return {
        "model": "fake/model-a",
        "default_agent": "worker",
        "providers": {"fake": {"settings": {"baseURL": f"{fake.url}/v1"}}},
    }


def _tiers_path(workspace: Workspace) -> Path:
    return workspace.project / ".opencode" / "modeltier-tiers.json"


def _write_tiers(workspace: Workspace, tiers: dict[str, list[str]]) -> None:
    path = _tiers_path(workspace)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(tiers, indent=2) + "\n")
    workspace.env["MODELTIER_GATE6_TIERS"] = str(path)


def _agent_markdown(
    name: str, *, tier: str | None, model: str | None = None, mode: str = "primary"
) -> str:
    lines = ["---", f"description: Gate 6 {name}", f"mode: {mode}"]
    if model is not None:
        lines.append(f"model: {model}")
    if tier is not None:
        lines.append(f"modelTier: {tier}")
    lines.extend(["---", "", f"Gate 6 session fixture agent {name}.", ""])
    return "\n".join(lines)


def _write_agent(
    workspace: Workspace,
    name: str = "worker",
    *,
    tier: str | None = "standard",
    model: str | None = None,
) -> None:
    directory = workspace.project / ".opencode" / "agents"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{name}.md").write_text(
        _agent_markdown(name, tier=tier, model=model)
    )


def _create_session(
    workspace: Workspace,
    *,
    title: str | None,
    agent: str = "worker",
    model: str = "tier-standard",
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "agent": agent,
        "model": {"providerID": "fake", "id": model},
    }
    if title is not None:
        payload["title"] = title
    response = workspace.api("POST", "/api/session", payload)
    data = response.get("data", response)
    assert isinstance(data, dict) and isinstance(data.get("id"), str), response
    return data


def _session(workspace: Workspace, session_id: str) -> dict[str, Any]:
    response = workspace.api("GET", f"/api/session/{session_id}")
    data = response.get("data", response)
    assert isinstance(data, dict), response
    return data


def _switch_model(workspace: Workspace, session_id: str, model: str) -> None:
    workspace.api(
        "POST",
        f"/api/session/{session_id}/model",
        {"model": {"providerID": "fake", "id": model}},
    )


def _prompt(
    workspace: Workspace,
    session_id: str,
    text: str,
    *,
    delivery: str | None = None,
) -> Any:
    body: dict[str, Any] = {"text": text}
    if delivery is not None:
        body["delivery"] = delivery
    return workspace.api("POST", f"/api/session/{session_id}/prompt", body)


def _inbox(workspace: Workspace, session_id: str) -> Any:
    response = workspace.api("GET", f"/api/session/{session_id}/inbox")
    return response.get("data", response)


def _rpc(workspace: Workspace, method: str, payload: dict[str, Any]) -> dict[str, Any]:
    query = quote(str(workspace.project), safe="")
    response = workspace.api(
        "POST",
        f"/api/rpc/{RPC_ID}/{method}?location%5Bdirectory%5D={query}",
        {"input": payload},
    )
    value: Any = response
    if isinstance(value, dict):
        value = value.get("output", value.get("data", value))
    return value if isinstance(value, dict) else {"value": value}


def _binding(workspace: Workspace, session_id: str) -> dict[str, Any] | None:
    response = _rpc(workspace, "binding", {"sessionID": session_id})
    if response.get("present") is not True:
        return None
    binding = response.get("binding")
    return binding if isinstance(binding, dict) else None


def _dump_bindings(workspace: Workspace) -> list[dict[str, Any]]:
    response = _rpc(workspace, "dump", {})
    entries = response.get("entries", [])
    return [row for row in entries if isinstance(row, dict)] if isinstance(entries, list) else []


def _corrupt_binding(workspace: Workspace, session_id: str) -> dict[str, Any]:
    return _rpc(workspace, "corrupt", {"sessionID": session_id})


def _ready_count(hook_log: Path) -> int:
    return len(_events(hook_log, "ready"))


def _wait_ready(hook_log: Path, *, minimum: int = 1, timeout: float = 30) -> None:
    _wait(
        lambda: _ready_count(hook_log) >= minimum,
        timeout=timeout,
        label="gate 6 fixture readiness",
    )


def _activate_plugin(workspace: Workspace, hook_log: Path, *, minimum: int) -> None:
    shutil.copytree(FIXTURE_PLUGIN, workspace.plugin_dir, dirs_exist_ok=True)
    workspace.start_server()
    # /openapi.json is reachable before location/plugin activation in 2.1.4.
    workspace.api("GET", "/api/agent")
    _wait_ready(hook_log, minimum=minimum)


def _wait_prompt_row(
    hook_log: Path, text: str, *, timeout: float = 30
) -> dict[str, Any]:
    found: dict[str, Any] = {}
    wanted = _normalize_text(text)

    def ready() -> bool:
        for row in _events(hook_log, "prompt_enter"):
            if _normalize_text(str(row.get("text") or "")) == wanted:
                found.update(row)
                return True
        return False

    _wait(ready, timeout=timeout, label=f"prompt hook {text!r}")
    return found


def _requests_for(fake: FakeProvider, text: str) -> list[dict[str, Any]]:
    return [request for request in fake.requests if request_has_text(request, text)]


def _wait_request_for(
    fake: FakeProvider, text: str, *, timeout: float = 45
) -> list[dict[str, Any]]:
    _wait(
        lambda: bool(_requests_for(fake, text)),
        timeout=timeout,
        label=f"provider request {text!r}",
    )
    return _requests_for(fake, text)


def _wait_request_count(
    fake: FakeProvider, before: int, *, timeout: float = 45
) -> list[dict[str, Any]]:
    _wait(
        lambda: len(fake.requests) > before,
        timeout=timeout,
        label="auxiliary provider request",
    )
    return fake.requests[before:]


def _responses_for_model(fake: FakeProvider, model: str) -> list[dict[str, Any]]:
    responses = getattr(fake, "responses", [])
    return [row for row in responses if row.get("model") == model]


def _execution_case(
    *,
    label: str,
    run_name: str,
    out_path: Path,
    work: Callable[[Workspace, FakeProvider, Path, Path], dict[str, Any]],
    pre_plugin: bool = False,
    tiers: dict[str, list[str]] | None = None,
    extra_env: dict[str, str] | None = None,
) -> str:
    fake = FakeProvider(MODELS, MODELS)
    fake.behaviors = {model: "ok" for model in MODELS}
    fake.start()
    workspace: Workspace | None = None
    summary: dict[str, Any] = {}
    error: BaseException | None = None
    evidence_path = ""
    try:
        workspace = Workspace.create(
            label,
            MODELS,
            MODELS,
            config=_base_config(fake),
        )
        _write_tiers(workspace, tiers or DEFAULT_TIERS)
        shutil.copytree(
            FIXTURE_AGENTS,
            workspace.project / ".opencode" / "agents",
            dirs_exist_ok=True,
        )
        evidence_root = workspace.root / "evidence"
        evidence_root.mkdir(parents=True, exist_ok=True)
        workspace.env["MODELTIER_HOOK_LOG"] = str(evidence_root / "hooks.jsonl")
        workspace.env["MODELTIER_GATE6_SIDE_EFFECT"] = str(
            evidence_root / "side-effects.jsonl"
        )
        workspace.env["MODELTIER_GATE6_CONTROL"] = str(evidence_root / "control")
        workspace.env["MODELTIER_GATE6_PICK"] = "model-a"
        workspace.env["MODELTIER_GATE6_SEED"] = "0"
        if extra_env:
            workspace.env.update(extra_env)
        if pre_plugin:
            workspace.start_server()
            workspace.api("GET", "/api/agent")
        else:
            _activate_plugin(
                workspace,
                evidence_root / "hooks.jsonl",
                minimum=1,
            )
        summary = work(
            workspace,
            fake,
            evidence_root / "hooks.jsonl",
            evidence_root,
        )
    except BaseException as exc:
        error = exc
        summary = {"error": f"{type(exc).__name__}: {exc}"}
    finally:
        cleanup_error: BaseException | None = None
        evidence = None
        if workspace is not None:
            try:
                evidence = _save_evidence(
                    workspace, out_path, run_name, fake, summary
                )
                evidence_path = str(evidence.destination)
            except BaseException as exc:
                cleanup_error = _merge_errors(cleanup_error, exc)
            try:
                workspace.cleanup()
            except BaseException as exc:
                cleanup_error = _merge_errors(cleanup_error, exc)
            if evidence is not None:
                try:
                    evidence.summary["cleanup"] = {
                        "root_removed": not workspace.root.exists(),
                        "processes": find_processes_for_root(workspace.root),
                    }
                    evidence.write()
                except BaseException as exc:
                    cleanup_error = _merge_errors(cleanup_error, exc)
        try:
            fake.shutdown()
        except BaseException as exc:
            cleanup_error = _merge_errors(cleanup_error, exc)
        error = _merge_errors(error, cleanup_error)
    if error is not None:
        raise error
    return evidence_path


# ---------------------------------------------------------------------------
# Cases


def _case_snapshot_restart(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(workspace, title="Gate 6 snapshot")
        first_text = "MT6-SNAPSHOT FIRST"
        _prompt(workspace, session["id"], first_text)
        first_requests = _wait_request_for(fake, first_text)
        assert [request.get("model") for request in first_requests] == ["model-a"], first_requests
        binding_before = _binding(workspace, session["id"])
        assert binding_mode(binding_before) == "tier", binding_before
        assert binding_pool(binding_before) == ["model-a", "model-b"], binding_before
        assert binding_model(binding_before) == "model-a", binding_before
        ready_before = _ready_count(hook_log)

        workspace.stop_server()
        _activate_plugin(workspace, hook_log, minimum=ready_before + 1)
        second_text = "MT6-SNAPSHOT SECOND"
        # Re-submitting the marker is the strongest snapshot test: the plugin
        # must restore the stored concrete choice, not resolve the marker anew.
        _switch_model(workspace, session["id"], "tier-standard")
        _prompt(workspace, session["id"], second_text)
        second_requests = _wait_request_for(fake, second_text)
        assert [request.get("model") for request in second_requests] == ["model-a"], second_requests
        binding_after = _binding(workspace, session["id"])
        assert binding_after == binding_before, (binding_before, binding_after)
        restored = _events(hook_log, "binding_restored")
        assert restored, "restart continuation did not record a stored-binding restoration"
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        selected = _session(workspace, session["id"])
        assert (selected.get("model") or {}).get("id") == "model-a", selected
        return {
            "case": "snapshot_survives_restart",
            "session": session["id"],
            "binding_before": binding_before,
            "binding_after": binding_after,
            "provider_models": request_models(first_requests + second_requests),
            "restored_rows": restored,
            "model_after": selected.get("model"),
            "pending_after": _inbox(workspace, session["id"]),
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "selection and pool snapshot survive a private-server restart and continuation",
                "observed": "stored binding restored model-a after marker resubmission; no reroll",
            },
        }

    return _execution_case(
        label="gate6-snapshot",
        run_name=run_name,
        out_path=out_path,
        work=work,
    )


def _case_config_change(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(workspace, title="Gate 6 config change")
        old_text = "MT6-CONFIG OLD"
        _prompt(workspace, session["id"], old_text)
        old_requests = _wait_request_for(fake, old_text)
        assert [request.get("model") for request in old_requests] == ["model-a"], old_requests
        binding_before = _binding(workspace, session["id"])
        assert binding_pool(binding_before) == ["model-a", "model-b"], binding_before

        _write_tiers(
            workspace,
            {"standard": ["model-c"], "lowCost": ["model-c"]},
        )
        _write_agent(workspace, "worker", tier="lowCost")
        ready_before = _ready_count(hook_log)
        workspace.stop_server()
        _activate_plugin(workspace, hook_log, minimum=ready_before + 1)

        continue_text = "MT6-CONFIG CONTINUE"
        _switch_model(workspace, session["id"], "tier-standard")
        _prompt(workspace, session["id"], continue_text)
        continue_requests = _wait_request_for(fake, continue_text)
        assert [request.get("model") for request in continue_requests] == ["model-a"], continue_requests
        binding_after = _binding(workspace, session["id"])
        assert binding_after == binding_before, (binding_before, binding_after)

        new_text = "MT6-CONFIG NEW SESSION"
        completed = workspace.run(
            ["run", "--server", workspace.url, "--agent", "worker", new_text],
            timeout=60,
        )
        assert completed.returncode == 0, (
            f"new session run exited {completed.returncode}: "
            f"{completed.stdout}\n{completed.stderr}"
        )
        new_row = _wait_prompt_row(hook_log, new_text)
        new_requests = _wait_request_for(fake, new_text)
        assert [request.get("model") for request in new_requests] == ["model-c"], new_requests
        new_binding = _binding(workspace, str(new_row["sessionID"]))
        assert binding_pool(new_binding) == ["model-c"], new_binding
        assert binding_model(new_binding) == "model-c", new_binding
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        return {
            "case": "config_change_does_not_reroll",
            "session": session["id"],
            "binding_before": binding_before,
            "binding_after": binding_after,
            "new_session": new_row.get("sessionID"),
            "new_binding": new_binding,
            "provider_models": request_models(old_requests + continue_requests + new_requests),
            "agent_declaration_after": "worker:lowCost",
            "tier_file_after": {"standard": ["model-c"], "lowCost": ["model-c"]},
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "tier-file and agent-declaration changes affect only new sessions",
                "observed": "managed session kept pool [model-a, model-b] and model-a; "
                "new session resolved [model-c] once",
            },
        }

    return _execution_case(
        label="gate6-config",
        run_name=run_name,
        out_path=out_path,
        work=work,
    )


def _case_new_session_pool(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(workspace, title="Gate 6 new pool")
        text = "MT6-NEWPOOL"
        _prompt(workspace, session["id"], text)
        requests = _wait_request_for(fake, text)
        assert [request.get("model") for request in requests] == ["model-c"], requests
        binding = _binding(workspace, session["id"])
        assert binding_mode(binding) == "tier", binding
        assert binding_pool(binding) == ["model-c"], binding
        assert binding_model(binding) == "model-c", binding
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        return {
            "case": "new_session_uses_new_pool",
            "session": session["id"],
            "binding": binding,
            "provider_models": request_models(requests),
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "a new session resolves the configured pool at choice time",
                "observed": "single-member pool [model-c] dispatched model-c without a marker",
            },
        }

    return _execution_case(
        label="gate6-newpool",
        run_name=run_name,
        out_path=out_path,
        work=work,
        tiers={"standard": ["model-c"], "lowCost": ["model-b"]},
    )


def _case_adopt_unbound(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        # Created by the private server before the plugin existed. R9: never
        # hand-write a binding to simulate this.
        session = _create_session(
            workspace, title="Gate 6 unbound adoption", model="model-c"
        )
        before_plugin = _session(workspace, session["id"])
        assert (before_plugin.get("model") or {}).get("id") == "model-c", before_plugin
        assert _jsonl(hook_log) == [], "plugin hook log existed before adoption phase"
        ready_before = _ready_count(hook_log)
        workspace.stop_server()
        _activate_plugin(workspace, hook_log, minimum=ready_before + 1)

        first_text = "MT6-ADOPT CONTINUATION"
        _prompt(workspace, session["id"], first_text)
        first_requests = _wait_request_for(fake, first_text)
        assert [request.get("model") for request in first_requests] == ["model-c"], first_requests
        binding = _binding(workspace, session["id"])
        assert binding_mode(binding) == "fixed", binding
        assert binding_model(binding) == "model-c", binding
        assert binding.get("source") == "adopted-unbound", binding

        second_text = "MT6-ADOPT SECOND"
        _prompt(workspace, session["id"], second_text)
        second_requests = _wait_request_for(fake, second_text)
        assert [request.get("model") for request in second_requests] == ["model-c"], second_requests

        _corrupt_binding(workspace, session["id"])
        assert _binding(workspace, session["id"]) is None
        corrupt_text = "MT6-ADOPT CORRUPT"
        before = len(fake.requests)
        error: WorkspaceAPIError | None = None
        try:
            _prompt(workspace, session["id"], corrupt_text)
        except WorkspaceAPIError as exc:
            error = exc
        assert error is not None, "managed session with missing binding was not rejected"
        assert error.status >= 500, (error.status, error.body)
        assert not _requests_for(fake, corrupt_text), _requests_for(fake, corrupt_text)
        assert len(fake.requests) == before, fake.requests[before:]
        diagnosed = _events(hook_log, "binding_missing_diagnosed")
        assert diagnosed, "missing managed binding was not diagnosed"
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        return {
            "case": "adopt_unbound_fixed",
            "session": session["id"],
            "pre_plugin_session": before_plugin,
            "binding": binding,
            "provider_models": request_models(first_requests + second_requests),
            "corrupt_error": {"status": error.status, "body": error.body[:2000]},
            "diagnosed": diagnosed,
            "binding_after_corruption": _binding(workspace, session["id"]),
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "never-managed concrete session is adopted fixed; managed missing binding is diagnosed, not reconstructed",
                "observed": "model-c adopted without reroll; storage removal made the next prompt fail closed",
                "boundary": "corruption uses the fixture's public plugin-storage RPC, not direct database access",
            },
        }

    return _execution_case(
        label="gate6-adopt",
        run_name=run_name,
        out_path=out_path,
        work=work,
        pre_plugin=True,
    )


def _case_manual_override(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(workspace, title="Gate 6 manual override")
        first_text = "MT6-MANUAL TIER"
        _prompt(workspace, session["id"], first_text)
        first_requests = _wait_request_for(fake, first_text)
        assert [request.get("model") for request in first_requests] == ["model-a"], first_requests
        tier_binding = _binding(workspace, session["id"])
        assert binding_mode(tier_binding) == "tier", tier_binding

        _switch_model(workspace, session["id"], "model-c")
        second_text = "MT6-MANUAL CONCRETE"
        _prompt(workspace, session["id"], second_text)
        second_requests = _wait_request_for(fake, second_text)
        assert [request.get("model") for request in second_requests] == ["model-c"], second_requests
        fixed = _binding(workspace, session["id"])
        assert binding_mode(fixed) == "fixed", fixed
        assert binding_model(fixed) == "model-c", fixed
        assert fixed.get("reason") == "manual-override", fixed

        third_text = "MT6-MANUAL CONTINUE"
        _prompt(workspace, session["id"], third_text)
        third_requests = _wait_request_for(fake, third_text)
        assert [request.get("model") for request in third_requests] == ["model-c"], third_requests
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        applied = [
            row
            for row in _events(hook_log, "binding_created")
            if row.get("sessionID") == session["id"]
        ]
        fixed_rows = [
            row
            for row in _events(hook_log, "binding_fixed")
            if row.get("sessionID") == session["id"]
        ]
        return {
            "case": "manual_concrete_override_ends_tier",
            "session": session["id"],
            "tier_binding": tier_binding,
            "fixed_binding": fixed,
            "provider_models": request_models(
                first_requests + second_requests + third_requests
            ),
            "selection_count": len(applied),
            "fixed_rows": fixed_rows,
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "an explicit concrete model ends tier management",
                "observed": "tier binding became fixed model-c; later prompts kept model-c",
            },
        }

    return _execution_case(
        label="gate6-manual",
        run_name=run_name,
        out_path=out_path,
        work=work,
    )


def _case_queued_prompts(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(workspace, title="Gate 6 queued prompts")
        fake.behaviors["model-a"] = "slow"
        fake.slow_delay = 1.5
        first_text = "MT6-QUEUE FIRST"
        second_text = "MT6-QUEUE SECOND"
        holder: dict[str, Any] = {}

        def submit(text: str, delivery: str) -> None:
            try:
                holder[text] = _prompt(
                    workspace, session["id"], text, delivery=delivery
                )
            except BaseException as exc:
                holder[f"{text}-error"] = exc

        first = threading.Thread(target=submit, args=(first_text, "steer"))
        first.start()
        _wait_request_for(fake, first_text)
        second = threading.Thread(target=submit, args=(second_text, "queue"))
        second.start()
        first.join(timeout=60)
        second.join(timeout=60)
        assert not first.is_alive() and not second.is_alive(), "queued prompt threads did not settle"
        for key in (f"{first_text}-error", f"{second_text}-error"):
            if key in holder:
                raise holder[key]
        first_requests = _requests_for(fake, first_text)
        second_requests = _wait_request_for(fake, second_text, timeout=60)
        assert [request.get("model") for request in first_requests] == ["model-a"], first_requests
        assert [request.get("model") for request in second_requests] == ["model-a"], second_requests
        binding = _binding(workspace, session["id"])
        assert binding_mode(binding) == "tier", binding
        assert binding_model(binding) == "model-a", binding
        created = [
            row
            for row in _events(hook_log, "binding_created")
            if row.get("sessionID") == session["id"]
        ]
        continuations = [
            row
            for row in _events(hook_log, "binding_continuation")
            if row.get("sessionID") == session["id"]
        ]
        assert len(created) == 1, created
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        return {
            "case": "queued_prompts_same_choice",
            "session": session["id"],
            "binding": binding,
            "provider_models": request_models(first_requests + second_requests),
            "selection_count": len(created),
            "continuation_count": len(continuations),
            "slow_delay_seconds": fake.slow_delay,
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "two prompts in one session share the session selection",
                "observed": "queued second prompt dispatched the same model-a binding; one selection",
            },
        }

    return _execution_case(
        label="gate6-queued",
        run_name=run_name,
        out_path=out_path,
        work=work,
    )


def _case_partial_output(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(workspace, title="Gate 6 partial output")
        text = "MT6-PARTIAL TOOL"
        fake.tool_calls = {
            text: {
                "id": "call_gate6_side_effect",
                "name": "gate6_side_effect",
                "arguments": json.dumps({"token": "gate6-side-effect-1"}),
            }
        }
        side_effect_path = evidence_root / "side-effects.jsonl"
        control = evidence_root / "control"
        control.mkdir(parents=True, exist_ok=True)
        holder: dict[str, Any] = {}

        def submit() -> None:
            try:
                holder["response"] = _prompt(workspace, session["id"], text)
            except BaseException as exc:
                holder["error"] = exc

        thread = threading.Thread(target=submit, name="gate6-partial-prompt")
        thread.start()
        waiting = control / "tool-waiting-gate6-side-effect-1"
        _wait(
            lambda: waiting.exists() and side_effect_path.exists(),
            timeout=30,
            label="fixture tool side effect before release",
        )
        # The side effect is complete while the tool is still held. Only now
        # script the next request to stream PARTIAL then fail with 429.
        fake.behaviors["model-a"] = "partial_then_rate_limit"
        (control / "release-gate6-side-effect-1").write_text("release\n")
        _wait(
            lambda: bool(_events(hook_log, "fallback_selected")),
            timeout=45,
            label="fallback selection after partial output",
        )
        thread.join(timeout=60)
        assert not thread.is_alive(), "partial-output prompt did not settle"
        if "error" in holder:
            raise holder["error"]
        _wait(
            lambda: any(
                request.get("model") == "model-b"
                for request in _requests_for(fake, text)
            ),
            timeout=60,
            label="model-b continuation after partial output",
        )
        fallback = _events(hook_log, "fallback_selected")
        assert fallback[-1].get("from") == "model-a", fallback
        assert fallback[-1].get("model") == "model-b", fallback
        side_lines = [
            line
            for line in side_effect_path.read_text(errors="replace").splitlines()
            if line.strip()
        ]
        assert len(side_lines) == 1, side_lines
        partial = [
            row
            for row in _responses_for_model(fake, "model-a")
            if row.get("behavior") == "partial_then_rate_limit"
        ]
        assert partial, getattr(fake, "responses", [])
        assert partial[-1].get("partial_text") == "PARTIAL", partial
        assert partial[-1].get("error_after_partial") is True, partial
        main_requests = _requests_for(fake, text)
        assert len(main_requests) >= 3, main_requests
        assert main_requests[0].get("model") == "model-a", main_requests
        assert any(request.get("model") == "model-b" for request in main_requests), main_requests
        binding = _binding(workspace, session["id"])
        assert binding_mode(binding) == "tier", binding
        assert binding_model(binding) == "model-b", binding
        assert "model-a" in (binding.get("attempted") or []), binding
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        return {
            "case": "partial_output_no_side_effect_replay",
            "session": session["id"],
            "binding": binding,
            "fallback": fallback[-1],
            "side_effect_lines": side_lines,
            "partial_response": partial[-1],
            "request_models": request_models(main_requests),
            "responses": getattr(fake, "responses", []),
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "a partial-output 429 switches within the pool without replaying a completed tool side effect",
                "observed": "PARTIAL bytes followed by a 429, model-a to model-b fallback, one side-effect line",
                "boundary": "the tool is a gate-local fixture held open until the test scripts the 429",
            },
        }

    return _execution_case(
        label="gate6-partial",
        run_name=run_name,
        out_path=out_path,
        work=work,
    )


def _case_auxiliary(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(workspace, title=None)
        base_text = "MT6-AUX BASE"
        _prompt(workspace, session["id"], base_text)
        base_requests = _wait_request_for(fake, base_text)
        assert [request.get("model") for request in base_requests] == ["model-a"], base_requests
        binding = _binding(workspace, session["id"])
        assert binding_mode(binding) == "tier", binding
        expected_model = binding_model(binding)
        assert expected_model == "model-a", binding

        _wait(
            lambda: bool(_events(hook_log, "auxiliary"))
            and any(row.get("kind") == "title" for row in _events(hook_log, "auxiliary")),
            timeout=30,
            label="auxiliary title hook",
        )
        title_rows = [
            row for row in _events(hook_log, "auxiliary") if row.get("kind") == "title"
        ]
        title_requests = [
            request for request in fake.requests if is_title_request(request)
        ]
        assert title_requests, "title hook observed without a provider request"
        assert all(
            str(request.get("model")) == expected_model for request in title_requests
        ), title_requests

        before_compact = len(fake.requests)
        compact_error: WorkspaceAPIError | None = None
        try:
            workspace.api("POST", f"/api/session/{session['id']}/compact", {})
        except WorkspaceAPIError as exc:
            compact_error = exc
        compact_requests: list[dict[str, Any]] = []
        if compact_error is None:
            _wait(
                lambda: any(
                    row.get("kind") == "compaction"
                    for row in _events(hook_log, "auxiliary")
                ),
                timeout=45,
                label="auxiliary compaction hook",
            )
            compact_requests = _wait_request_count(fake, before_compact, timeout=45)
            assert compact_requests, "compaction hook observed without a provider request"
        else:
            assert len(fake.requests) == before_compact, fake.requests[before_compact:]

        before_generate = len(fake.requests)
        generate_text = "MT6-AUX GENERATE"
        generated = workspace.api(
            "POST",
            f"/api/session/{session['id']}/generate",
            {"prompt": generate_text},
        )
        generated_data = generated.get("data", generated)
        assert isinstance(generated_data, dict), generated
        _wait(
            lambda: any(
                row.get("kind") == "generate"
                for row in _events(hook_log, "auxiliary")
            ),
            timeout=45,
            label="auxiliary generate hook",
        )
        generate_requests = _wait_request_count(fake, before_generate, timeout=45)
        assert generate_requests, "generate hook observed without a provider request"

        auxiliary_rows = _events(hook_log, "auxiliary")
        for row in auxiliary_rows:
            assert not is_marker(row.get("model")), row
        for row in compact_requests + generate_requests:
            assert not is_marker(row.get("model")), row
        assert all(
            str(request.get("model")) == expected_model
            for request in compact_requests + generate_requests
        ), (compact_requests, generate_requests)
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        return {
            "case": "auxiliary_no_marker",
            "session": session["id"],
            "binding": binding,
            "title_rows": title_rows,
            "title_request_models": request_models(title_requests),
            "compact_error": (
                {"status": compact_error.status, "body": compact_error.body[:1000]}
                if compact_error is not None
                else None
            ),
            "compact_request_models": request_models(compact_requests),
            "generate_request_models": request_models(generate_requests),
            "generate_response": generated_data,
            "auxiliary_rows": auxiliary_rows,
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "title, compaction, and generate never dispatch a marker and use the session binding or fail closed",
                "observed": "each auxiliary path used model-a from the binding; no marker reached the provider",
                "boundary": "compaction was requested through the public /compact endpoint; a non-dispatched failure would be recorded explicitly",
            },
        }

    return _execution_case(
        label="gate6-aux",
        run_name=run_name,
        out_path=out_path,
        work=work,
    )


def _case_variability(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        sessions: list[dict[str, Any]] = []
        for index in range(5):
            session = _create_session(
                workspace, title=f"Gate 6 variability {index}"
            )
            text = f"MT6-VARIABILITY {index}"
            _prompt(workspace, session["id"], text)
            requests = _wait_request_for(fake, text)
            binding = _binding(workspace, session["id"])
            selected = binding_model(binding)
            sessions.append(
                {
                    "session": session["id"],
                    "selected": selected,
                    "pool": binding_pool(binding),
                    "provider_models": request_models(requests),
                }
            )
        selected_values = {row["selected"] for row in sessions}
        assert selected_values.issubset({"model-a", "model-b", "model-c"}), sessions
        assert len(selected_values) > 1, sessions
        assert all(
            row["provider_models"][0] == row["selected"] for row in sessions
        ), sessions
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        return {
            "case": "variability_sample",
            "sessions": sessions,
            "selected_values": sorted(selected_values),
            "seed": workspace.env.get("MODELTIER_GATE6_SEED"),
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "repeated new sessions can select more than one configured pool member",
                "observed": f"selected values {sorted(selected_values)} across five sessions",
                "boundary": "injected controllable randomness proves variability only, not distribution quality",
            },
        }

    return _execution_case(
        label="gate6-variability",
        run_name=run_name,
        out_path=out_path,
        work=work,
        tiers={"standard": ["model-a", "model-b", "model-c"], "lowCost": ["model-b"]},
        extra_env={"MODELTIER_GATE6_PICK": "", "MODELTIER_GATE6_SEED": "7"},
    )


def _case_no_marker(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(workspace, title="Gate 6 no marker provider")
        first_text = "MT6-NOMARKER FIRST"
        _prompt(workspace, session["id"], first_text)
        first_requests = _wait_request_for(fake, first_text)

        fixed = _create_session(
            workspace, title="Gate 6 no marker fixed", model="model-b"
        )
        second_text = "MT6-NOMARKER FIXED"
        _prompt(workspace, fixed["id"], second_text)
        second_requests = _wait_request_for(fake, second_text)

        before = len(fake.requests)
        workspace.api("POST", f"/api/session/{session['id']}/compact", {})
        _wait(
            lambda: any(
                row.get("kind") == "compaction" for row in _events(hook_log, "auxiliary")
            ),
            timeout=45,
            label="no-marker compaction hook",
        )
        compact_requests = _wait_request_count(fake, before, timeout=45)
        assert marker_requests(fake.requests) == [], marker_requests(fake.requests)
        assert all(
            model in MODELS for model in request_models(fake.requests)
        ), request_models(fake.requests)
        assert [request.get("model") for request in first_requests] == ["model-a"], first_requests
        assert [request.get("model") for request in second_requests] == ["model-b"], second_requests
        return {
            "case": "no_marker_at_provider",
            "sessions": [session["id"], fixed["id"]],
            "first_models": request_models(first_requests),
            "fixed_models": request_models(second_requests),
            "compaction_models": request_models(compact_requests),
            "all_provider_models": request_models(fake.requests),
            "responses": getattr(fake, "responses", []),
            "bindings": _dump_bindings(workspace),
            "source_vs_observed": {
                "source": "no fake provider request may contain a tier marker",
                "observed": "every provider request used a configured concrete model",
            },
        }

    return _execution_case(
        label="gate6-nomarker",
        run_name=run_name,
        out_path=out_path,
        work=work,
    )


CASES: tuple[tuple[str, Callable[[Path, str], str]], ...] = (
    ("snapshot_survives_restart", _case_snapshot_restart),
    ("config_change_does_not_reroll", _case_config_change),
    ("new_session_uses_new_pool", _case_new_session_pool),
    ("adopt_unbound_fixed", _case_adopt_unbound),
    ("manual_concrete_override_ends_tier", _case_manual_override),
    ("queued_prompts_same_choice", _case_queued_prompts),
    ("partial_output_no_side_effect_replay", _case_partial_output),
    ("auxiliary_no_marker", _case_auxiliary),
    ("variability_sample", _case_variability),
    ("no_marker_at_provider", _case_no_marker),
)


def _fixture_missing_reason() -> str | None:
    missing = [
        path
        for path in (
            FIXTURE_PLUGIN / "index.ts",
            FIXTURE_PLUGIN / "tool.ts",
            FIXTURE_AGENTS / "worker.md",
        )
        if not path.is_file()
    ]
    if missing:
        return "missing gate 6 session/auxiliary fixture: " + ", ".join(
            str(path) for path in missing
        )
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default="validation/results/gate6.json",
        help="gate result JSON path (default: validation/results/gate6.json)",
    )
    parser.add_argument(
        "--only",
        action="append",
        default=[],
        help="run only the named case(s); development aid, not used for the gate verdict",
    )
    args = parser.parse_args(argv)
    out_path = Path(args.out)
    if not out_path.is_absolute():
        out_path = PROJECT_ROOT / out_path
    out_path = out_path.resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")

    cases: list[dict[str, Any]] = []
    missing = _fixture_missing_reason()
    if missing is not None:
        for name in CASE_NAMES:
            cases.append(
                {
                    "name": name,
                    "status": "fail",
                    "evidence": f"gate 6 fixture absent; expected {FIXTURE_PLUGIN}",
                    "stop_reason": missing,
                }
            )
        result = {"gate": GATE, "status": "fail", "cases": cases}
        out_path.write_text(json.dumps(result, indent=2) + "\n")
        print(f"GATE 6 FAIL — {missing}")
        return 2

    try:
        version = _check_version()
    except BaseException as exc:
        cases.append(
            {
                "name": "environment_version",
                "status": "fail",
                "evidence": f"opencode --version mismatch; expected {TARGET_VERSION}",
                "stop_reason": f"{type(exc).__name__}: {exc}",
            }
        )
        result = {"gate": GATE, "status": "fail", "cases": cases}
        out_path.write_text(json.dumps(result, indent=2) + "\n")
        print(f"GATE 6 FAIL\n  environment_version: {exc}")
        return 2

    for name, runner in CASES:
        if args.only and name not in args.only:
            continue
        run_name = f"{stamp}-{name}"
        try:
            evidence = runner(out_path, run_name)
            cases.append(
                {
                    "name": name,
                    "status": "pass",
                    "evidence": f"requests/logs: {evidence}",
                    "stop_reason": None,
                }
            )
            print(f"PASS {name}: {evidence}")
        except BaseException as exc:
            cases.append(
                {
                    "name": name,
                    "status": "fail",
                    "evidence": f"gate 6 case {name} failed; see evidence directory",
                    "stop_reason": f"{type(exc).__name__}: {exc}",
                }
            )
            print(f"FAIL {name}: {type(exc).__name__}: {exc}")

    status = "pass" if all(case["status"] == "pass" for case in cases) else "fail"
    result = {"gate": GATE, "status": status, "cases": cases}
    out_path.write_text(json.dumps(result, indent=2) + "\n")
    if status == "pass":
        print(f"GATE 6 PASS (OpenCode {version}, source {SOURCE_TAG})")
        return 0
    print("GATE 6 FAIL — record the failing case and continue safely")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
