#!/usr/bin/env python3
"""Gate 5: actual recovery lifecycle for undefined/empty agent tiers.

The gate uses a stand-alone, public-API fixture: a server plugin registers the
versioned RPC broker (``prepare``/``pending``/``choose``/``cancel``), blocks an
ambiguous prompt admission in ``session.hook("prompt")``, and accepts a tier or
concrete-model choice. A real terminal UI polls ``pending`` and shows a select
dialog. The same broker also handles the pre-delegation child choice through
``ctx.tool.transform``.

Evidence boundaries are explicit:

* the originating/focused distinction is tested with two terminal processes on
  separate sessions; one submitting client per session is assumed;
* child correlation uses a unique fixture prompt token (Gate 3 established only
  the native wrapper primitives, not general invocation association);
* disconnect is detected through the originating client's RPC poll heartbeat;
  the bounded five-second window is evidence, not a shipping timeout policy;
* Gate 4's twelve-model FAIL is independent; this fixture publishes three
  concrete models and does not claim fallback/exhaustion behavior.

Only public plugin APIs are used. Every case copies its hook log, TUI logs,
provider requests, config snapshot, and server logs into the plan evidence
directory before teardown.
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
from validation.harness.tui import TuiSession
from validation.harness.workspace import Workspace

TARGET_VERSION = "2.1.4"
SOURCE_TAG = "v2.1.4"
SOURCE_COMMIT = "68bc26b7da1990ce10ffecfbc1e09eb13aa5d824"
GATE = 5
RPC_ID = "modeltier-gate5-recovery"
MODELS = ["model-a", "model-b", "model-c"]
TIERS: dict[str, list[str]] = {
    "standard": ["model-a", "model-b"],
    "lowCost": ["model-b"],
}
FIXTURE_PLUGIN = Path(__file__).resolve().parents[1] / "fixtures" / "gate5" / "plugin"
CASE_NAMES = (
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
)
DISCONNECT_WINDOW = 5.0
DISCONNECT_GRACE = 2.5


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
        time.sleep(0.1)
    raise AssertionError(f"{label} not met within {timeout}s")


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


def _request_has_text(request: dict[str, Any], text: str) -> bool:
    messages = request.get("messages", [])
    if not isinstance(messages, list):
        return False
    return any(
        isinstance(message, dict)
        and message.get("role") == "user"
        and _message_text(message).strip() == text.strip()
        for message in messages
    )


def _requests_for(fake: FakeProvider, text: str) -> list[dict[str, Any]]:
    return [request for request in fake.requests if _request_has_text(request, text)]


def _requests_containing(fake: FakeProvider, text: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for request in fake.requests:
        messages = request.get("messages", [])
        if not isinstance(messages, list):
            continue
        if any(
            isinstance(message, dict)
            and message.get("role") == "user"
            and text in _message_text(message)
            for message in messages
        ):
            rows.append(request)
    return rows


def _check_version() -> str:
    approved = APPROVED_TEMP_ROOT.resolve()
    approved.mkdir(parents=True, exist_ok=True)
    root = Path(
        tempfile.mkdtemp(prefix="modeltier-gate5-version-", dir=str(approved))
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
    if (workspace.root / "config" / "opencode.json").exists():
        shutil.copy2(
            workspace.root / "config" / "opencode.json",
            destination / "config-root-opencode.json",
        )
    if workspace.logs.exists():
        shutil.copytree(workspace.logs, destination / "logs", dirs_exist_ok=True)
    artifacts = workspace.root / "evidence"
    if artifacts.exists():
        shutil.copytree(artifacts, destination / "artifacts", dirs_exist_ok=True)
    (destination / "requests.json").write_text(
        json.dumps(fake.requests, indent=2) + "\n"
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
        "default_agent": "build",
        "providers": {"fake": {"settings": {"baseURL": f"{fake.url}/v1"}}},
    }


def _agent_markdown(
    name: str, *, mode: str = "primary", model: str | None = None, tier: str | None = None
) -> str:
    lines = ["---", f"description: Gate 5 {name}", f"mode: {mode}"]
    if model is not None:
        lines.append(f"model: {model}")
    if tier is not None:
        lines.append(f"modelTier: {tier}")
    lines.extend(["---", "", f"Gate 5 recovery fixture agent {name}.", ""])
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


def _create_session(
    workspace: Workspace,
    *,
    title: str,
    agent: str,
    model: str = "model-a",
) -> dict[str, Any]:
    response = workspace.api(
        "POST",
        "/api/session",
        {
            "title": title,
            "agent": agent,
            "model": {"providerID": "fake", "id": model},
        },
    )
    data = response.get("data", response)
    assert isinstance(data, dict) and isinstance(data.get("id"), str), response
    return data


def _session(workspace: Workspace, session_id: str) -> dict[str, Any]:
    response = workspace.api("GET", f"/api/session/{session_id}")
    data = response.get("data", response)
    assert isinstance(data, dict), response
    return data


def _inbox(workspace: Workspace, session_id: str) -> Any:
    response = workspace.api("GET", f"/api/session/{session_id}/inbox")
    return response.get("data", response)


def _context_user_texts(workspace: Workspace, session_id: str) -> list[str]:
    response = workspace.api("GET", f"/api/session/{session_id}/context")
    messages = response.get("data")
    assert isinstance(messages, list), response
    texts: list[str] = []
    for message in messages:
        if isinstance(message, dict) and message.get("type") == "user":
            text = message.get("text")
            if isinstance(text, str):
                texts.append(text)
    return texts


def _admitted_texts(workspace: Workspace, session_id: str, text: str) -> list[str]:
    texts = _context_user_texts(workspace, session_id)
    return [value for value in texts if value.strip() == text.strip()]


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


def _pending(
    workspace: Workspace, client_id: str, *, all_requests: bool = False, session_id: str | None = None
) -> list[dict[str, Any]]:
    payload: dict[str, Any] = {"clientID": client_id}
    if all_requests:
        payload["all"] = True
    if session_id is not None:
        payload["sessionID"] = session_id
    response = _rpc(workspace, "pending", payload)
    requests = response.get("requests", [])
    return [row for row in requests if isinstance(row, dict)]


def _wait_pending(
    workspace: Workspace,
    *,
    client_id: str = "controller",
    all_requests: bool = True,
    text: str | None = None,
    kind: str | None = None,
    timeout: float = 30,
) -> dict[str, Any]:
    found: dict[str, Any] = {}

    def ready() -> bool:
        for row in _pending(workspace, client_id, all_requests=all_requests):
            if text is not None and row.get("promptText") != text:
                continue
            if kind is not None and row.get("kind") != kind:
                continue
            found.update(row)
            return True
        return False

    _wait(ready, timeout=timeout, label=f"pending request {text or kind or ''}")
    return found


def _wait_dialog(tui_log: Path, *, timeout: float = 30) -> dict[str, Any]:
    _wait(
        lambda: bool(_events(tui_log, "dialog_open")),
        timeout=timeout,
        label="TUI recovery dialog",
    )
    # Let the modal paint before the caller captures or sends a key.
    time.sleep(0.5)
    return _events(tui_log, "dialog_open")[-1]


def _config_hashes(workspace: Workspace) -> dict[str, str]:
    import hashlib

    roots = [workspace.root / "config", workspace.project / ".opencode"]
    hashes: dict[str, str] = {}
    for root in roots:
        if not root.exists():
            continue
        for path in sorted(root.rglob("*")):
            if not path.is_file():
                continue
            relative = path.relative_to(workspace.root).as_posix()
            hashes[relative] = hashlib.sha256(path.read_bytes()).hexdigest()
    return hashes


class _DrainingTui(TuiSession):
    """TuiSession with a background pty drain.

    The terminal UI keeps rendering status animations even while a chooser is
    pending. Without a reader the pseudo-terminal buffer fills and the TUI's
    own event loop stalls. Draining is gate-local and does not change the
    harness contract.
    """

    def __init__(self, workspace: Workspace, args: Any) -> None:
        super().__init__(workspace, args)
        self._drain_stop = threading.Event()
        self._drain_lock = threading.Lock()
        self._drain_thread = threading.Thread(
            target=self._drain_loop, name="gate5-tui-drain", daemon=True
        )
        self._drain_thread.start()

    def _read(self, timeout: float = 0.0) -> None:
        with self._drain_lock:
            super()._read(timeout)

    def _drain_loop(self) -> None:
        while not self._drain_stop.is_set():
            try:
                self._read(0.05)
            except BaseException:
                return

    def close(self) -> None:
        self._drain_stop.set()
        self._drain_thread.join(timeout=2)
        super().close()


def _start_tui(
    workspace: Workspace,
    *,
    session_id: str,
    client_id: str,
    tui_log: Path,
    miss_first: bool = False,
) -> "_DrainingTui":
    workspace.env["MODELTIER_GATE5_CLIENT"] = client_id
    workspace.env["MODELTIER_GATE5_SESSION"] = session_id
    workspace.env["MODELTIER_GATE5_TUI_LOG"] = str(tui_log)
    workspace.env["MODELTIER_GATE5_MISS_FIRST"] = "1" if miss_first else "0"
    workspace.env["MODELTIER_GATE5_BASE_URL"] = workspace.url
    workspace.env["MODELTIER_GATE5_PASSWORD"] = workspace.env.get(
        "OPENCODE_SERVER_PASSWORD", ""
    )
    workspace.env["MODELTIER_GATE5_LOCATION"] = str(workspace.project)
    tui = _DrainingTui(
        workspace,
        ["--server", workspace.url, "--session", session_id],
    )
    tui.wait_for(
        lambda: bool(_events(tui_log, "client_ready")),
        timeout=40,
    )
    tui.wait_for(
        lambda: "Ask anything" in tui.capture() or "ctrl+p" in tui.capture(),
        timeout=30,
    )
    time.sleep(1.0)
    return tui


def _open_chooser(tui: TuiSession, tui_log: Path) -> None:
    _wait(
        lambda: bool(_events(tui_log, "chooser_available")),
        timeout=30,
        label="TUI chooser availability",
    )
    tui.send("\x07")  # ctrl+g


def _submit_tui(tui: TuiSession, text: str, hook_log: Path) -> None:
    # A fresh TUI can keep focus outside the composer for a frame. Escape is
    # harmless on an empty composer; the no-op edit then returns focus without
    # emitting text.
    tui.key("escape")
    time.sleep(0.5)
    tui.send("x")
    tui.key("backspace")
    time.sleep(0.4)
    tui.send(text)
    time.sleep(0.8)
    tui.key("enter")
    deadline = time.monotonic() + 20
    retried = False
    while time.monotonic() < deadline:
        if any(
            row.get("promptText") == text
            for row in _jsonl(hook_log)
            if row.get("event") in {"prompt_hook", "prompt_passthrough"}
        ):
            return
        if not retried and time.monotonic() > deadline - 13:
            tui.key("enter")
            retried = True
        time.sleep(0.1)
    raise AssertionError(
        f"TUI prompt {text!r} did not reach the server; capture tail:\n"
        + tui.capture()[-2500:]
    )


def _choose_option(tui: TuiSession, index: int) -> None:
    time.sleep(0.3)
    for _ in range(index):
        tui.key("down")
        time.sleep(0.15)
    tui.key("enter")


def _tui_rows(tui_log: Path, event: str) -> list[dict[str, Any]]:
    return _events(tui_log, event)


def _execution_case(
    *,
    label: str,
    run_name: str,
    out_path: Path,
    work: Callable[
        [Workspace, FakeProvider, Path, Path], dict[str, Any]
    ],
    agents: list[dict[str, Any]] | None = None,
    tool_triggers: dict[str, Any] | None = None,
) -> str:
    fake = FakeProvider(MODELS, MODELS)
    fake.behaviors = {model: "ok" for model in MODELS}
    if tool_triggers:
        fake.tool_calls = tool_triggers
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
        shutil.copytree(FIXTURE_PLUGIN, workspace.plugin_dir, dirs_exist_ok=True)
        for agent in agents or []:
            _write_agent(workspace, **agent)
        evidence_root = workspace.root / "evidence"
        evidence_root.mkdir(parents=True, exist_ok=True)
        workspace.env["MODELTIER_HOOK_LOG"] = str(evidence_root / "hooks.jsonl")
        workspace.start_server()
        # /openapi.json is too early for location/plugin activation in 2.1.4.
        workspace.api("GET", "/api/agent")
        _wait(
            lambda: bool(_events(evidence_root / "hooks.jsonl", "ready")),
            timeout=25,
            label="gate 5 fixture readiness",
        )
        summary = work(workspace, fake, evidence_root / "hooks.jsonl", evidence_root)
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


def _case_main_choose_tier(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 main tier", agent="invalid"
        )
        tui_log = evidence_root / "tui-main-tier.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-main-tier",
            tui_log=tui_log,
        )
        try:
            text = "MT5-TIER original prompt"
            before = len(fake.requests)
            started = time.monotonic()
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _open_chooser(tui, tui_log)
            dialog = _wait_dialog(tui_log)
            assert dialog.get("requestID") == pending.get("requestID"), (
                dialog,
                pending,
            )
            assert len(fake.requests) == before, fake.requests
            assert _inbox(workspace, session["id"]) == [], "prompt admitted while pending"
            notice = pending.get("notice") or {}
            assert notice.get("agent") == "invalid", pending
            assert notice.get("tier") == "missingTier", pending
            message = str(notice.get("message") or "")
            assert "invalid" in message and "missingTier" in message, notice
            notice_rows = _tui_rows(tui_log, "notice")
            assert notice_rows, "TUI did not record the agent/tier notice"
            assert "missingTier" in str(notice_rows[-1].get("message")), notice_rows
            capture = tui.capture()
            _choose_option(tui, 0)
            _wait(
                lambda: bool(_requests_for(fake, text)),
                timeout=30,
                label="main tier provider request",
            )
            requests = _requests_for(fake, text)
            assert len(requests) == 1, requests
            assert requests[0].get("model") == "model-a", requests
            admitted = _admitted_texts(workspace, session["id"], text)
            assert len(admitted) == 1, admitted
            inbox = _inbox(workspace, session["id"])
            selected = _session(workspace, session["id"])
            assert (selected.get("model") or {}).get("id") == "model-a", selected
            assert _pending(workspace, "controller", all_requests=True) == []
            applied = _tui_rows(tui_log, "choose_applied")
            assert applied and applied[-1].get("choice", {}).get("kind") == "tier", applied
            elapsed = time.monotonic() - started
            return {
                "case": "main_choose_tier",
                "session": session["id"],
                "notice": notice,
                "notice_rows": notice_rows,
                "dialog": dialog,
                "dialog_capture_tail": capture[-2500:],
                "pending": pending,
                "choice": applied[-1].get("choice"),
                "provider_models": [request.get("model") for request in requests],
                "inbox": inbox,
                "elapsed_seconds": elapsed,
                "pending_after": [],
                "source_vs_observed": {
                    "source": "undefined/empty tier must keep admission pending and show agent+tier",
                    "observed": "real TUI select dialog, unchanged prompt admitted once after tier choice",
                },
            }
        finally:
            tui.close()

    return _execution_case(
        label="gate5-main-tier",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "invalid", "tier": "missingTier"}],
        work=work,
    )


def _case_main_choose_model(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 main model", agent="empty"
        )
        tui_log = evidence_root / "tui-main-model.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-main-model",
            tui_log=tui_log,
        )
        try:
            text = "MT5-MODEL original prompt"
            before = len(fake.requests)
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _open_chooser(tui, tui_log)
            _wait_dialog(tui_log)
            assert len(fake.requests) == before, fake.requests
            notice = pending.get("notice") or {}
            assert notice.get("agent") == "empty", pending
            assert notice.get("tier") == "", pending
            assert "empty" in str(notice.get("message")), notice
            # Options: tier standard, tier lowCost, model-a, model-b, model-c.
            _choose_option(tui, 3)
            _wait(
                lambda: bool(_requests_for(fake, text)),
                timeout=30,
                label="main model provider request",
            )
            requests = _requests_for(fake, text)
            assert len(requests) == 1, requests
            assert requests[0].get("model") == "model-b", requests
            admitted = _admitted_texts(workspace, session["id"], text)
            assert len(admitted) == 1, admitted
            inbox = _inbox(workspace, session["id"])
            selected = _session(workspace, session["id"])
            assert (selected.get("model") or {}).get("id") == "model-b", selected
            applied = _tui_rows(tui_log, "choose_applied")
            assert applied, applied
            choice = applied[-1].get("choice") or {}
            assert choice.get("kind") == "model" and choice.get("model") == "model-b", choice
            return {
                "case": "main_choose_model",
                "session": session["id"],
                "notice": notice,
                "dialog": _tui_rows(tui_log, "dialog_open")[-1],
                "choice": choice,
                "provider_models": [request.get("model") for request in requests],
                "inbox": inbox,
                "pending_after": _pending(workspace, "controller", all_requests=True),
                "source_vs_observed": {
                    "source": "empty tier must show the notice and remain pending",
                    "observed": "concrete model choice applied; unchanged prompt admitted once",
                },
            }
        finally:
            tui.close()

    return _execution_case(
        label="gate5-main-model",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "empty", "tier": ""}],
        work=work,
    )


def _case_child_choose_model(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        parent = _create_session(
            workspace, title="Gate 5 child parent", agent="build", model="model-a"
        )
        other = _create_session(
            workspace, title="Gate 5 other focused", agent="empty", model="model-a"
        )
        tui_a_log = evidence_root / "tui-child-origin.jsonl"
        tui_b_log = evidence_root / "tui-child-focused.jsonl"
        tui_a = _start_tui(
            workspace,
            session_id=parent["id"],
            client_id="tui-child-origin",
            tui_log=tui_a_log,
        )
        tui_b = _start_tui(
            workspace,
            session_id=other["id"],
            client_id="tui-child-focused",
            tui_log=tui_b_log,
        )
        try:
            text = "MT5-CHILD PARENT"
            child_text = "MT5-CHILD TOKEN"
            before = len(fake.requests)
            _submit_tui(tui_a, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=child_text, kind="child"
            )
            _open_chooser(tui_a, tui_a_log)
            dialog = _wait_dialog(tui_a_log)
            assert dialog.get("requestID") == pending.get("requestID"), (dialog, pending)
            assert pending.get("originSessionID") == parent["id"], pending
            assert pending.get("agent") == "child", pending
            assert pending.get("tier") == "childMissing", pending
            assert _tui_rows(tui_b_log, "dialog_open") == [], "focused TUI consumed origin request"
            assert not _requests_for(fake, child_text), "child dispatched before choice"
            assert _pending(
                workspace, "tui-child-focused", session_id=other["id"]
            ) == [], "other client saw the child pending request"
            _choose_option(tui_a, 4)
            _wait(
                lambda: bool(_requests_containing(fake, child_text)),
                timeout=60,
                label="child provider request after choice",
            )
            child_requests = _requests_containing(fake, child_text)
            assert len(child_requests) == 1, child_requests
            assert child_requests[0].get("model") == "model-c", child_requests
            parent_requests = _requests_for(fake, text)
            assert parent_requests, "parent admission did not reach the provider"
            assert all(request.get("model") == "model-a" for request in parent_requests), parent_requests
            admitted = _admitted_texts(workspace, parent["id"], text)
            assert len(admitted) == 1, admitted
            inbox = _inbox(workspace, parent["id"])
            child_rows = [
                row
                for row in _events(hook_log, "child_prompt")
                if child_text in str(row.get("promptText") or "")
            ]
            assert len(child_rows) == 1, child_rows
            child_session = str(child_rows[0].get("sessionID"))
            child_texts = _context_user_texts(workspace, child_session)
            assert sum(child_text in value for value in child_texts) == 1, child_texts
            delegate = _events(hook_log, "child_delegate")
            assert delegate and delegate[-1].get("model") == "model-c", delegate
            return {
                "case": "child_choose_model",
                "parent_session": parent["id"],
                "other_session": other["id"],
                "pending": pending,
                "origin_dialog": dialog,
                "focused_dialogs": _tui_rows(tui_b_log, "dialog_open"),
                "child_provider_models": [
                    request.get("model") for request in child_requests
                ],
                "child_session": child_session,
                "child_context_texts": child_texts,
                "child_delegate": delegate,
                "parent_inbox": inbox,
                "pending_after": _pending(workspace, "controller", all_requests=True),
                "source_vs_observed": {
                    "source": "child invalid tier must route to originating terminal, not focused client",
                    "observed": "origin TUI chose model-c; focused TUI saw no dialog; child dispatched once",
                    "gate3_boundary": "unique fixture token correlation; general invocation association unverified",
                },
            }
        finally:
            tui_b.close()
            tui_a.close()

    prompt = "MT5-CHILD PARENT"
    child = "MT5-CHILD TOKEN"
    triggers = {
        prompt: [
            {
                "id": "call_mt5_child",
                "name": "subagent",
                "arguments": json.dumps(
                    {
                        "agent": "child",
                        "description": "Gate 5 child recovery",
                        "prompt": child,
                        "background": False,
                    }
                ),
            }
        ]
    }
    return _execution_case(
        label="gate5-child",
        run_name=run_name,
        out_path=out_path,
        agents=[
            {"name": "child", "mode": "subagent", "tier": "childMissing"},
            {"name": "empty", "tier": ""},
        ],
        tool_triggers=triggers,
        work=work,
    )


def _case_replacement_session_local(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        first = _create_session(
            workspace, title="Gate 5 local first", agent="invalid", model="model-a"
        )
        second = _create_session(
            workspace, title="Gate 5 local second", agent="empty", model="model-b"
        )
        _rpc(
            workspace,
            "prepare",
            {
                "clientID": "controller-local",
                "sessionID": first["id"],
                "headless": True,
            },
        )
        _rpc(
            workspace,
            "prepare",
            {
                "clientID": "controller-other",
                "sessionID": second["id"],
                "headless": True,
            },
        )
        before = _config_hashes(workspace)
        text = "MT5-LOCAL original prompt"
        holder: dict[str, Any] = {}

        def submit() -> None:
            try:
                holder["response"] = workspace.api(
                    "POST",
                    f"/api/session/{first['id']}/prompt",
                    {"text": text},
                )
            except BaseException as exc:
                holder["error"] = exc

        thread = threading.Thread(target=submit, name="gate5-local-prompt")
        thread.start()
        pending = _wait_pending(
            workspace, all_requests=True, text=text, kind="prompt"
        )
        assert pending.get("originSessionID") == first["id"], pending
        response = _rpc(
            workspace,
            "choose",
            {
                "clientID": "controller-local",
                "requestID": pending["requestID"],
                "choice": {"kind": "model", "model": "model-c"},
            },
        )
        assert response.get("ok") is True, response
        thread.join(timeout=30)
        assert not thread.is_alive(), "local replacement admission did not settle"
        if "error" in holder:
            raise holder["error"]
        admitted = holder.get("response")
        assert isinstance(admitted, dict), holder
        after = _config_hashes(workspace)
        assert after == before, {
            "changed": sorted(
                key for key in set(before) | set(after) if before.get(key) != after.get(key)
            )
        }
        assert _session(workspace, second["id"]).get("model", {}).get("id") == "model-b"
        assert _session(workspace, first["id"]).get("model", {}).get("id") == "model-c"
        requests = _requests_for(fake, text)
        assert len(requests) == 1 and requests[0].get("model") == "model-c", requests
        admitted = _admitted_texts(workspace, first["id"], text)
        assert len(admitted) == 1, admitted
        inbox = _inbox(workspace, first["id"])
        return {
            "case": "replacement_is_session_local",
            "first_session": first["id"],
            "second_session": second["id"],
            "config_hashes_equal": True,
            "config_file_count": len(before),
            "second_model_after": _session(workspace, second["id"]).get("model"),
            "first_model_after": _session(workspace, first["id"]).get("model"),
            "provider_models": [request.get("model") for request in requests],
            "inbox": inbox,
            "pending_after": _pending(workspace, "controller", all_requests=True),
            "config_hashes": after,
            "source_vs_observed": {
                "source": "replacement is session-local and does not rewrite config",
                "observed": "config bytes identical; second session kept model-b",
            },
        }

    return _execution_case(
        label="gate5-local",
        run_name=run_name,
        out_path=out_path,
        agents=[
            {"name": "invalid", "tier": "missingTier"},
            {"name": "empty", "tier": ""},
        ],
        work=work,
    )


def _case_cancel_no_dispatch(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 cancel", agent="invalid"
        )
        tui_log = evidence_root / "tui-cancel.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-cancel",
            tui_log=tui_log,
        )
        try:
            text = "MT5-CANCEL original prompt"
            before = len(fake.requests)
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _open_chooser(tui, tui_log)
            _wait_dialog(tui_log)
            tui.key("escape")
            _wait(
                lambda: bool(_events(hook_log, "admission_cancelled")),
                timeout=15,
                label="admission cancellation",
            )
            _wait(
                lambda: _pending(workspace, "controller", all_requests=True) == [],
                timeout=10,
                label="pending removal after cancel",
            )
            time.sleep(3.0)
            assert len(fake.requests) == before, fake.requests
            assert _inbox(workspace, session["id"]) == [], "cancelled prompt was admitted"
            assert not _events(hook_log, "child_pending_created"), "cancel spawned a child"
            cancel_rows = _tui_rows(tui_log, "cancel_applied")
            assert cancel_rows, "TUI did not record the cancel"
            assert pending.get("requestID"), pending
            return {
                "case": "cancel_no_dispatch",
                "session": session["id"],
                "pending": pending,
                "cancel": cancel_rows[-1],
                "provider_requests_after_wait": fake.requests[before:],
                "inbox_after": _inbox(workspace, session["id"]),
                "pending_after": _pending(workspace, "controller", all_requests=True),
                "source_vs_observed": {
                    "source": "Escape cancels; no provider/child request and no pending intent",
                    "observed": "cancel RPC settled admission; three-second quiet window held",
                },
            }
        finally:
            tui.close()

    return _execution_case(
        label="gate5-cancel",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "invalid", "tier": "missingTier"}],
        work=work,
    )


def _case_long_wait(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 long wait", agent="invalid"
        )
        tui_log = evidence_root / "tui-long-wait.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-long-wait",
            tui_log=tui_log,
        )
        try:
            text = "MT5-LONG original prompt"
            before = len(fake.requests)
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _open_chooser(tui, tui_log)
            _wait_dialog(tui_log)
            opened = time.monotonic()
            time.sleep(90.0)
            still = _pending(workspace, "controller", all_requests=True)
            assert any(row.get("requestID") == pending["requestID"] for row in still), still
            assert len(fake.requests) == before, "long wait dispatched before choice"
            assert _inbox(workspace, session["id"]) == [], "long wait admitted before choice"
            _choose_option(tui, 0)
            _wait(
                lambda: bool(_requests_for(fake, text)),
                timeout=30,
                label="long-wait provider request",
            )
            requests = _requests_for(fake, text)
            assert len(requests) == 1, requests
            admitted = _admitted_texts(workspace, session["id"], text)
            assert len(admitted) == 1, admitted
            inbox = _inbox(workspace, session["id"])
            elapsed = time.monotonic() - opened
            assert elapsed >= 90.0, elapsed
            return {
                "case": "long_wait_then_choose",
                "session": session["id"],
                "pending": pending,
                "wait_seconds": elapsed,
                "provider_models": [request.get("model") for request in requests],
                "inbox": inbox,
                "pending_after": _pending(workspace, "controller", all_requests=True),
                "source_vs_observed": {
                    "source": "a 90-second pending admission still resolves once",
                    "observed": f"dialog held {elapsed:.1f}s; one unchanged admission and one provider request",
                },
            }
        finally:
            tui.close()

    return _execution_case(
        label="gate5-long-wait",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "invalid", "tier": "missingTier"}],
        work=work,
    )


def _case_missed_event(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 missed event", agent="invalid"
        )
        tui_log = evidence_root / "tui-missed-event.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-missed-event",
            tui_log=tui_log,
            miss_first=True,
        )
        try:
            text = "MT5-MISS original prompt"
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _wait(
                lambda: bool(_events(tui_log, "pending_poll_ignored")),
                timeout=15,
                label="first pending poll ignored",
            )
            assert _tui_rows(tui_log, "dialog_open") == [], "dialog opened before ignored poll"
            # No RPC events are registered in 2.1.4 (`events: {}`). The
            # authoritative pending read is the fallback; the next poll recovers.
            _open_chooser(tui, tui_log)
            dialog = _wait_dialog(tui_log, timeout=15)
            assert dialog.get("requestID") == pending.get("requestID"), (dialog, pending)
            assert _pending(workspace, "controller", all_requests=True), "pending lost"
            _choose_option(tui, 0)
            _wait(
                lambda: bool(_requests_for(fake, text)),
                timeout=30,
                label="missed-event provider request",
            )
            requests = _requests_for(fake, text)
            assert len(requests) == 1, requests
            return {
                "case": "missed_event_still_pending",
                "session": session["id"],
                "ignored_poll": _tui_rows(tui_log, "pending_poll_ignored")[-1],
                "dialog": dialog,
                "provider_models": [request.get("model") for request in requests],
                "inbox": _inbox(workspace, session["id"]),
                "pending_after": _pending(workspace, "controller", all_requests=True),
                "source_vs_observed": {
                    "source": "ignoring an ephemeral event must not lose the pending request",
                    "observed": "dialog recovered on the next pending poll; one admission",
                    "api_boundary": "RPC declares events: {} on 2.1.4; retrieval is poll-based",
                },
            }
        finally:
            tui.close()

    return _execution_case(
        label="gate5-missed",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "invalid", "tier": "missingTier"}],
        work=work,
    )


def _case_disconnect(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 disconnect", agent="invalid"
        )
        tui_log = evidence_root / "tui-disconnect.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-disconnect",
            tui_log=tui_log,
        )
        try:
            text = "MT5-DISCONNECT original prompt"
            before = len(fake.requests)
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _open_chooser(tui, tui_log)
            _wait_dialog(tui_log)
            started = time.monotonic()
            tui.close()
            closed = time.monotonic()
            _wait(
                lambda: bool(_events(hook_log, "admission_cancelled")),
                timeout=DISCONNECT_WINDOW + DISCONNECT_GRACE,
                label="disconnect cancellation",
            )
            cancelled = time.monotonic()
            _wait(
                lambda: _pending(workspace, "controller", all_requests=True) == [],
                timeout=5,
                label="pending removal after disconnect",
            )
            elapsed = cancelled - started
            time.sleep(3.0)
            assert len(fake.requests) == before, "disconnect dispatched late"
            assert _inbox(workspace, session["id"]) == [], "disconnect admitted prompt"
            rows = _events(hook_log, "admission_cancelled")
            assert rows, rows
            assert rows[-1].get("reason") == "client-disconnect", rows
            assert elapsed <= DISCONNECT_WINDOW + DISCONNECT_GRACE, elapsed
            return {
                "case": "disconnect_cancels",
                "session": session["id"],
                "pending": pending,
                "close_seconds": closed - started,
                "cancellation_seconds": elapsed,
                "bounded_window_seconds": DISCONNECT_WINDOW + DISCONNECT_GRACE,
                "provider_requests_after_wait": fake.requests[before:],
                "inbox_after": _inbox(workspace, session["id"]),
                "pending_after": _pending(workspace, "controller", all_requests=True),
                "source_vs_observed": {
                    "source": "TUI disconnect cancels the affected execution",
                    "observed": f"heartbeat detected disconnect in {elapsed:.2f}s; no late dispatch",
                    "policy_boundary": "evidence-only bounded window, not a shipping timeout",
                },
            }
        finally:
            if tui.process.poll() is None:
                tui.close()

    return _execution_case(
        label="gate5-disconnect",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "invalid", "tier": "missingTier"}],
        work=work,
    )


def _case_reload(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 reload", agent="invalid"
        )
        tui_log = evidence_root / "tui-reload.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-reload",
            tui_log=tui_log,
        )
        try:
            text = "MT5-RELOAD original prompt"
            before = len(fake.requests)
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _open_chooser(tui, tui_log)
            _wait_dialog(tui_log)
            reload_started = time.monotonic()
            completed = workspace.run(
                ["reload", "--server", workspace.url], timeout=45
            )
            assert completed.returncode == 0, (
                f"reload exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
            )
            request_id = pending["requestID"]

            def cancelled_for_request() -> bool:
                return any(
                    row.get("requestID") == request_id
                    for row in _events(hook_log, "admission_cancelled")
                )

            # A new plugin generation may expose an empty pending list while
            # the old generation still owns the waiting admission. Wait for the
            # old request itself to be cancelled, not merely for the new broker
            # to look empty. The watchdog window is the same bounded window used
            # for disconnect evidence.
            _wait(
                cancelled_for_request,
                timeout=DISCONNECT_WINDOW + DISCONNECT_GRACE,
                label="reload cancellation of the original admission",
            )
            settled = time.monotonic() - reload_started
            _wait(
                lambda: _pending(workspace, "controller", all_requests=True) == [],
                timeout=5,
                label="pending removal after reload",
            )
            time.sleep(5.0)
            assert len(fake.requests) == before, "reload dispatched late"
            assert _inbox(workspace, session["id"]) == [], "reload admitted prompt"
            dispose = _events(hook_log, "plugin_dispose")
            cancelled = [
                row
                for row in _events(hook_log, "admission_cancelled")
                if row.get("requestID") == request_id
            ]
            reason = str(cancelled[-1].get("reason")) if cancelled else "none"
            cancellation_mode = (
                "plugin-dispose"
                if reason == "plugin-reload"
                else "heartbeat-after-reload"
                if reason == "client-disconnect"
                else reason
            )
            assert settled <= DISCONNECT_WINDOW + DISCONNECT_GRACE, settled
            return {
                "case": "reload_cancels",
                "session": session["id"],
                "pending": pending,
                "reload_exit": completed.returncode,
                "reload_stdout": completed.stdout,
                "reload_stderr": completed.stderr,
                "settled_seconds": settled,
                "cancellation_mode": cancellation_mode,
                "cancellation_reason": reason,
                "bounded_window_seconds": DISCONNECT_WINDOW + DISCONNECT_GRACE,
                "plugin_dispose": dispose,
                "admission_cancelled": cancelled,
                "provider_requests_after_wait": fake.requests[before:],
                "inbox_after": _inbox(workspace, session["id"]),
                "pending_after": _pending(workspace, "controller", all_requests=True),
                "source_vs_observed": {
                    "source": "server reload cancels a pending chooser and never dispatches later",
                    "observed": f"original request cancelled via {cancellation_mode} in {settled:.2f}s; no late dispatch",
                    "boundary": "the old generation may outlive the new plugin instance until its client watchdog or disposer settles it",
                },
            }
        finally:
            tui.close()

    return _execution_case(
        label="gate5-reload",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "invalid", "tier": "missingTier"}],
        work=work,
    )


def _case_server_restart(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 restart", agent="invalid"
        )
        tui_log = evidence_root / "tui-restart.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-restart",
            tui_log=tui_log,
        )
        try:
            text = "MT5-RESTART original prompt"
            before = len(fake.requests)
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _open_chooser(tui, tui_log)
            _wait_dialog(tui_log)
            preserve = evidence_root / "server-before-restart"
            preserve.mkdir(parents=True, exist_ok=True)
            for path in sorted(workspace.logs.glob("*")):
                if path.is_file():
                    shutil.copy2(path, preserve / path.name)
            started = time.monotonic()
            request_id = pending["requestID"]
            workspace.stop_server()
            stopped = time.monotonic() - started
            _wait(
                lambda: any(
                    row.get("requestID") == request_id
                    for row in _events(hook_log, "admission_cancelled")
                ),
                timeout=DISCONNECT_WINDOW + DISCONNECT_GRACE,
                label="server-stop cancellation of the original admission",
            )
            cancelled_seconds = time.monotonic() - started
            try:
                tui.close()
            except BaseException:
                pass
            workspace.start_server()
            workspace.api("GET", "/api/agent")
            restarted = time.monotonic() - started
            _rpc(
                workspace,
                "prepare",
                {"clientID": "controller-restart", "headless": True},
            )
            _wait(
                lambda: _pending(workspace, "controller-restart", all_requests=True)
                == [],
                timeout=10,
                label="pending cleared after server restart",
            )
            time.sleep(5.0)
            assert len(fake.requests) == before, "restart dispatched late"
            inbox = _inbox(workspace, session["id"])
            assert inbox == [], inbox
            cancelled = [
                row
                for row in _events(hook_log, "admission_cancelled")
                if row.get("requestID") == request_id
            ]
            reason = str(cancelled[-1].get("reason")) if cancelled else "none"
            post = evidence_root / "server-after-restart"
            post.mkdir(parents=True, exist_ok=True)
            for path in sorted(workspace.logs.glob("*")):
                if path.is_file():
                    shutil.copy2(path, post / path.name)
            return {
                "case": "server_restart_cancels",
                "session": session["id"],
                "pending": pending,
                "stop_seconds": stopped,
                "cancellation_seconds": cancelled_seconds,
                "cancellation_reason": reason,
                "restart_seconds": restarted,
                "provider_requests_after_wait": fake.requests[before:],
                "inbox_after": inbox,
                "pending_after": _pending(
                    workspace, "controller-restart", all_requests=True
                ),
                "source_vs_observed": {
                    "source": "private-server restart cancels the affected execution",
                    "observed": f"server stop settled the original admission via {reason} in {cancelled_seconds:.2f}s; no late provider dispatch after restart",
                },
            }
        finally:
            if tui.process.poll() is None:
                tui.close()

    return _execution_case(
        label="gate5-restart",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "invalid", "tier": "missingTier"}],
        work=work,
    )


def _case_no_late_dispatch(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, evidence_root):
        session = _create_session(
            workspace, title="Gate 5 no late dispatch", agent="invalid"
        )
        tui_log = evidence_root / "tui-no-late.jsonl"
        tui = _start_tui(
            workspace,
            session_id=session["id"],
            client_id="tui-no-late",
            tui_log=tui_log,
        )
        try:
            text = "MT5-LATE original prompt"
            _submit_tui(tui, text, hook_log)
            pending = _wait_pending(
                workspace, all_requests=True, text=text, kind="prompt"
            )
            _open_chooser(tui, tui_log)
            _wait_dialog(tui_log)
            _choose_option(tui, 0)
            _wait(
                lambda: bool(_requests_for(fake, text)),
                timeout=30,
                label="no-late provider request",
            )
            first = _requests_for(fake, text)
            assert len(first) == 1, first
            admitted_rows = _events(hook_log, "admission_resumed")
            first_admissions = [
                row for row in admitted_rows if row.get("promptText") == text
            ]
            assert len(first_admissions) == 1, first_admissions
            time.sleep(6.0)
            after = _requests_for(fake, text)
            assert len(after) == 1, after
            later = [
                row for row in _events(hook_log, "admission_resumed")
                if row.get("promptText") == text
            ]
            assert len(later) == 1, later
            admitted = _admitted_texts(workspace, session["id"], text)
            assert len(admitted) == 1, admitted
            inbox = _inbox(workspace, session["id"])
            return {
                "case": "no_late_dispatch",
                "session": session["id"],
                "pending": pending,
                "provider_models": [request.get("model") for request in after],
                "admission_count": len(later),
                "quiet_window_seconds": 6.0,
                "inbox": inbox,
                "pending_after": _pending(workspace, "controller", all_requests=True),
                "source_vs_observed": {
                    "source": "a resolved recovery must not dispatch or resubmit later",
                    "observed": "exactly one unchanged admission and one provider request after six seconds",
                },
            }
        finally:
            tui.close()

    return _execution_case(
        label="gate5-no-late",
        run_name=run_name,
        out_path=out_path,
        agents=[{"name": "invalid", "tier": "missingTier"}],
        work=work,
    )


CASES: tuple[tuple[str, Callable[[Path, str], str]], ...] = (
    ("main_choose_tier", _case_main_choose_tier),
    ("main_choose_model", _case_main_choose_model),
    ("child_choose_model", _case_child_choose_model),
    ("replacement_is_session_local", _case_replacement_session_local),
    ("cancel_no_dispatch", _case_cancel_no_dispatch),
    ("long_wait_then_choose", _case_long_wait),
    ("missed_event_still_pending", _case_missed_event),
    ("disconnect_cancels", _case_disconnect),
    ("reload_cancels", _case_reload),
    ("server_restart_cancels", _case_server_restart),
    ("no_late_dispatch", _case_no_late_dispatch),
)


def _fixture_missing_reason() -> str | None:
    missing = [
        path
        for path in (FIXTURE_PLUGIN / "index.ts", FIXTURE_PLUGIN / "tui.ts")
        if not path.is_file()
    ]
    if missing:
        return "missing gate 5 chooser/lifecycle fixture: " + ", ".join(
            str(path) for path in missing
        )
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default="validation/results/gate5.json",
        help="gate result JSON path (default: validation/results/gate5.json)",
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
                    "evidence": f"gate 5 fixture absent; expected {FIXTURE_PLUGIN}",
                    "stop_reason": missing,
                }
            )
        result = {"gate": GATE, "status": "fail", "cases": cases}
        out_path.write_text(json.dumps(result, indent=2) + "\n")
        print(f"GATE 5 FAIL — {missing}")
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
        print(f"GATE 5 FAIL\n  environment_version: {exc}")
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
                    "evidence": f"gate 5 case {name} failed; see evidence directory",
                    "stop_reason": f"{type(exc).__name__}: {exc}",
                }
            )
            print(f"FAIL {name}: {type(exc).__name__}: {exc}")

    status = "pass" if all(case["status"] == "pass" for case in cases) else "fail"
    result = {"gate": GATE, "status": status, "cases": cases}
    out_path.write_text(json.dumps(result, indent=2) + "\n")
    if status == "pass":
        print(f"GATE 5 PASS (OpenCode {version}, source {SOURCE_TAG})")
        return 0
    print("GATE 5 FAIL — record the failing case and continue safely")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
