#!/usr/bin/env python3
"""Gate 2: post-configuration precedence and readiness.

Cases exercise a plugin-owned overlay that reads raw agent Markdown after core
agent configuration, a concrete agent model without a tier, explicit invocation
precedence, a real TUI tier-marker pick, configuration/plugin reload, and the
noninteractive plus auxiliary paths.

Only public plugin APIs are used. The fake provider is the sole model boundary;
every case records hook observations, exact provider request models, and an
evidence directory before cleanup.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.fake_provider import FakeProvider
from validation.harness.guard import APPROVED_TEMP_ROOT, find_processes_for_root
from validation.harness.tui import TuiSession
from validation.harness.workspace import Workspace

TARGET_VERSION = "2.1.4"
SOURCE_TAG = "v2.1.4"
SOURCE_COMMIT = "68bc26b7da1990ce10ffecfbc1e09eb13aa5d824"
GATE = 2
MODELS = ["model-a", "model-b", "model-c"]
FIXTURE_PLUGIN = Path(__file__).resolve().parents[1] / "fixtures" / "gate2" / "plugin"
FIXTURE_AGENTS = Path(__file__).resolve().parents[1] / "fixtures" / "gate2" / "agents"
CASE_NAMES = (
    "post_config_tier_beats_model",
    "agent_model_without_tier_is_fixed",
    "invocation_beats_tier",
    "picker_marker_beats_agent_tier",
    "reload_preserves_precedence",
    "noninteractive_aux_no_marker",
)
TITLE_PREFIXES = (
    "Here is the first message of the conversation:",
    "Here is the conversation so far:",
)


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


def _model_ids(requests: list[dict[str, Any]]) -> list[str]:
    return [str(row.get("model")) for row in requests]


def _normalize_text(text: str) -> str:
    return text.strip().strip('"').strip()


def _message_text(message: Any) -> str:
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return "\n".join(parts)
    return ""


def _request_texts(request: dict[str, Any]) -> list[str]:
    messages = request.get("messages", [])
    if not isinstance(messages, list):
        return []
    return [_message_text(message) for message in messages]


def _is_title_request(request: dict[str, Any]) -> bool:
    return any(
        any(prefix in text for prefix in TITLE_PREFIXES)
        for text in _request_texts(request)
    )


def _is_exact_main_request(request: dict[str, Any], text: str) -> bool:
    messages = request.get("messages", [])
    if not isinstance(messages, list):
        return False
    for message in messages:
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        if _normalize_text(_message_text(message)) == _normalize_text(text):
            return True
    return False


def _main_request(
    requests: list[dict[str, Any]], text: str
) -> dict[str, Any] | None:
    for request in requests:
        if _is_exact_main_request(request, text):
            return request
    return None


def _wait(
    predicate: Callable[[], bool], *, timeout: float = 30, label: str = "condition"
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.1)
    raise AssertionError(f"{label} not met within {timeout}s")


def _wait_overlay(
    hook_log: Path, *, minimum: int = 1, timeout: float = 30
) -> list[dict[str, Any]]:
    _wait(
        lambda: len(
            [
                row
                for row in _events(hook_log, "overlay_registered")
                if row.get("phase") == "post-config"
            ]
        )
        >= minimum,
        timeout=timeout,
        label="post-config overlay registration",
    )
    return [
        row
        for row in _events(hook_log, "overlay_registered")
        if row.get("phase") == "post-config"
    ]


def _wait_prompt(
    hook_log: Path, text: str, *, timeout: float = 30
) -> dict[str, Any]:
    def found() -> bool:
        return any(
            _normalize_text(str(row.get("text") or "")) == _normalize_text(text)
            for row in _events(hook_log, "prompt")
        )

    _wait(found, timeout=timeout, label=f"prompt hook for {text!r}")
    matches = [
        row
        for row in _events(hook_log, "prompt")
        if _normalize_text(str(row.get("text") or "")) == _normalize_text(text)
    ]
    return matches[-1]


def _check_version() -> str:
    approved = APPROVED_TEMP_ROOT.resolve()
    approved.mkdir(parents=True, exist_ok=True)
    root = Path(
        tempfile.mkdtemp(prefix="modeltier-gate2-version-", dir=str(approved))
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
    tui_outputs: list[str],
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
    if workspace.logs.exists():
        shutil.copytree(workspace.logs, destination / "logs", dirs_exist_ok=True)
    for source in sorted((workspace.root / "evidence").glob("*.jsonl")):
        shutil.copy2(source, destination / source.name)
    (destination / "requests.json").write_text(
        json.dumps(fake.requests, indent=2) + "\n"
    )
    for index, output in enumerate(tui_outputs):
        (destination / f"tui-output-{index}.txt").write_text(output)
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


def _agent_markdown(
    name: str,
    *,
    mode: str = "primary",
    model: str | None = None,
    tier: str | None = None,
) -> str:
    lines = ["---", f"description: Gate 2 {name}", f"mode: {mode}"]
    if model is not None:
        lines.append(f"model: {model}")
    if tier is not None:
        lines.append(f"modelTier: {tier}")
    lines.extend(["---", "", f"Gate 2 validation agent {name}.", ""])
    return "\n".join(lines)


def _write_agent(
    workspace: Workspace,
    name: str,
    *,
    mode: str = "primary",
    model: str | None = None,
    tier: str | None = None,
) -> None:
    directory = workspace.project / ".opencode" / "agents"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{name}.md").write_text(
        _agent_markdown(name, mode=mode, model=model, tier=tier)
    )


def _base_config(agent: str, fake: FakeProvider) -> dict[str, Any]:
    return {
        "model": "fake/model-c",
        "default_agent": agent,
        "providers": {"fake": {"settings": {"baseURL": f"{fake.url}/v1"}}},
    }


def _start_tui(workspace: Workspace, *, timeout: float = 30) -> TuiSession:
    tui = TuiSession(workspace, ["--server", workspace.url])
    tui.wait_for(
        lambda: "Ask anything" in tui.capture() or "ctrl+p" in tui.capture(),
        timeout=timeout,
    )
    time.sleep(1.0)
    return tui


def _open_model_picker(tui: TuiSession) -> None:
    tui.send("x")
    tui.key("backspace")
    time.sleep(0.4)
    tui.send("\x18")
    time.sleep(0.8)
    tui.send("m")
    tui.wait_for(
        lambda: "Select model" in tui.capture() or "Search models" in tui.capture(),
        timeout=25,
    )
    time.sleep(0.5)


def _choose_model(tui: TuiSession, query: str) -> None:
    tui.send(query)
    time.sleep(1.0)
    tui.key("enter")
    # The picker may open a variant dialog after the model frame. Wait long
    # enough for that second frame, then settle focus back on the composer.
    deadline = time.monotonic() + 5.0
    opened = False
    while time.monotonic() < deadline:
        if "● Default" in tui.capture() or "Select variant" in tui.capture():
            opened = True
            break
        time.sleep(0.2)
    if opened:
        tui.key("enter")
        time.sleep(1.0)
    time.sleep(2.0)


def _send_prompt(tui: TuiSession, hook_log: Path, text: str) -> None:
    # A picker may still own focus for a frame after its selection. Escape is
    # harmless on an empty composer and closes a lingering picker; then the
    # no-op edit returns focus to the composer without emitting text.
    tui.key("escape")
    time.sleep(0.5)
    tui.send("x")
    tui.key("backspace")
    time.sleep(0.4)
    tui.send(text)
    # A picker can still be settling its focus when the text lands. Give the
    # composer a frame before submitting, then retry Enter once if the hook is
    # still absent; an already submitted prompt leaves an empty composer, so a
    # retry cannot duplicate the text.
    time.sleep(0.8)
    tui.key("enter")
    deadline = time.monotonic() + 30
    retried = False
    started = time.monotonic()
    while time.monotonic() < deadline:
        if any(
            _normalize_text(str(row.get("text") or "")) == _normalize_text(text)
            for row in _events(hook_log, "prompt")
        ):
            return
        if not retried and time.monotonic() - started > 5:
            tui.key("enter")
            retried = True
        time.sleep(0.1)
    raise AssertionError(f"TUI prompt {text!r} was not admitted within 30s")


def _execution_case(
    *,
    label: str,
    run_name: str,
    out_path: Path,
    config_factory: Callable[[FakeProvider], dict[str, Any]],
    work: Callable[
        [Workspace, FakeProvider, TuiSession | None, Path],
        tuple[list[str], dict[str, Any]],
    ],
    agents: list[dict[str, Any]] | None = None,
    extra_env: dict[str, str] | None = None,
    attach_tui: bool = False,
) -> str:
    fake = FakeProvider(MODELS, MODELS)
    fake.behaviors = {model: "ok" for model in MODELS}
    fake.start()
    workspace: Workspace | None = None
    tui: TuiSession | None = None
    tui_outputs: list[str] = []
    summary: dict[str, Any] = {}
    error: BaseException | None = None
    evidence_path = ""
    try:
        workspace = Workspace.create(
            label,
            MODELS,
            MODELS,
            config=config_factory(fake),
        )
        shutil.copytree(FIXTURE_PLUGIN, workspace.plugin_dir, dirs_exist_ok=True)
        shutil.copytree(
            FIXTURE_AGENTS,
            workspace.project / ".opencode" / "agents",
            dirs_exist_ok=True,
        )
        for agent in agents or []:
            _write_agent(workspace, **agent)
        evidence_root = workspace.root / "evidence"
        evidence_root.mkdir(parents=True, exist_ok=True)
        workspace.env["MODELTIER_HOOK_LOG"] = str(evidence_root / "hooks.jsonl")
        workspace.env["MODELTIER_CHOICE"] = "model-a"
        if extra_env:
            workspace.env.update(extra_env)
        workspace.start_server()
        # The private server exposes /openapi.json before location plugins are
        # activated. Reading the agent list forces the location/plugin
        # activation and the core agent-config transform before a case starts.
        workspace.api("GET", "/api/agent")
        hook_log = evidence_root / "hooks.jsonl"
        if attach_tui:
            tui = _start_tui(workspace)
        tui_outputs, summary = work(workspace, fake, tui, hook_log)
    except BaseException as exc:
        error = exc
        summary = {"error": f"{type(exc).__name__}: {exc}"}
    finally:
        cleanup_error: BaseException | None = None
        evidence = None
        if tui is not None:
            try:
                tui_outputs.append(tui.capture())
            except BaseException as exc:
                cleanup_error = _merge_errors(cleanup_error, exc)
            try:
                tui.close()
            except BaseException as exc:
                cleanup_error = _merge_errors(cleanup_error, exc)
        if workspace is not None:
            try:
                evidence = _save_evidence(
                    workspace, out_path, run_name, fake, tui_outputs, summary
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


def _case_post_config(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log):
        _wait_overlay(hook_log)
        text = "GATE2 POST CONFIG TIER"
        completed = workspace.run(
            ["run", "--server", workspace.url, "--agent", "worker", text],
            timeout=45,
        )
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert "FAKE_OK" in completed.stdout, completed.stdout
        row = _wait_prompt(hook_log, text)
        effective = (row.get("effectiveAgentModel") or {}).get("id")
        observed = (row.get("observedModel") or {}).get("id")
        resolved = (row.get("resolvedModel") or {}).get("id")
        assert effective == "tier-standard", row
        assert observed in {None, "tier-standard"}, row
        assert row.get("agentTier") == "standard", row
        assert row.get("agentModel") == "fake/model-c", row
        assert row.get("action") == "resolve-tier", row
        assert row.get("tier") == "standard", row
        assert resolved == "model-a", row
        main = _main_request(fake.requests, text)
        assert main is not None, fake.requests
        assert main.get("model") == "model-a", main
        assert all(
            not str(request.get("model", "")).startswith("tier-")
            for request in fake.requests
        ), fake.requests
        return [], {
            "case": "post_config_tier_beats_model",
            "exit": completed.returncode,
            "hook": row,
            "main_request_model": main.get("model"),
            "requests": _model_ids(fake.requests),
            "overlay": [
                item
                for item in _events(hook_log, "overlay")
                if item.get("agent") == "worker"
                and item.get("phase") == "post-config"
            ],
        }

    return _execution_case(
        label="gate2-post-config",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("worker", fake),
        work=work,
    )


def _case_fixed_model(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log):
        _wait_overlay(hook_log)
        text = "GATE2 FIXED MODEL"
        completed = workspace.run(
            ["run", "--server", workspace.url, "--agent", "fixed", text],
            timeout=45,
        )
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert "FAKE_OK" in completed.stdout, completed.stdout
        row = _wait_prompt(hook_log, text)
        assert (row.get("effectiveAgentModel") or {}).get("id") == "model-c", row
        assert (row.get("observedModel") or {}).get("id") in {None, "model-c"}, row
        assert row.get("agentTier") is None, row
        assert row.get("agentModel") == "fake/model-c", row
        assert row.get("action") == "preserve-native", row
        assert row.get("tier") is None, row
        main = _main_request(fake.requests, text)
        assert main is not None, fake.requests
        assert main.get("model") == "model-c", main
        return [], {
            "case": "agent_model_without_tier_is_fixed",
            "exit": completed.returncode,
            "hook": row,
            "main_request_model": main.get("model"),
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate2-fixed",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("worker", fake),
        work=work,
    )


def _case_invocation(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log):
        _wait_overlay(hook_log)
        text = "GATE2 INVOCATION MODEL"
        completed = workspace.run(
            [
                "run",
                "--server",
                workspace.url,
                "--agent",
                "worker",
                "-m",
                "fake/model-a",
                text,
            ],
            timeout=45,
        )
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert "FAKE_OK" in completed.stdout, completed.stdout
        row = _wait_prompt(hook_log, text)
        assert (row.get("effectiveAgentModel") or {}).get("id") == "tier-standard", row
        assert (row.get("observedModel") or {}).get("id") == "model-a", row
        assert row.get("agentTier") == "standard", row
        assert row.get("action") == "preserve-invocation", row
        assert row.get("tier") is None, row
        main = _main_request(fake.requests, text)
        assert main is not None, fake.requests
        assert main.get("model") == "model-a", main
        assert all(
            not str(request.get("model", "")).startswith("tier-")
            for request in fake.requests
        ), fake.requests
        return [], {
            "case": "invocation_beats_tier",
            "exit": completed.returncode,
            "hook": row,
            "main_request_model": main.get("model"),
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate2-invocation",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("worker", fake),
        work=work,
    )


def _case_picker(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log):
        assert tui is not None
        _wait_overlay(hook_log)
        _open_model_picker(tui)
        _choose_model(tui, "tier-lowCost")
        text = "GATE2 PICKER TIER"
        _send_prompt(tui, hook_log, text)
        row = _wait_prompt(hook_log, text)
        assert (row.get("effectiveAgentModel") or {}).get("id") == "tier-standard", row
        assert (row.get("observedModel") or {}).get("id") == "tier-lowCost", row
        assert row.get("agentTier") == "standard", row
        assert row.get("action") == "resolve-tier", row
        assert row.get("tier") == "lowCost", row
        assert (row.get("resolvedModel") or {}).get("id") == "model-b", row
        _wait(
            lambda: _main_request(fake.requests, text) is not None,
            timeout=30,
            label="picker provider request",
        )
        main = _main_request(fake.requests, text)
        assert main is not None, fake.requests
        assert main.get("model") == "model-b", main
        assert all(
            not str(request.get("model", "")).startswith("tier-")
            for request in fake.requests
        ), fake.requests
        return [tui.capture()], {
            "case": "picker_marker_beats_agent_tier",
            "hook": row,
            "main_request_model": main.get("model"),
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate2-picker",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("worker", fake),
        work=work,
        attach_tui=True,
    )


def _case_reload(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log):
        before = len(_wait_overlay(hook_log))
        completed = workspace.run(
            ["reload", "--server", workspace.url], timeout=45
        )
        assert completed.returncode == 0, (
            f"reload exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert "Configuration reloaded" in completed.stdout, completed.stdout
        after = _wait_overlay(hook_log, minimum=before + 1)
        time.sleep(0.5)

        observations: list[dict[str, Any]] = []

        def run_case(*, agent: str, text: str, explicit: str | None = None) -> dict:
            command = [
                "run",
                "--server",
                workspace.url,
                "--agent",
                agent,
            ]
            if explicit is not None:
                command.extend(["-m", explicit])
            command.append(text)
            result = workspace.run(command, timeout=45)
            assert result.returncode == 0, (
                f"{agent} exited {result.returncode}: {result.stdout}\n{result.stderr}"
            )
            assert "FAKE_OK" in result.stdout, result.stdout
            row = _wait_prompt(hook_log, text)
            main = _main_request(fake.requests, text)
            assert main is not None, fake.requests
            observations.append(
                {
                    "agent": agent,
                    "text": text,
                    "explicit": explicit,
                    "hook": row,
                    "main_request_model": main.get("model"),
                    "exit": result.returncode,
                }
            )
            return observations[-1]

        tier = run_case(agent="worker", text="GATE2 RELOAD TIER")
        assert (tier["hook"].get("effectiveAgentModel") or {}).get("id") == "tier-standard", tier
        assert tier["hook"].get("action") == "resolve-tier", tier
        assert tier["hook"].get("tier") == "standard", tier
        assert tier["main_request_model"] == "model-a", tier

        fixed = run_case(agent="fixed", text="GATE2 RELOAD FIXED")
        assert (fixed["hook"].get("effectiveAgentModel") or {}).get("id") == "model-c", fixed
        assert fixed["hook"].get("action") == "preserve-native", fixed
        assert fixed["hook"].get("tier") is None, fixed
        assert fixed["main_request_model"] == "model-c", fixed

        explicit = run_case(
            agent="worker",
            text="GATE2 RELOAD EXPLICIT",
            explicit="fake/model-a",
        )
        assert (explicit["hook"].get("effectiveAgentModel") or {}).get("id") == "tier-standard", explicit
        assert explicit["hook"].get("action") == "preserve-invocation", explicit
        assert explicit["main_request_model"] == "model-a", explicit

        assert all(
            not str(request.get("model", "")).startswith("tier-")
            for request in fake.requests
        ), fake.requests
        return [], {
            "case": "reload_preserves_precedence",
            "reload_exit": completed.returncode,
            "reload_stdout": completed.stdout,
            "overlay_before": before,
            "overlay_after": len(after),
            "observations": observations,
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate2-reload",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("worker", fake),
        work=work,
    )


def _case_noninteractive_aux(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log):
        _wait_overlay(hook_log)
        observations: list[dict[str, Any]] = []

        def run_case(
            *,
            label: str,
            text: str,
            agent: str | None = None,
        ) -> dict[str, Any]:
            command = ["run", "--server", workspace.url]
            if agent is not None:
                command.extend(["--agent", agent])
            command.append(text)
            result = workspace.run(command, timeout=45)
            assert result.returncode == 0, (
                f"{label} exited {result.returncode}: {result.stdout}\n{result.stderr}"
            )
            assert "FAKE_OK" in result.stdout, result.stdout
            row = _wait_prompt(hook_log, text)
            _wait(
                lambda: _main_request(fake.requests, text) is not None,
                timeout=30,
                label=f"{label} main provider request",
            )
            main = _main_request(fake.requests, text)
            assert main is not None, fake.requests
            observations.append(
                {
                    "label": label,
                    "agent": agent,
                    "text": text,
                    "exit": result.returncode,
                    "hook": row,
                    "main_request_model": main.get("model"),
                }
            )
            return observations[-1]

        valid = run_case(label="valid-tier", text="GATE2 AUX VALID TIER", agent="worker")
        assert (valid["hook"].get("effectiveAgentModel") or {}).get("id") == "tier-standard", valid
        assert valid["hook"].get("action") == "resolve-tier", valid
        assert valid["hook"].get("tier") == "standard", valid
        assert valid["main_request_model"] == "model-a", valid

        fixed = run_case(label="no-tier", text="GATE2 AUX NO TIER", agent="fixed")
        assert (fixed["hook"].get("effectiveAgentModel") or {}).get("id") == "model-c", fixed
        assert fixed["hook"].get("action") == "preserve-native", fixed
        assert fixed["hook"].get("tier") is None, fixed
        assert fixed["main_request_model"] == "model-c", fixed

        for label, text, agent in (
            ("invalid-tier", "GATE2 AUX INVALID TIER", "gate2-invalid"),
            ("empty-tier", "GATE2 AUX EMPTY TIER", "gate2-empty"),
            ("absent-tier", "GATE2 AUX ABSENT TIER", "gate2-none"),
        ):
            entry = run_case(label=label, text=text, agent=agent)
            effective = (entry["hook"].get("effectiveAgentModel") or {}).get("id")
            assert effective in {None, "model-c"}, entry
            assert entry["hook"].get("action") == "preserve-native", entry
            assert entry["hook"].get("tier") is None, entry
            assert entry["main_request_model"] == "model-c", entry

        # The auxiliary title path runs concurrently with the first prompt. It
        # must observe a concrete/native model and never a tier marker.
        def has_title(label: str) -> bool:
            return any(
                label in text
                for text in (
                    "\n".join(_request_texts(request))
                    for request in fake.requests
                    if _is_title_request(request)
                )
            )

        _wait(
            lambda: has_title("GATE2 AUX VALID TIER"),
            timeout=20,
            label="auxiliary title request for valid-tier session",
        )
        _wait(
            lambda: has_title("GATE2 AUX NO TIER"),
            timeout=20,
            label="auxiliary title request for no-tier session",
        )
        title_rows = _events(hook_log, "title")
        assert title_rows, "no auxiliary title hook observations"
        assert all(
            not str((row.get("model") or {}).get("id", "")).startswith("tier-")
            for row in title_rows
        ), title_rows
        assert all(row.get("kind") == "title" for row in title_rows), title_rows
        title_requests = [request for request in fake.requests if _is_title_request(request)]
        assert title_requests, fake.requests
        assert all(
            not str(request.get("model", "")).startswith("tier-")
            for request in title_requests
        ), title_requests

        def title_models(label: str) -> list[str]:
            return [
                str(request.get("model"))
                for request in title_requests
                if label in "\n".join(_request_texts(request))
            ]

        assert title_models("GATE2 AUX VALID TIER") == ["model-a"], title_requests
        assert title_models("GATE2 AUX NO TIER") == ["model-c"], title_requests
        assert all(
            not str(request.get("model", "")).startswith("tier-")
            for request in fake.requests
        ), fake.requests
        assert not _events(hook_log, "marker_blocked"), _events(hook_log, "marker_blocked")
        return [], {
            "case": "noninteractive_aux_no_marker",
            "observations": observations,
            "title_hooks": title_rows,
            "title_request_models": [request.get("model") for request in title_requests],
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate2-aux",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("worker", fake),
        work=work,
        agents=[
            {"name": "gate2-invalid", "tier": "missingTier"},
            {"name": "gate2-empty", "tier": ""},
            {"name": "gate2-none"},
        ],
        extra_env={"MODELTIER_GATE2_TITLE_DISPATCH": "1"},
    )


CASES: tuple[tuple[str, Callable[[Path, str], str]], ...] = (
    ("post_config_tier_beats_model", _case_post_config),
    ("agent_model_without_tier_is_fixed", _case_fixed_model),
    ("invocation_beats_tier", _case_invocation),
    ("picker_marker_beats_agent_tier", _case_picker),
    ("reload_preserves_precedence", _case_reload),
    ("noninteractive_aux_no_marker", _case_noninteractive_aux),
)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default="validation/results/gate2.json",
        help="gate result JSON path (default: validation/results/gate2.json)",
    )
    args = parser.parse_args(argv)
    out_path = Path(args.out)
    if not out_path.is_absolute():
        out_path = PROJECT_ROOT / out_path
    out_path = out_path.resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")

    cases: list[dict[str, Any]] = []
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
        print(f"GATE 2 FAIL\n  environment_version: {exc}")
        return 2

    for name, runner in CASES:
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
                    "evidence": f"gate 2 case {name} failed; see evidence directory",
                    "stop_reason": f"{type(exc).__name__}: {exc}",
                }
            )
            print(f"FAIL {name}: {type(exc).__name__}: {exc}")

    status = "pass" if all(case["status"] == "pass" for case in cases) else "fail"
    result = {"gate": GATE, "status": status, "cases": cases}
    out_path.write_text(json.dumps(result, indent=2) + "\n")
    if status == "pass":
        print(f"GATE 2 PASS (OpenCode {version}, source {SOURCE_TAG})")
        return 0
    print("GATE 2 FAIL — record the failing case and continue safely")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
