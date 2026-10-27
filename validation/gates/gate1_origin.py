#!/usr/bin/env python3
"""Gate 1: exact submission origin and TUI preflight handoff.

Cases exercise a private server shared by an attached real TUI and `opencode
run`, a real model picker, preflight confirm/cancel, explicit CLI models,
headless native resolution, a child session, and missing selection rejection.

Only public plugin APIs are used. The fake provider is the sole model
boundary; every case records hook observations, TUI observations, exact
provider request models, and an evidence directory before cleanup.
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
GATE = 1
MODELS = ["model-a", "model-b", "model-c"]
FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "gate1" / "plugin"
ORIGIN_VARIANT = "modeltier-terminal-origin"
CASE_NAMES = (
    "new_session_real_model",
    "mixed_origin_same_session",
    "noninteractive_invalid_tier_native",
    "picker_tier_vs_concrete",
    "explicit_cli_model",
    "preflight_cancel",
    "child_origin_propagation",
    "missing_selection_rejected",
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


def _text_occurrences(requests: list[dict[str, Any]], text: str) -> int:
    count = 0
    for request in requests:
        for message in request.get("messages", []):
            content = message.get("content") if isinstance(message, dict) else None
            if isinstance(content, str) and content.count(text):
                count += content.count(text)
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and isinstance(part.get("text"), str):
                        count += part["text"].count(text)
    return count


def _check_version() -> str:
    approved = APPROVED_TEMP_ROOT.resolve()
    approved.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="modeltier-gate1-version-", dir=str(approved))).resolve()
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
    spawn_child: bool = False,
) -> str:
    lines = ["---", f"description: Gate 1 {name}", f"mode: {mode}"]
    if model is not None:
        lines.append(f"model: {model}")
    if tier is not None:
        lines.append(f"modelTier: {tier}")
    if spawn_child:
        lines.append("spawnChild: true")
    lines.extend(["---", "", f"Gate 1 validation agent {name}.", ""])
    return "\n".join(lines)


def _write_agent(
    workspace: Workspace,
    name: str,
    *,
    mode: str = "primary",
    model: str | None = None,
    tier: str | None = None,
    spawn_child: bool = False,
) -> None:
    directory = workspace.project / ".opencode" / "agents"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{name}.md").write_text(
        _agent_markdown(
            name, mode=mode, model=model, tier=tier, spawn_child=spawn_child
        )
    )


def _base_config(agent: str, fake: FakeProvider) -> dict[str, Any]:
    return {
        "model": "fake/model-c",
        "default_agent": agent,
        "providers": {"fake": {"settings": {"baseURL": f"{fake.url}/v1"}}},
    }


def _start_tui(
    workspace: Workspace, tui_log: Path, *, timeout: float = 30
) -> TuiSession:
    workspace.env["MODELTIER_TUI_LOG"] = str(tui_log)
    tui = TuiSession(workspace, ["--server", workspace.url])
    tui.wait_for(
        lambda: any(row.get("event") == "setup" for row in _jsonl(tui_log)),
        timeout=timeout,
    )
    tui.wait_for(
        lambda: "Ask anything" in tui.capture() or "ctrl+p" in tui.capture(),
        timeout=timeout,
    )
    time.sleep(1.0)
    return tui


def _wait_event(
    tui: TuiSession, path: Path, event: str, *, minimum: int = 1, timeout: float = 30
) -> list[dict[str, Any]]:
    tui.wait_for(
        lambda: len([row for row in _jsonl(path) if row.get("event") == event])
        >= minimum,
        timeout=timeout,
    )
    return [row for row in _jsonl(path) if row.get("event") == event]


def _wait_requests(tui: TuiSession, fake: FakeProvider, count: int, timeout: float = 45) -> None:
    tui.wait_for(lambda: len(fake.requests) >= count, timeout=timeout)


def _intercept_count(tui_log: Path) -> int:
    return len(_events(tui_log, "intercept"))


def _send_prompt(tui: TuiSession, tui_log: Path, text: str) -> None:
    # Model dialogs can leave focus on their just-disposed renderable for a
    # frame. A no-op edit returns focus to the composer without emitting text.
    tui.send("x")
    tui.key("backspace")
    time.sleep(0.4)
    before = _intercept_count(tui_log)
    tui.send(text)
    tui.key("enter")
    tui.wait_for(lambda: _intercept_count(tui_log) > before, timeout=25)


def _confirm(tui: TuiSession, tui_log: Path) -> None:
    before = len(_events(tui_log, "choice"))
    tui.key("enter")
    tui.wait_for(lambda: len(_events(tui_log, "choice")) > before, timeout=20)


def _cancel(tui: TuiSession, tui_log: Path) -> None:
    before = len(_events(tui_log, "choice"))
    tui.key("escape")
    tui.wait_for(lambda: len(_events(tui_log, "choice")) > before, timeout=20)


def _open_model_picker(tui: TuiSession) -> None:
    # A no-op edit makes the composer own focus after route navigation; then
    # send the real leader sequence ctrl+x m.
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
    time.sleep(0.8)
    tui.key("enter")
    # The real picker opens the real variant dialog after the model selection.
    # Its first frame can arrive after the selection frame, so poll before
    # sending any composer text.
    deadline = time.monotonic() + 8
    opened = False
    while time.monotonic() < deadline:
        if "● Default" in tui.capture() or "Select variant" in tui.capture():
            opened = True
            break
        time.sleep(0.2)
    if opened:
        tui.key("enter")
        time.sleep(1.0)
    time.sleep(0.8)


def _execution_case(
    *,
    label: str,
    run_name: str,
    out_path: Path,
    config_factory: Callable[[FakeProvider], dict[str, Any]],
    agents: list[dict[str, Any]],
    work: Callable[
        [Workspace, FakeProvider, TuiSession | None, Path, Path], tuple[list[str], dict[str, Any]]
    ],
    attach_tui: bool = True,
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
        shutil.copytree(FIXTURE, workspace.plugin_dir, dirs_exist_ok=True)
        for agent in agents:
            _write_agent(workspace, **agent)
        evidence_root = workspace.root / "evidence"
        evidence_root.mkdir(parents=True, exist_ok=True)
        workspace.env["MODELTIER_HOOK_LOG"] = str(evidence_root / "hooks.jsonl")
        workspace.env["MODELTIER_TUI_LOG"] = str(evidence_root / "tui.jsonl")
        workspace.env["MODELTIER_BARRIER_DIR"] = str(evidence_root / "barrier")
        workspace.env["MODELTIER_CHOICE"] = "model-a"
        workspace.start_server()
        tui_log = evidence_root / "tui.jsonl"
        if attach_tui:
            tui = _start_tui(workspace, tui_log)
        tui_outputs, summary = work(
            workspace, fake, tui, evidence_root / "hooks.jsonl", tui_log
        )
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


def _case_new_session_real_model(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log, tui_log):
        assert tui is not None
        # No configured model/tier: the concrete model must come from the real
        # TUI picker, which is an explicit user selection. This is distinct from
        # the remembered/default model in missing_selection_rejected.
        _open_model_picker(tui)
        _choose_model(tui, "model-a")
        text = "GATE1 NEW SESSION PICKER MODEL"
        _send_prompt(tui, tui_log, text)
        blocked = _events(tui_log, "blocked")
        if blocked:
            raise AssertionError(
                "explicit concrete picker model was blocked: "
                + json.dumps(blocked[-1], sort_keys=True)
            )
        intercepts = _events(tui_log, "intercept")
        assert intercepts, "TUI preflight did not run"
        assert intercepts[-1].get("modelID") == "model-a", intercepts[-1]
        hooks_before = len(_jsonl(hook_log))
        requests_before = len(fake.requests)
        assert hooks_before == 0, f"prompt escaped preflight: {_jsonl(hook_log)}"
        assert requests_before == 0, f"provider escaped preflight: {fake.requests}"
        _confirm(tui, tui_log)
        _wait_requests(tui, fake, 1)
        tui.wait_for(lambda: len(_jsonl(hook_log)) >= 1, timeout=30)
        time.sleep(0.3)
        hooks = _jsonl(hook_log)
        observations = _events(tui_log, "choice")
        assert len(hooks) == 1, hooks
        row = hooks[0]
        assert row.get("origin") == "tui", row
        assert row.get("action") == "strip-origin", row
        assert (row.get("observedModel") or {}).get("id") == "model-a", row
        assert (row.get("observedModel") or {}).get("variant") == ORIGIN_VARIANT, row
        assert (row.get("resolvedModel") or {}).get("id") == "model-a", row
        assert row.get("text") == text, row
        assert observations and observations[-1].get("choice") == "continue", observations
        assert [item.get("modelID") for item in intercepts][-1] == "model-a", intercepts
        assert _model_ids(fake.requests) == ["model-a"], fake.requests
        assert _text_occurrences(fake.requests, text) == 1, fake.requests
        assert all("tier-" not in model for model in _model_ids(fake.requests)), fake.requests
        return [tui.capture()], {
            "case": "new_session_real_model",
            "selection_source": "real_tui_model_picker",
            "configured_agent_model": None,
            "configured_agent_tier": None,
            "intercepts": intercepts,
            "hooks": hooks,
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate1-new-real",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("gate1", fake),
        agents=[{"name": "gate1"}],
        work=work,
    )


def _case_mixed_origin(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log, tui_log):
        assert tui is not None
        setup_text = "GATE1 MIXED SETUP"
        _send_prompt(tui, tui_log, setup_text)
        _confirm(tui, tui_log)
        _wait_requests(tui, fake, 1)
        tui.wait_for(lambda: len(_jsonl(hook_log)) >= 1, timeout=30)
        setup_hook = _jsonl(hook_log)[0]
        session_id = setup_hook.get("sessionID")
        assert isinstance(session_id, str) and session_id, setup_hook
        assert setup_hook.get("origin") == "tui", setup_hook
        assert (setup_hook.get("resolvedModel") or {}).get("id") == "model-b", setup_hook
        assert _model_ids(fake.requests) == ["model-b"], fake.requests

        # Keep an explicit local session draft on model-c while the concurrent
        # CLI request switches the durable session to model-a. The TUI request
        # must carry its own origin/model instead of consuming the CLI state.
        _open_model_picker(tui)
        _choose_model(tui, "model-c")
        tui_text = "GATE1 MIXED TUI"
        _send_prompt(tui, tui_log, tui_text)
        assert _events(tui_log, "intercept")[-1].get("modelID") == "model-c", _events(
            tui_log, "intercept"
        )[-1]
        intercepts_before = _intercept_count(tui_log)
        hooks_before = len(_jsonl(hook_log))
        requests_before = len(fake.requests)
        started = time.monotonic()
        completed = workspace.run(
            [
                "run",
                "--server",
                workspace.url,
                "--session",
                session_id,
                "--agent",
                "gate1",
                "-m",
                "fake/model-a",
                "GATE1 MIXED CLI",
            ],
            timeout=45,
        )
        elapsed = time.monotonic() - started
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert "FAKE_OK" in completed.stdout, completed.stdout
        assert elapsed < 30, f"run waited {elapsed:.1f}s while TUI dialog was open"
        tui.wait_for(lambda: len(_jsonl(hook_log)) >= hooks_before + 1, timeout=30)
        cli_hook = _jsonl(hook_log)[hooks_before]
        assert cli_hook.get("origin") == "cli", cli_hook
        assert cli_hook.get("action") == "preserve-explicit", cli_hook
        assert (cli_hook.get("observedModel") or {}).get("id") == "model-a", cli_hook
        assert (cli_hook.get("observedModel") or {}).get("variant") in {None, "default"}, cli_hook
        assert _intercept_count(tui_log) == intercepts_before, (
            "the noninteractive run opened or consumed a TUI dialog"
        )
        assert _model_ids(fake.requests)[requests_before:] == ["model-a"], fake.requests

        _confirm(tui, tui_log)
        _wait_requests(tui, fake, requests_before + 2)
        tui.wait_for(lambda: len(_jsonl(hook_log)) >= hooks_before + 2, timeout=30)
        time.sleep(0.3)
        tui_hook = _jsonl(hook_log)[hooks_before + 1]
        assert tui_hook.get("origin") == "tui", tui_hook
        assert tui_hook.get("action") == "strip-origin", tui_hook
        assert (tui_hook.get("observedModel") or {}).get("variant") == ORIGIN_VARIANT, tui_hook
        assert (tui_hook.get("resolvedModel") or {}).get("id") == "model-c", tui_hook
        assert tui_hook.get("text") == tui_text, tui_hook
        assert _model_ids(fake.requests)[requests_before:] == ["model-a", "model-c"], fake.requests

        # Overlapping admissions at a public hook barrier. The preflight-wait
        # subscenario above is retained as a separate, weaker coexistence test.
        barrier = workspace.root / "evidence" / "barrier"
        overlap_results: list[dict] = []

        def reset_barrier() -> None:
            if barrier.exists():
                shutil.rmtree(barrier)
            barrier.mkdir(parents=True)
            (barrier / "active").write_text("")

        def entered() -> list[Path]:
            return sorted(
                barrier.glob("entered-*"), key=lambda item: item.stat().st_mtime
            )

        def release_all() -> None:
            for item in entered():
                message_id = item.name.removeprefix("entered-")
                (barrier / f"release-{message_id}").write_text("")

        def run_overlap(order: str) -> dict:
            reset_barrier()
            _open_model_picker(tui)
            _choose_model(tui, "model-c")
            before_requests = len(fake.requests)
            before_hooks = len(_jsonl(hook_log))
            tui_text = f"GATE1 OVERLAP TUI {order.upper()}"
            cli_text = f"GATE1 OVERLAP CLI {order.upper()}"
            cli_result: dict[str, object] = {}

            def cli_run() -> None:
                try:
                    cli_result["process"] = workspace.run(
                        [
                            "run",
                            "--server",
                            workspace.url,
                            "--session",
                            session_id,
                            "--agent",
                            "gate1",
                            "-m",
                            "fake/model-a",
                            cli_text,
                        ],
                        timeout=60,
                    )
                except BaseException as exc:
                    cli_result["error"] = f"{type(exc).__name__}: {exc}"

            thread = threading.Thread(target=cli_run, daemon=True)
            try:
                if order == "tui-first":
                    _send_prompt(tui, tui_log, tui_text)
                    _confirm(tui, tui_log)
                    tui.wait_for(lambda: len(entered()) >= 1, timeout=30)
                    thread.start()
                    tui.wait_for(lambda: len(entered()) >= 2, timeout=30)
                elif order == "cli-first":
                    thread.start()
                    tui.wait_for(lambda: len(entered()) >= 1, timeout=30)
                    _send_prompt(tui, tui_log, tui_text)
                    _confirm(tui, tui_log)
                    tui.wait_for(lambda: len(entered()) >= 2, timeout=30)
                else:
                    raise ValueError(order)
            finally:
                release_all()
                if thread.ident is not None:
                    thread.join(timeout=60)
            tui.wait_for(
                lambda: len(fake.requests) >= before_requests + 2
                or "error" in cli_result,
                timeout=60,
            )
            time.sleep(0.5)
            rows = [
                row
                for row in _jsonl(hook_log)[before_hooks:]
                if row.get("event") == "prompt"
            ]
            requests_after = _model_ids(fake.requests)[before_requests:]
            result = {
                "order": order,
                "tui_text": tui_text,
                "cli_text": cli_text,
                "rows": rows,
                "requests": requests_after,
                "cli": {
                    key: (
                        {
                            "returncode": value.returncode,
                            "stdout": value.stdout,
                            "stderr": value.stderr,
                        }
                        if key == "process"
                        else value
                    )
                    for key, value in cli_result.items()
                },
                "barrier_files": sorted(item.name for item in barrier.glob("*")),
            }
            overlap_results.append(result)
            return result

        tui_first = run_overlap("tui-first")

        failures: list[str] = []
        for result in (tui_first,):
            rows = result["rows"]
            tui_row = next(
                (row for row in rows if row.get("text") == result["tui_text"]), None
            )
            cli_row = next(
                (
                    row
                    for row in rows
                    if str(row.get("text") or "").strip('"') == result["cli_text"]
                ),
                None,
            )
            if tui_row is None:
                failures.append(f"{result['order']}: TUI admission not observed")
            else:
                if tui_row.get("origin") != "tui":
                    failures.append(
                        f"{result['order']}: TUI origin became {tui_row.get('origin')!r}"
                    )
                if (tui_row.get("resolvedModel") or {}).get("id") != "model-c":
                    failures.append(
                        f"{result['order']}: TUI intent model-c became "
                        f"{(tui_row.get('resolvedModel') or {}).get('id')!r}"
                    )
            if cli_row is None:
                failures.append(f"{result['order']}: CLI admission not observed")
            else:
                if cli_row.get("origin") != "cli":
                    failures.append(
                        f"{result['order']}: CLI origin became {cli_row.get('origin')!r}"
                    )
                if (cli_row.get("resolvedModel") or {}).get("id") != "model-a":
                    failures.append(
                        f"{result['order']}: CLI intent model-a became "
                        f"{(cli_row.get('resolvedModel') or {}).get('id')!r}"
                    )
        if failures:
            raise AssertionError(
                "overlapping same-session admissions lost per-submission identity: "
                + "; ".join(failures)
                + " | evidence="
                + json.dumps(overlap_results, sort_keys=True)
            )

        return [tui.capture()], {
            "case": "mixed_origin_same_session",
            "sessionID": session_id,
            "run_seconds": round(elapsed, 3),
            "hooks": _jsonl(hook_log),
            "requests": _model_ids(fake.requests),
            "preflight_wait": {
                "run_seconds": round(elapsed, 3),
                "requests": ["model-a", "model-c"],
            },
            "overlap": overlap_results,
        }

    return _execution_case(
        label="gate1-mixed",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("gate1", fake),
        agents=[
            {
                "name": "gate1",
                "model": "fake/tier-lowCost",
                "tier": "lowCost",
            }
        ],
        work=work,
    )


def _case_noninteractive_native(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log, tui_log):
        labels = [
            ("gate1-invalid", "GATE1 NATIVE INVALID TIER"),
            ("gate1-empty", "GATE1 NATIVE EMPTY TIER"),
            ("gate1-none", "GATE1 NATIVE NO SELECTION"),
        ]
        results = []
        for agent, text in labels:
            before_requests = len(fake.requests)
            before_hooks = len(_jsonl(hook_log))
            completed = workspace.run(
                ["run", "--server", workspace.url, "--agent", agent, text],
                timeout=45,
            )
            assert completed.returncode == 0, (
                f"{agent} exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
            )
            assert "FAKE_OK" in completed.stdout, completed.stdout
            time.sleep(0.2)
            hooks = _jsonl(hook_log)[before_hooks:]
            requests = _model_ids(fake.requests)[before_requests:]
            assert len(hooks) == 1, (agent, hooks)
            row = hooks[0]
            assert row.get("origin") == "native", (agent, row)
            assert row.get("action") == "preserve-native", (agent, row)
            assert (row.get("observedModel") or {}).get("variant") is None, row
            assert requests and all("tier-" not in model for model in requests), (
                agent,
                requests,
            )
            results.append(
                {
                    "agent": agent,
                    "exit": completed.returncode,
                    "hook": row,
                    "requests": requests,
                }
            )
        native_models = {tuple(item["requests"]) for item in results}
        assert len(native_models) == 1, results

        # Control: a valid tier in a headless run still resolves to a same-tier
        # member. The invalid/empty/absent cases above must not have done this.
        before_requests = len(fake.requests)
        before_hooks = len(_jsonl(hook_log))
        valid = workspace.run(
            [
                "run",
                "--server",
                workspace.url,
                "--agent",
                "gate1-valid",
                "GATE1 NATIVE VALID CONTROL",
            ],
            timeout=45,
        )
        assert valid.returncode == 0, (
            f"valid control exited {valid.returncode}: {valid.stdout}\n{valid.stderr}"
        )
        assert "FAKE_OK" in valid.stdout, valid.stdout
        time.sleep(0.2)
        valid_hooks = _jsonl(hook_log)[before_hooks:]
        valid_requests = _model_ids(fake.requests)[before_requests:]
        assert len(valid_hooks) == 1, valid_hooks
        valid_hook = valid_hooks[0]
        assert valid_hook.get("origin") == "native", valid_hook
        assert valid_hook.get("action") == "resolve-tier", valid_hook
        assert valid_hook.get("tier") == "standard", valid_hook
        assert valid_requests == ["model-a"], valid_requests
        assert all("tier-" not in model for model in valid_requests), valid_requests
        return [], {
            "case": "noninteractive_invalid_tier_native",
            "invalid_or_absent": results,
            "valid_headless_control": {
                "agent": "gate1-valid",
                "exit": valid.returncode,
                "hook": valid_hook,
                "requests": valid_requests,
            },
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate1-native",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("gate1-none", fake),
        agents=[
            {"name": "gate1-invalid", "tier": "missingTier"},
            {"name": "gate1-empty", "tier": ""},
            {"name": "gate1-none"},
            {
                "name": "gate1-valid",
                "model": "fake/tier-standard",
                "tier": "standard",
            },
        ],
        work=work,
        attach_tui=False,
    )


def _case_picker(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log, tui_log):
        assert tui is not None
        _open_model_picker(tui)
        _choose_model(tui, "tier-standard")
        tier_text = "GATE1 PICKER TIER"
        _send_prompt(tui, tui_log, tier_text)
        tier_intercept = _events(tui_log, "intercept")[-1]
        assert tier_intercept.get("modelID") == "tier-standard", tier_intercept
        _confirm(tui, tui_log)
        _wait_requests(tui, fake, 1)
        tui.wait_for(lambda: len(_jsonl(hook_log)) >= 1, timeout=30)
        tier_hook = _jsonl(hook_log)[0]
        assert tier_hook.get("origin") == "tui", tier_hook
        assert tier_hook.get("action") == "resolve-tier", tier_hook
        assert tier_hook.get("tier") == "standard", tier_hook
        assert (tier_hook.get("resolvedModel") or {}).get("id") in {"model-a", "model-c"}, tier_hook
        assert _model_ids(fake.requests) == ["model-a"], fake.requests

        _open_model_picker(tui)
        _choose_model(tui, "model-c")
        concrete_text = "GATE1 PICKER CONCRETE"
        _send_prompt(tui, tui_log, concrete_text)
        concrete_intercept = _events(tui_log, "intercept")[-1]
        assert concrete_intercept.get("modelID") == "model-c", concrete_intercept
        _confirm(tui, tui_log)
        _wait_requests(tui, fake, 2)
        tui.wait_for(lambda: len(_jsonl(hook_log)) >= 2, timeout=30)
        time.sleep(0.3)
        concrete_hook = _jsonl(hook_log)[1]
        assert concrete_hook.get("origin") == "tui", concrete_hook
        assert concrete_hook.get("action") == "strip-origin", concrete_hook
        assert (concrete_hook.get("resolvedModel") or {}).get("id") == "model-c", concrete_hook
        assert _model_ids(fake.requests) == ["model-a", "model-c"], fake.requests
        assert all("tier-" not in model for model in _model_ids(fake.requests)), fake.requests
        return [tui.capture()], {
            "case": "picker_tier_vs_concrete",
            "intercepts": _events(tui_log, "intercept"),
            "hooks": _jsonl(hook_log),
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate1-picker",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("gate1", fake),
        agents=[
            {
                "name": "gate1",
                "model": "fake/tier-lowCost",
                "tier": "lowCost",
            }
        ],
        work=work,
    )


def _case_explicit_cli(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log, tui_log):
        completed = workspace.run(
            [
                "run",
                "--server",
                workspace.url,
                "--agent",
                "gate1",
                "-m",
                "fake/model-c",
                "GATE1 EXPLICIT CLI",
            ],
            timeout=45,
        )
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert "FAKE_OK" in completed.stdout, completed.stdout
        hooks = _jsonl(hook_log)
        assert len(hooks) == 1, hooks
        row = hooks[0]
        assert row.get("origin") == "cli", row
        assert row.get("action") == "preserve-explicit", row
        assert (row.get("observedModel") or {}).get("id") == "model-c", row
        assert (row.get("observedModel") or {}).get("variant") in {None, "default"}, row
        assert _model_ids(fake.requests) == ["model-c"], fake.requests
        assert all("tier-" not in model for model in _model_ids(fake.requests)), fake.requests
        return [], {
            "case": "explicit_cli_model",
            "hook": row,
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate1-explicit",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("gate1", fake),
        agents=[
            {
                "name": "gate1",
                "model": "fake/tier-standard",
                "tier": "standard",
            }
        ],
        work=work,
        attach_tui=False,
    )


def _case_preflight_cancel(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log, tui_log):
        assert tui is not None
        text = "GATE1 CANCEL DRAFT"
        _send_prompt(tui, tui_log, text)
        hooks_before = len(_jsonl(hook_log))
        requests_before = len(fake.requests)
        assert hooks_before == 0, _jsonl(hook_log)
        assert requests_before == 0, fake.requests
        _cancel(tui, tui_log)
        time.sleep(0.6)
        choices = _events(tui_log, "choice")
        assert choices and choices[-1].get("choice") is None, choices
        assert len(_jsonl(hook_log)) == hooks_before, "cancel admitted a prompt"
        assert len(fake.requests) == requests_before, "cancel dispatched a provider request"
        assert not _events(tui_log, "tagged"), "cancel set an origin tag"
        capture = tui.capture()
        return [capture], {
            "case": "preflight_cancel",
            "choices": choices,
            "hooks": _jsonl(hook_log),
            "requests": _model_ids(fake.requests),
            "draft_text_visible": text in capture,
        }

    return _execution_case(
        label="gate1-cancel",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("gate1", fake),
        agents=[{"name": "gate1", "model": "fake/model-a"}],
        work=work,
    )


def _case_child_origin(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log, tui_log):
        assert tui is not None
        fake.tool_calls = {
            "GATE1 NATIVE SPAWN": {
                "name": "subagent",
                "arguments": {
                    "agent": "child-worker",
                    "description": "Gate1 native child",
                    "prompt": "GATE1 NATIVE CHILD TASK",
                },
            }
        }
        text = "GATE1 NATIVE SPAWN"
        _send_prompt(tui, tui_log, text)
        _confirm(tui, tui_log)
        _wait_requests(tui, fake, 3)
        tui.wait_for(
            lambda: len(
                [row for row in _jsonl(hook_log) if row.get("event") == "prompt"]
            )
            >= 2,
            timeout=60,
        )
        time.sleep(0.4)
        hooks = [
            row for row in _jsonl(hook_log) if row.get("event") == "prompt"
        ]
        assert len(hooks) == 2, hooks
        tui_parent = hooks[0]
        tui_child = hooks[1]
        assert tui_parent.get("origin") == "tui", tui_parent
        assert tui_parent.get("action") == "resolve-tier", tui_parent
        assert tui_parent.get("tier") == "lowCost", tui_parent
        assert (tui_parent.get("resolvedModel") or {}).get("id") == "model-b", tui_parent
        assert tui_child.get("origin") == "native", tui_child
        assert tui_child.get("action") == "resolve-tier", tui_child
        assert tui_child.get("tier") == "standard", tui_child
        assert (tui_child.get("resolvedModel") or {}).get("id") == "model-a", tui_child
        assert tui_child.get("parentID") == tui_parent.get("sessionID"), tui_child
        assert tui_child.get("parentMessageID") == tui_parent.get("messageID"), tui_child
        assert tui_child.get("parentOrigin") == "tui", tui_child
        assert _model_ids(fake.requests) == ["model-b", "model-a", "model-b"], fake.requests

        session_id = tui_parent.get("sessionID")
        assert isinstance(session_id, str) and session_id, tui_parent
        completed = workspace.run(
            [
                "run",
                "--server",
                workspace.url,
                "--session",
                session_id,
                "--agent",
                "gate1-parent",
                "GATE1 NATIVE SPAWN HEADLESS",
            ],
            timeout=60,
        )
        assert completed.returncode == 0, (
            f"headless sibling exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert "FAKE_OK" in completed.stdout, completed.stdout
        tui.wait_for(lambda: len(fake.requests) >= 6, timeout=60)
        tui.wait_for(
            lambda: len(
                [row for row in _jsonl(hook_log) if row.get("event") == "prompt"]
            )
            >= 4,
            timeout=60,
        )
        time.sleep(0.4)
        hooks = [
            row for row in _jsonl(hook_log) if row.get("event") == "prompt"
        ]
        assert len(hooks) == 4, hooks
        cli_parent = hooks[2]
        cli_child = hooks[3]
        assert cli_parent.get("origin") == "cli", cli_parent
        assert cli_parent.get("action") == "preserve-explicit", cli_parent
        assert (cli_parent.get("resolvedModel") or {}).get("id") == "model-b", cli_parent
        assert cli_child.get("origin") == "native", cli_child
        assert cli_child.get("parentID") == cli_parent.get("sessionID"), cli_child
        assert cli_child.get("parentMessageID") == cli_parent.get("messageID"), cli_child
        assert cli_child.get("parentOrigin") == "cli", cli_child
        assert (cli_child.get("resolvedModel") or {}).get("id") == "model-a", cli_child
        assert _model_ids(fake.requests) == [
            "model-b",
            "model-a",
            "model-b",
            "model-b",
            "model-a",
            "model-b",
        ], fake.requests
        assert all("tier-" not in model for model in _model_ids(fake.requests)), fake.requests
        return [tui.capture()], {
            "case": "child_origin_propagation",
            "native_subagent": True,
            "hooks": hooks,
            "requests": _model_ids(fake.requests),
        }

    return _execution_case(
        label="gate1-child",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("gate1-parent", fake),
        agents=[
            {
                "name": "gate1-parent",
                "model": "fake/tier-lowCost",
                "tier": "lowCost",
            },
            {
                "name": "child-worker",
                "mode": "subagent",
                "model": "fake/tier-standard",
                "tier": "standard",
            },
        ],
        work=work,
    )


def _case_missing_selection(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, tui, hook_log, tui_log):
        assert tui is not None
        text = "GATE1 MISSING SELECTION"
        tui.send(text)
        tui.key("enter")
        tui.wait_for(lambda: bool(_events(tui_log, "blocked")), timeout=20)
        time.sleep(0.4)
        blocked = _events(tui_log, "blocked")
        assert blocked, "missing selection was not blocked"
        message = str(blocked[-1].get("message") or "")
        assert "explicit model" in message and "tier" in message, message
        assert not _events(tui_log, "choice"), _events(tui_log, "choice")
        assert not _events(tui_log, "tagged"), _events(tui_log, "tagged")
        assert not _jsonl(hook_log), _jsonl(hook_log)
        assert not fake.requests, fake.requests
        tui.wait_for(
            lambda: "explicit model" in tui.capture()
            or "nonempty tier" in tui.capture(),
            timeout=10,
        )
        capture = tui.capture()
        assert "explicit model" in capture or "nonempty tier" in capture, capture[-2000:]
        # Close the blocking alert; no submission may follow.
        tui.key("enter")
        time.sleep(0.3)
        assert not _jsonl(hook_log), "blocked alert admitted a prompt"
        assert not fake.requests, "blocked alert dispatched a provider request"
        return [tui.capture()], {
            "case": "missing_selection_rejected",
            "blocked": blocked,
            "hooks": [],
            "requests": [],
        }

    return _execution_case(
        label="gate1-missing",
        run_name=run_name,
        out_path=out_path,
        config_factory=lambda fake: _base_config("gate1", fake),
        agents=[{"name": "gate1"}],
        work=work,
    )


CASES: tuple[tuple[str, Callable[[Path, str], str]], ...] = (
    ("new_session_real_model", _case_new_session_real_model),
    ("mixed_origin_same_session", _case_mixed_origin),
    ("noninteractive_invalid_tier_native", _case_noninteractive_native),
    ("picker_tier_vs_concrete", _case_picker),
    ("explicit_cli_model", _case_explicit_cli),
    ("preflight_cancel", _case_preflight_cancel),
    ("child_origin_propagation", _case_child_origin),
    ("missing_selection_rejected", _case_missing_selection),
)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default="validation/results/gate1.json",
        help="gate result JSON path (default: validation/results/gate1.json)",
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
        print(f"GATE 1 FAIL\n  environment_version: {exc}")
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
                    "evidence": f"gate 1 case {name} failed; see evidence directory",
                    "stop_reason": f"{type(exc).__name__}: {exc}",
                }
            )
            print(f"FAIL {name}: {type(exc).__name__}: {exc}")

    status = "pass" if all(case["status"] == "pass" for case in cases) else "fail"
    result = {"gate": GATE, "status": status, "cases": cases}
    out_path.write_text(json.dumps(result, indent=2) + "\n")
    if status == "pass":
        print(f"GATE 1 PASS (OpenCode {version}, source {SOURCE_TAG})")
        return 0
    print("GATE 1 FAIL — STOP, do not run later gates")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
