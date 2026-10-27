#!/usr/bin/env python3
"""Gate 3: first-child binding and concurrent subagent siblings.

The cases drive the native ``subagent`` tool through a real agent loop against
the loopback fake provider. The gate fixture wraps that executor with
``ctx.tool.transform``: it reserves a per-invocation concrete model before the
native executor creates a child, passes that model through ``input.model``,
settles pre-delegation cancellation as a tool error, and removes a pending
spawn when the wrapper's ``context.signal`` aborts. It does not replace native
child context, permissions, jobs, or foreground/background handling.

Only public plugin APIs are used. Every case copies its hook log, provider
requests, config, and server logs to an evidence directory before teardown.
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
from validation.harness.workspace import Workspace

TARGET_VERSION = "2.1.4"
SOURCE_TAG = "v2.1.4"
SOURCE_COMMIT = "68bc26b7da1990ce10ffecfbc1e09eb13aa5d824"
GATE = 3
MODELS = ["model-a", "model-b", "model-c"]
CONCRETE_MODELS = frozenset(MODELS)
FIXTURE_PLUGIN = Path(__file__).resolve().parents[1] / "fixtures" / "gate3" / "plugin"
FIXTURE_AGENTS = Path(__file__).resolve().parents[1] / "fixtures" / "gate3" / "agents"
CASE_NAMES = (
    "concurrent_siblings_first_retry",
    "foreground_and_background",
    "cancel_one_sibling",
    "interrupt_pending_spawn",
    "explicit_child_model",
    "existing_child_sticky",
)
TOKEN_A = "MT3-A"
TOKEN_B = "MT3-B"
TOKEN_CANCEL = "MT3-CANCEL"
TOKEN_INTERRUPT = "MT3-INTERRUPT"
TOKEN_EXPLICIT = "MT3-EXPLICIT"
TOKEN_STICKY = "MT3-STICKY"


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


def _model_id(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        identifier = value.get("id")
        return str(identifier) if isinstance(identifier, str) else None
    return None


def _no_marker(models: list[str | None], label: str) -> None:
    assert models, f"{label}: no models observed"
    assert all(model in CONCRETE_MODELS for model in models), (label, models)
    assert all(
        not str(model).startswith("tier-") for model in models
    ), (label, models)


def _check_version() -> str:
    approved = APPROVED_TEMP_ROOT.resolve()
    approved.mkdir(parents=True, exist_ok=True)
    root = Path(
        tempfile.mkdtemp(prefix="modeltier-gate3-version-", dir=str(approved))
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
    if workspace.logs.exists():
        shutil.copytree(workspace.logs, destination / "logs", dirs_exist_ok=True)
    for source in sorted((workspace.root / "evidence").glob("*.jsonl")):
        shutil.copy2(source, destination / source.name)
    control = workspace.root / "control"
    if control.exists():
        shutil.copytree(control, destination / "control", dirs_exist_ok=True)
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


def _execution_case(
    *,
    label: str,
    run_name: str,
    out_path: Path,
    first_429: set[str] | None,
    work: Callable[
        [Workspace, FakeProvider, Path, Path], dict[str, Any]
    ],
) -> str:
    fake = FakeProvider(MODELS, MODELS)
    fake.behaviors = {model: "ok" for model in MODELS}
    fake.first_request_rate_limit = set(first_429 or set())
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
        shutil.copytree(
            FIXTURE_AGENTS,
            workspace.project / ".opencode" / "agents",
            dirs_exist_ok=True,
        )
        evidence_root = workspace.root / "evidence"
        evidence_root.mkdir(parents=True, exist_ok=True)
        control = workspace.root / "control"
        control.mkdir(parents=True, exist_ok=True)
        workspace.env["MODELTIER_HOOK_LOG"] = str(evidence_root / "hooks.jsonl")
        workspace.env["MODELTIER_GATE3_CONTROL"] = str(control)
        workspace.env["MODELTIER_CHOICE"] = "model-b"
        workspace.start_server()
        # Reading the agent list forces location/plugin activation before a
        # case creates a session. Gate 2 showed that /openapi.json alone is too
        # early for this private server.
        workspace.api("GET", "/api/agent")
        hook_log = evidence_root / "hooks.jsonl"
        _wait(
            lambda: any(
                row.get("event") == "ready" for row in _jsonl(hook_log)
            ),
            timeout=20,
            label="gate 3 fixture readiness",
        )
        summary = work(workspace, fake, hook_log, control)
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


def _require_wrapper(hook_log: Path) -> list[dict[str, Any]]:
    rows = [
        row
        for row in _events(hook_log, "wrapper_transform")
        if row.get("found") is True
    ]
    if not rows:
        _wait(
            lambda: bool(
                [
                    row
                    for row in _events(hook_log, "wrapper_transform")
                    if row.get("found") is True
                ]
            ),
            timeout=10,
            label="gate 3 subagent wrapper registration",
        )
        rows = [
            row
            for row in _events(hook_log, "wrapper_transform")
            if row.get("found") is True
        ]
    return rows


def _create_session(
    workspace: Workspace,
    *,
    title: str,
    agent: str,
    model: str,
    parent_id: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "title": title,
        "agent": agent,
        "model": {"providerID": "fake", "id": model},
    }
    if parent_id is not None:
        payload["parentID"] = parent_id
    response = workspace.api("POST", "/api/session", payload)
    data = response.get("data", response)
    assert isinstance(data, dict) and isinstance(data.get("id"), str), response
    return data


def _list_children(workspace: Workspace, parent_id: str) -> list[dict[str, Any]]:
    response = workspace.api(
        "GET", f"/api/session?parentID={quote(parent_id, safe='')}"
    )
    data = response.get("data")
    assert isinstance(data, list), response
    return [item for item in data if isinstance(item, dict)]


def _context_user_texts(workspace: Workspace, session_id: str) -> list[str]:
    response = workspace.api("GET", f"/api/session/{session_id}/context")
    messages = response.get("data")
    assert isinstance(messages, list), response
    texts: list[str] = []
    for message in messages:
        if not isinstance(message, dict) or message.get("type") != "user":
            continue
        text = message.get("text")
        if isinstance(text, str):
            texts.append(text)
    return texts


def _run_prompt(
    workspace: Workspace, session_id: str, text: str, *, timeout: int = 75
) -> subprocess.CompletedProcess[str]:
    completed = workspace.run(
        [
            "run",
            "--server",
            workspace.url,
            "--session",
            session_id,
            "--agent",
            "build",
            "--auto",
            text,
        ],
        timeout=timeout,
    )
    return completed


def _start_prompt(
    workspace: Workspace, session_id: str, text: str, *, timeout: int = 75
) -> tuple[threading.Thread, dict[str, Any]]:
    holder: dict[str, Any] = {}

    def target() -> None:
        try:
            holder["result"] = _run_prompt(
                workspace, session_id, text, timeout=timeout
            )
        except BaseException as exc:  # surfaced by the case
            holder["error"] = exc

    thread = threading.Thread(target=target, name="gate3-prompt", daemon=True)
    thread.start()
    return thread, holder


def _child_requests(fake: FakeProvider, token: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for request in fake.requests:
        messages = request.get("messages", [])
        if not isinstance(messages, list) or not messages:
            continue
        last = messages[-1]
        if not isinstance(last, dict) or last.get("role") != "user":
            continue
        if token in _message_text(last):
            rows.append(request)
    return rows


def _reservation_rows(hook_log: Path, token: str, event: str) -> list[dict[str, Any]]:
    return [
        row
        for row in _events(hook_log, event)
        if row.get("token") == token
    ]


def _single_reservation(hook_log: Path, token: str) -> dict[str, Any]:
    rows = _reservation_rows(hook_log, token, "reservation_created")
    assert len(rows) == 1, (token, rows)
    return rows[0]


def _attach_rows(hook_log: Path, token: str) -> list[dict[str, Any]]:
    return _reservation_rows(hook_log, token, "reservation_attached")


def _after_rows(
    hook_log: Path, *, token: str | None = None, status: str | None = None
) -> list[dict[str, Any]]:
    rows = _events(hook_log, "execute_after")
    if token is not None:
        rows = [row for row in rows if row.get("token") == token]
    if status is not None:
        rows = [row for row in rows if row.get("status") == status]
    return rows


def _verify_binding(
    *,
    workspace: Workspace,
    fake: FakeProvider,
    hook_log: Path,
    parent_id: str,
    token: str,
    attempts: int,
) -> dict[str, Any]:
    reservation = _single_reservation(hook_log, token)
    attaches = _attach_rows(hook_log, token)
    assert attaches, f"{token}: no reservation attach observed"
    session_ids = {row.get("sessionID") for row in attaches}
    assert len(session_ids) == 1, (token, attaches)
    session_id = next(iter(session_ids))
    assert isinstance(session_id, str), attaches
    assert all(
        row.get("requestID") == reservation.get("requestID")
        and row.get("reservationModel") == reservation.get("model")
        and row.get("parentSessionID") == parent_id
        for row in attaches
    ), (token, attaches, reservation)
    message_ids = {row.get("messageID") for row in attaches}
    assert len(message_ids) == 1, (token, attaches)

    rows = _jsonl(hook_log)
    attach_indexes = [
        index
        for index, row in enumerate(rows)
        if row.get("event") == "reservation_attached"
        and row.get("token") == token
    ]
    request_indexes = [
        index
        for index, row in enumerate(rows)
        if row.get("event") == "model_request"
        and row.get("sessionID") == session_id
    ]
    assert attach_indexes, f"{token}: reservation attach index missing"
    assert request_indexes, f"{token}: model request hook missing"
    assert attach_indexes[0] < request_indexes[0], (
        token,
        "reservation attached after first model request",
        attach_indexes[0],
        request_indexes[0],
    )
    model_requests = [
        row for row in rows
        if row.get("event") == "model_request"
        and row.get("sessionID") == session_id
    ]
    request_models = [_model_id(row.get("model")) for row in model_requests]
    _no_marker(request_models, f"{token} model.request")
    assert all(model == reservation.get("model") for model in request_models), (
        token,
        request_models,
        reservation,
    )

    retry_rows = [
        row for row in rows
        if row.get("event") == "retry"
        and row.get("sessionID") == session_id
    ]
    if attempts > 1:
        assert len(retry_rows) == attempts - 1, (token, retry_rows)
        retry_models = [_model_id(row.get("model")) for row in retry_rows]
        _no_marker(retry_models, f"{token} retry")
        assert all(model == reservation.get("model") for model in retry_models), (
            token,
            retry_models,
            reservation,
        )
        assert all(
            isinstance(row.get("decision"), dict)
            and row["decision"].get("retry") is True
            for row in retry_rows
        ), retry_rows
    else:
        assert retry_rows == [], (token, retry_rows)

    requests = _child_requests(fake, token)
    assert len(requests) == attempts, (token, len(requests), requests)
    provider_models = [str(request.get("model")) for request in requests]
    _no_marker(provider_models, f"{token} provider")
    assert all(model == reservation.get("model") for model in provider_models), (
        token,
        provider_models,
        reservation,
    )

    texts = _context_user_texts(workspace, session_id)
    assert sum(token in text for text in texts) == 1, (token, texts)
    return {
        "token": token,
        "reservation": reservation,
        "attach": attaches[-1],
        "sessionID": session_id,
        "request_sequences": [request.get("sequence") for request in requests],
        "provider_models": provider_models,
        "request_models": request_models,
        "retry_models": [
            _model_id(row.get("model")) for row in retry_rows
        ],
        "retry_attempts": [row.get("attempt") for row in retry_rows],
        "messageID": next(iter(message_ids)),
        "context_user_texts": texts,
    }


def _assert_one_child_per_token(
    *,
    workspace: Workspace,
    parent_id: str,
    bindings: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    children = _list_children(workspace, parent_id)
    child_ids = {str(child.get("id")) for child in children}
    expected = {binding["sessionID"] for binding in bindings}
    assert child_ids == expected, (child_ids, expected, children)
    return children


def _case_concurrent_siblings(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, control):
        _require_wrapper(hook_log)
        parent = _create_session(
            workspace,
            title="Gate 3 concurrent siblings",
            agent="build",
            model="model-a",
        )
        fake.tool_calls = {
            "GATE3 CONCURRENT SIBLINGS": [
                {
                    "id": "call_gate3_a",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 sibling A",
                            "prompt": TOKEN_A,
                            "background": False,
                        }
                    ),
                },
                {
                    "id": "call_gate3_b",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 sibling B",
                            "prompt": TOKEN_B,
                            "background": False,
                        }
                    ),
                },
            ]
        }
        completed = _run_prompt(
            workspace, parent["id"], "GATE3 CONCURRENT SIBLINGS"
        )
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: "
            f"{completed.stdout}\n{completed.stderr}"
        )
        _wait(
            lambda: len(_child_requests(fake, TOKEN_A)) >= 2
            and len(_child_requests(fake, TOKEN_B)) >= 2,
            timeout=60,
            label="both siblings completed first retry",
        )
        time.sleep(1.0)
        bindings = [
            _verify_binding(
                workspace=workspace,
                fake=fake,
                hook_log=hook_log,
                parent_id=parent["id"],
                token=token,
                attempts=2,
            )
            for token in (TOKEN_A, TOKEN_B)
        ]
        children = _assert_one_child_per_token(
            workspace=workspace,
            parent_id=parent["id"],
            bindings=bindings,
        )
        after = _after_rows(hook_log)
        assert len(after) == 2, after
        assert all(row.get("status") == "completed" for row in after), after
        assert all(
            (row.get("outputStatus") or "completed") == "completed"
            for row in after
        ), after
        first_attempts = [binding["request_sequences"][0] for binding in bindings]
        second_attempts = [binding["request_sequences"][1] for binding in bindings]
        assert max(first_attempts) < min(second_attempts), (
            "sibling first attempts did not overlap before either retry",
            first_attempts,
            second_attempts,
        )
        return {
            "case": "concurrent_siblings_first_retry",
            "parent_session": parent["id"],
            "exit": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "bindings": bindings,
            "children": children,
            "retry_overlap": {
                "first_attempt_sequences": first_attempts,
                "second_attempt_sequences": second_attempts,
            },
            "execute_after": after,
            "requests": [request.get("model") for request in fake.requests],
        }

    return _execution_case(
        label="gate3-concurrent",
        run_name=run_name,
        out_path=out_path,
        first_429={TOKEN_A, TOKEN_B},
        work=work,
    )


def _case_foreground_background(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, control):
        _require_wrapper(hook_log)
        parent = _create_session(
            workspace,
            title="Gate 3 foreground background",
            agent="build",
            model="model-a",
        )
        fake.tool_calls = {
            "GATE3 FOREGROUND BACKGROUND": [
                {
                    "id": "call_gate3_fg",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 foreground sibling",
                            "prompt": TOKEN_A,
                            "background": False,
                        }
                    ),
                },
                {
                    "id": "call_gate3_bg",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 background sibling",
                            "prompt": TOKEN_B,
                            "background": True,
                        }
                    ),
                },
            ]
        }
        completed = _run_prompt(
            workspace, parent["id"], "GATE3 FOREGROUND BACKGROUND"
        )
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: "
            f"{completed.stdout}\n{completed.stderr}"
        )
        _wait(
            lambda: len(_child_requests(fake, TOKEN_A)) >= 2
            and len(_child_requests(fake, TOKEN_B)) >= 2,
            timeout=60,
            label="foreground/background siblings completed first retry",
        )
        time.sleep(1.0)
        bindings = [
            _verify_binding(
                workspace=workspace,
                fake=fake,
                hook_log=hook_log,
                parent_id=parent["id"],
                token=token,
                attempts=2,
            )
            for token in (TOKEN_A, TOKEN_B)
        ]
        children = _assert_one_child_per_token(
            workspace=workspace,
            parent_id=parent["id"],
            bindings=bindings,
        )
        after = _after_rows(hook_log)
        assert len(after) == 2, after
        foreground = [row for row in after if row.get("token") == TOKEN_A]
        background = [row for row in after if row.get("token") == TOKEN_B]
        assert len(foreground) == 1 and foreground[0].get("status") == "completed", after
        assert len(background) == 1 and background[0].get("status") == "completed", after
        assert foreground[0].get("outputStatus") == "completed", foreground
        assert background[0].get("outputStatus") == "running", background
        first_attempts = [binding["request_sequences"][0] for binding in bindings]
        second_attempts = [binding["request_sequences"][1] for binding in bindings]
        assert max(first_attempts) < min(second_attempts), (
            "foreground/background first attempts did not overlap before retry",
            first_attempts,
            second_attempts,
        )
        return {
            "case": "foreground_and_background",
            "parent_session": parent["id"],
            "exit": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "bindings": bindings,
            "children": children,
            "retry_overlap": {
                "first_attempt_sequences": first_attempts,
                "second_attempt_sequences": second_attempts,
            },
            "execute_after": after,
            "requests": [request.get("model") for request in fake.requests],
        }

    return _execution_case(
        label="gate3-foreground-background",
        run_name=run_name,
        out_path=out_path,
        first_429={TOKEN_A, TOKEN_B},
        work=work,
    )


def _case_cancel_one_sibling(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, control):
        _require_wrapper(hook_log)
        parent = _create_session(
            workspace,
            title="Gate 3 cancel sibling",
            agent="build",
            model="model-a",
        )
        fake.tool_calls = {
            "GATE3 CANCEL SIBLING": [
                {
                    "id": "call_gate3_keep",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 unaffected sibling",
                            "prompt": TOKEN_A,
                            "background": False,
                        }
                    ),
                },
                {
                    "id": "call_gate3_cancel",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 cancelled sibling",
                            "prompt": TOKEN_CANCEL,
                            "background": False,
                        }
                    ),
                },
            ]
        }
        thread, holder = _start_prompt(
            workspace, parent["id"], "GATE3 CANCEL SIBLING"
        )
        pending = control / f"pending-{TOKEN_CANCEL}"
        _wait(
            lambda: pending.exists(),
            timeout=30,
            label="cancelled sibling pending file",
        )
        (control / f"cancel-{TOKEN_CANCEL}").write_text("cancel\n")
        thread.join(timeout=75)
        assert not thread.is_alive(), "cancelled sibling run did not exit"
        if "error" in holder:
            raise holder["error"]
        completed = holder.get("result")
        assert isinstance(completed, subprocess.CompletedProcess), holder
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: "
            f"{completed.stdout}\n{completed.stderr}"
        )
        _wait(
            lambda: bool(_after_rows(hook_log, token=TOKEN_CANCEL, status="error"))
            and bool(_after_rows(hook_log, token=TOKEN_A, status="completed")),
            timeout=30,
            label="tool results for cancelled and unaffected siblings",
        )
        time.sleep(0.5)
        all_after = _after_rows(hook_log)
        error_rows = [row for row in all_after if row.get("status") == "error"]
        assert len(error_rows) == 1, all_after
        assert error_rows[0].get("token") == TOKEN_CANCEL, all_after
        assert "cancel" in str(error_rows[0].get("error") or "").lower(), error_rows
        kept_after = _after_rows(hook_log, token=TOKEN_A)
        assert len(kept_after) == 1 and kept_after[0].get("status") == "completed", kept_after
        assert kept_after[0].get("outputStatus") == "completed", kept_after

        assert not _reservation_rows(hook_log, TOKEN_CANCEL, "reservation_created")
        assert not _reservation_rows(hook_log, TOKEN_CANCEL, "delegate")
        assert not _attach_rows(hook_log, TOKEN_CANCEL)
        assert not _child_requests(fake, TOKEN_CANCEL)
        assert len(_events(hook_log, "pending_removed")) == 1, _events(
            hook_log, "pending_removed"
        )
        assert len(_events(hook_log, "execute_before")) == 2, _events(
            hook_log, "execute_before"
        )
        assert len(_events(hook_log, "execute_before")) - len(
            _events(hook_log, "execute_after")
        ) == 0, _jsonl(hook_log)

        binding = _verify_binding(
            workspace=workspace,
            fake=fake,
            hook_log=hook_log,
            parent_id=parent["id"],
            token=TOKEN_A,
            attempts=1,
        )
        children = _assert_one_child_per_token(
            workspace=workspace,
            parent_id=parent["id"],
            bindings=[binding],
        )
        assert all(
            not str(child.get("model") or "").startswith("tier-")
            for child in children
        ), children
        return {
            "case": "cancel_one_sibling",
            "parent_session": parent["id"],
            "exit": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "binding": binding,
            "tool_errors": error_rows,
            "unaffected_after": kept_after,
            "children": children,
            "requests": [request.get("model") for request in fake.requests],
        }

    return _execution_case(
        label="gate3-cancel",
        run_name=run_name,
        out_path=out_path,
        first_429=None,
        work=work,
    )


def _case_interrupt_pending(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, control):
        _require_wrapper(hook_log)
        parent = _create_session(
            workspace,
            title="Gate 3 interrupt pending",
            agent="build",
            model="model-a",
        )
        fake.tool_calls = {
            "GATE3 INTERRUPT PENDING": [
                {
                    "id": "call_gate3_interrupt",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 interrupted spawn",
                            "prompt": TOKEN_INTERRUPT,
                            "background": False,
                        }
                    ),
                }
            ]
        }
        thread, holder = _start_prompt(
            workspace, parent["id"], "GATE3 INTERRUPT PENDING"
        )
        pending = control / f"pending-{TOKEN_INTERRUPT}"
        _wait(
            lambda: pending.exists(),
            timeout=30,
            label="interrupted sibling pending file",
        )
        response = workspace.api(
            "POST", f"/api/session/{parent['id']}/interrupt"
        )
        interrupted = response.get("interrupted")
        if interrupted is None and isinstance(response.get("data"), dict):
            interrupted = response["data"].get("interrupted")
        assert interrupted is True, response
        _wait(
            lambda: bool(_events(hook_log, "signal_abort"))
            and not pending.exists(),
            timeout=30,
            label="pending spawn removed on context.signal abort",
        )
        thread.join(timeout=45)
        assert not thread.is_alive(), "interrupted parent run did not exit"
        time.sleep(0.5)
        abort_rows = _events(hook_log, "signal_abort")
        assert len(abort_rows) == 1, abort_rows
        assert abort_rows[0].get("token") == TOKEN_INTERRUPT, abort_rows
        removed = _events(hook_log, "pending_removed")
        assert len(removed) == 1 and removed[0].get("reason") == "signal", removed
        assert not _reservation_rows(hook_log, TOKEN_INTERRUPT, "reservation_created")
        assert not _reservation_rows(hook_log, TOKEN_INTERRUPT, "delegate")
        assert not _attach_rows(hook_log, TOKEN_INTERRUPT)
        assert not _child_requests(fake, TOKEN_INTERRUPT)
        before = _events(hook_log, "execute_before")
        assert len(before) == 1 and before[0].get("token") == TOKEN_INTERRUPT, before
        assert len(_events(hook_log, "execute_after")) <= 1, _events(
            hook_log, "execute_after"
        )
        children = _list_children(workspace, parent["id"])
        assert children == [], children
        result = holder.get("result")
        error = holder.get("error")
        return {
            "case": "interrupt_pending_spawn",
            "parent_session": parent["id"],
            "interrupt_response": response,
            "signal_abort": abort_rows,
            "pending_removed": removed,
            "execute_before": before,
            "execute_after": _events(hook_log, "execute_after"),
            "children": children,
            "run_exit": getattr(result, "returncode", None),
            "run_error": f"{type(error).__name__}: {error}" if error else None,
            "requests": [request.get("model") for request in fake.requests],
        }

    return _execution_case(
        label="gate3-interrupt",
        run_name=run_name,
        out_path=out_path,
        first_429=None,
        work=work,
    )


def _case_explicit_model(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, control):
        _require_wrapper(hook_log)
        parent = _create_session(
            workspace,
            title="Gate 3 explicit child model",
            agent="build",
            model="model-a",
        )
        fake.tool_calls = {
            "GATE3 EXPLICIT CHILD": [
                {
                    "id": "call_gate3_explicit",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 explicit child",
                            "prompt": TOKEN_EXPLICIT,
                            "model": "fake/model-c",
                            "background": False,
                        }
                    ),
                }
            ]
        }
        completed = _run_prompt(
            workspace, parent["id"], "GATE3 EXPLICIT CHILD"
        )
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: "
            f"{completed.stdout}\n{completed.stderr}"
        )
        _wait(
            lambda: bool(_child_requests(fake, TOKEN_EXPLICIT)),
            timeout=45,
            label="explicit child provider request",
        )
        time.sleep(1.0)
        explicit = _reservation_rows(hook_log, TOKEN_EXPLICIT, "explicit_model_preserved")
        assert len(explicit) == 1, explicit
        assert explicit[0].get("model") == "fake/model-c", explicit
        assert not _reservation_rows(hook_log, TOKEN_EXPLICIT, "reservation_created")
        attaches = _attach_rows(hook_log, TOKEN_EXPLICIT)
        assert not attaches, attaches
        child_prompts = _reservation_rows(
            hook_log, TOKEN_EXPLICIT, "child_prompt_without_reservation"
        )
        assert len(child_prompts) == 1, child_prompts
        assert _model_id(child_prompts[0].get("model")) == "model-c", child_prompts
        requests = _child_requests(fake, TOKEN_EXPLICIT)
        assert len(requests) == 1, requests
        _no_marker([str(request.get("model")) for request in requests], TOKEN_EXPLICIT)
        assert requests[0].get("model") == "model-c", requests
        after = _after_rows(hook_log, token=TOKEN_EXPLICIT)
        assert len(after) == 1 and after[0].get("status") == "completed", after
        children = _list_children(workspace, parent["id"])
        assert len(children) == 1, children
        child = children[0]
        assert _model_id(child.get("model")) == "model-c", child
        texts = _context_user_texts(workspace, str(child.get("id")))
        assert sum(TOKEN_EXPLICIT in text for text in texts) == 1, texts
        return {
            "case": "explicit_child_model",
            "parent_session": parent["id"],
            "exit": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "explicit": explicit,
            "child_prompt": child_prompts,
            "children": children,
            "execute_after": after,
            "requests": [request.get("model") for request in fake.requests],
        }

    return _execution_case(
        label="gate3-explicit",
        run_name=run_name,
        out_path=out_path,
        first_429=None,
        work=work,
    )


def _case_existing_child(out_path: Path, run_name: str) -> str:
    def work(workspace, fake, hook_log, control):
        _require_wrapper(hook_log)
        parent = _create_session(
            workspace,
            title="Gate 3 existing child parent",
            agent="build",
            model="model-a",
        )
        child = _create_session(
            workspace,
            title="Gate 3 existing child",
            agent="worker",
            model="model-c",
            parent_id=parent["id"],
        )
        fake.tool_calls = {
            "GATE3 EXISTING CHILD": [
                {
                    "id": "call_gate3_existing",
                    "name": "subagent",
                    "arguments": json.dumps(
                        {
                            "agent": "worker",
                            "description": "Gate 3 existing child",
                            "prompt": TOKEN_STICKY,
                            "sessionID": child["id"],
                            "background": False,
                        }
                    ),
                }
            ]
        }
        completed = _run_prompt(
            workspace, parent["id"], "GATE3 EXISTING CHILD"
        )
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: "
            f"{completed.stdout}\n{completed.stderr}"
        )
        _wait(
            lambda: bool(_child_requests(fake, TOKEN_STICKY)),
            timeout=45,
            label="existing child provider request",
        )
        time.sleep(1.0)
        sticky = _reservation_rows(hook_log, TOKEN_STICKY, "existing_child_sticky")
        assert len(sticky) == 1, sticky
        assert sticky[0].get("sessionID") == child["id"], sticky
        assert _model_id(sticky[0].get("model")) == "model-c", sticky
        assert not _reservation_rows(hook_log, TOKEN_STICKY, "reservation_created")
        assert not _attach_rows(hook_log, TOKEN_STICKY)
        child_prompts = _reservation_rows(
            hook_log, TOKEN_STICKY, "child_prompt_without_reservation"
        )
        assert len(child_prompts) == 1, child_prompts
        assert _model_id(child_prompts[0].get("model")) == "model-c", child_prompts
        requests = _child_requests(fake, TOKEN_STICKY)
        assert len(requests) == 1, requests
        _no_marker([str(request.get("model")) for request in requests], TOKEN_STICKY)
        assert requests[0].get("model") == "model-c", requests
        after = _after_rows(hook_log, token=TOKEN_STICKY)
        assert len(after) == 1 and after[0].get("status") == "completed", after
        children = _list_children(workspace, parent["id"])
        assert len(children) == 1, children
        assert children[0].get("id") == child["id"], children
        assert _model_id(children[0].get("model")) == "model-c", children
        texts = _context_user_texts(workspace, str(child["id"]))
        assert sum(TOKEN_STICKY in text for text in texts) == 1, texts
        return {
            "case": "existing_child_sticky",
            "parent_session": parent["id"],
            "existing_child": child,
            "exit": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "sticky": sticky,
            "child_prompt": child_prompts,
            "children": children,
            "execute_after": after,
            "requests": [request.get("model") for request in fake.requests],
        }

    return _execution_case(
        label="gate3-existing",
        run_name=run_name,
        out_path=out_path,
        first_429=None,
        work=work,
    )


CASES: tuple[tuple[str, Callable[[Path, str], str]], ...] = (
    ("concurrent_siblings_first_retry", _case_concurrent_siblings),
    ("foreground_and_background", _case_foreground_background),
    ("cancel_one_sibling", _case_cancel_one_sibling),
    ("interrupt_pending_spawn", _case_interrupt_pending),
    ("explicit_child_model", _case_explicit_model),
    ("existing_child_sticky", _case_existing_child),
)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default="validation/results/gate3.json",
        help="gate result JSON path (default: validation/results/gate3.json)",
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
        print(f"GATE 3 FAIL\n  environment_version: {exc}")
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
                    "evidence": f"gate 3 case {name} failed; see evidence directory",
                    "stop_reason": f"{type(exc).__name__}: {exc}",
                }
            )
            print(f"FAIL {name}: {type(exc).__name__}: {exc}")

    status = "pass" if all(case["status"] == "pass" for case in cases) else "fail"
    result = {"gate": GATE, "status": status, "cases": cases}
    out_path.write_text(json.dumps(result, indent=2) + "\n")
    if status == "pass":
        print(f"GATE 3 PASS (OpenCode {version}, source {SOURCE_TAG})")
        return 0
    print("GATE 3 FAIL — record the failing case and continue safely")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
