#!/usr/bin/env python3
"""Gate 4: exhaustive same-tier fallback and catalog loss.

The gate drives the native agent loop against a loopback fake provider. The
fixture plugin resolves a ``tier-standard`` marker into a concrete same-tier
member before dispatch, records a session-local pool snapshot, and uses only
the public ``session.hook("retry")`` + ``ctx.session.switchModel`` continuation
path to advance to an untried member. It never selects a model outside the
snapshot pool.

Catalog loss has two different boundaries. Mutating the fake provider's
``/v1/models`` response does not necessarily refresh OpenCode's statically
configured model registry; the gate records that distinction explicitly. The
catalog cases then remove a member from the active registry through the public
``ctx.model.transform``/``ctx.model.reload`` path, so the skipped-member
behaviour is exercised against an actual registry change, not merely a fake
catalog response. This is still a test-induced registry removal, not proof
that an external ``/v1/models`` change propagates at runtime.

Every case copies hook observations, exact provider requests, the saved config,
control files, and server logs into an evidence directory before teardown.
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
from validation.harness.workspace import Workspace

TARGET_VERSION = "2.1.4"
SOURCE_TAG = "v2.1.4"
SOURCE_COMMIT = "68bc26b7da1990ce10ffecfbc1e09eb13aa5d824"
GATE = 4
MARKER = "tier-standard"
CASE_NAMES = (
    "pool_twelve_first_eleven_fail",
    "no_repeat_duplicate_entries",
    "catalog_loss_before_context",
    "catalog_loss_between_tool_steps",
    "all_members_unavailable_is_exhaustion",
    "no_cross_tier",
)
FIXTURE_PLUGIN = Path(__file__).resolve().parents[1] / "fixtures" / "gate4" / "plugin"
FIXTURE_AGENTS = Path(__file__).resolve().parents[1] / "fixtures" / "gate4" / "agents"
TOOL_TOKEN = "TOOLSTEP"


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
    predicate: Callable[[], bool], *, timeout: float = 30, label: str = "condition"
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError(f"{label} not met within {timeout}s")


def _request_models(fake: FakeProvider) -> list[str]:
    return [str(request.get("model")) for request in fake.requests]


def _check_version() -> str:
    approved = APPROVED_TEMP_ROOT.resolve()
    approved.mkdir(parents=True, exist_ok=True)
    root = Path(
        tempfile.mkdtemp(prefix="modeltier-gate4-version-", dir=str(approved))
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


def _failure_snapshot(fake: FakeProvider, hook_log: Path) -> dict[str, Any]:
    rows = _jsonl(hook_log)
    return {
        "request_models": _request_models(fake),
        "request_sequences": [
            request.get("sequence") for request in fake.requests
        ],
        "pool_saved": [row for row in rows if row.get("event") == "pool_saved"],
        "selected": [row for row in rows if row.get("event") == "selected"],
        "retry_observed": [
            row for row in rows if row.get("event") == "retry_observed"
        ],
        "fallback_selected": [
            row for row in rows if row.get("event") == "fallback_selected"
        ],
        "exhausted": [row for row in rows if row.get("event") == "exhausted"],
        "catalog_reload": [
            row for row in rows if row.get("event") == "catalog_reload"
        ],
        "registry_removed": [
            row for row in rows if row.get("event") == "registry_removed"
        ],
        "tool_execute": [
            row for row in rows if row.get("event") == "tool_execute"
        ],
        "tool_released": [
            row for row in rows if row.get("event") == "tool_released"
        ],
        "control_error": [
            row for row in rows if row.get("event") == "control_error"
        ],
    }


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
    source = workspace.root / "evidence" / "hooks.jsonl"
    for candidate in sorted((workspace.root / "evidence").glob("*.jsonl")):
        shutil.copy2(candidate, destination / candidate.name)
    if not source.exists():
        evidence.summary["hook_log_missing"] = str(source)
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
        "default_agent": "gate4",
        "providers": {"fake": {"settings": {"baseURL": f"{fake.url}/v1"}}},
    }


def _create_session(workspace: Workspace, title: str) -> dict[str, Any]:
    response = workspace.api(
        "POST",
        "/api/session",
        {
            "title": title,
            "agent": "gate4",
            "model": {"providerID": "fake", "id": MARKER},
        },
    )
    data = response.get("data", response)
    assert isinstance(data, dict) and isinstance(data.get("id"), str), response
    return data


def _run_prompt(
    workspace: Workspace, text: str, *, timeout: int = 90
) -> subprocess.CompletedProcess[str]:
    return workspace.run(
        [
            "run",
            "--server",
            workspace.url,
            "--agent",
            "gate4",
            "--auto",
            text,
        ],
        timeout=timeout,
    )


def _start_prompt(
    workspace: Workspace, text: str
) -> tuple[threading.Thread, dict[str, Any]]:
    holder: dict[str, Any] = {}

    def target() -> None:
        try:
            holder["result"] = _run_prompt(workspace, text)
        except BaseException as exc:
            holder["error"] = exc

    thread = threading.Thread(target=target, name="gate4-prompt", daemon=True)
    thread.start()
    return thread, holder


def _execution_case(
    *,
    label: str,
    run_name: str,
    out_path: Path,
    models: list[str],
    published: list[str] | None = None,
    behaviors: dict[str, str],
    pool: list[str],
    order: list[str],
    extra_env: dict[str, str] | None = None,
    work: Callable[[Workspace, FakeProvider, Path, Path], dict[str, Any]],
) -> str:
    catalog = models if published is None else published
    fake = FakeProvider(models, catalog)
    fake.behaviors = dict(behaviors)
    fake.start()
    workspace: Workspace | None = None
    summary: dict[str, Any] = {}
    hook_log = Path("/nonexistent")
    error: BaseException | None = None
    evidence_path = ""
    try:
        workspace = Workspace.create(label, models, catalog, config=_base_config(fake))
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
        hook_log = evidence_root / "hooks.jsonl"
        workspace.env["MODELTIER_HOOK_LOG"] = str(hook_log)
        workspace.env["MODELTIER_GATE4_CONTROL"] = str(control)
        workspace.env["MODELTIER_GATE4_POOL"] = json.dumps(pool)
        workspace.env["MODELTIER_GATE4_ORDER"] = json.dumps(order)
        for key, value in (extra_env or {}).items():
            workspace.env[key] = value
        workspace.start_server()
        # Reading the agent list forces location/plugin activation before the
        # case creates a session or runs a prompt.
        workspace.api("GET", "/api/agent")
        _wait(
            lambda: any(row.get("event") == "ready" for row in _jsonl(hook_log)),
            timeout=20,
            label="gate 4 fixture readiness",
        )
        # Gate 2 showed that the post-configuration agent overlay is the
        # registration core actually consults. Wait for it before creating a
        # session or admitting a prompt, otherwise the marker can escape.
        _wait(
            lambda: any(
                row.get("event") == "agent_overlay_registered"
                and row.get("phase") == "post-config"
                for row in _jsonl(hook_log)
            ),
            timeout=20,
            label="gate 4 post-config agent overlay",
        )
        summary = work(workspace, fake, hook_log, control)
    except BaseException as exc:
        error = exc
        summary = {"error": f"{type(exc).__name__}: {exc}"}
        summary.update(_failure_snapshot(fake, hook_log))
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


def _case_pool_twelve(out_path: Path, run_name: str) -> str:
    models = [f"model-{index:02d}" for index in range(1, 13)]
    pool = [f"model-{index:02d}" for index in range(1, 13)]
    behaviors = {model: "rate_limit" for model in pool[:-1]}
    behaviors[pool[-1]] = "ok"

    def work(workspace, fake, hook_log, control):
        completed = _run_prompt(workspace, "GATE4 TWELVE")
        requested = _request_models(fake)
        saved = _events(hook_log, "pool_saved")
        assert saved, "fixture did not save the tier pool"
        assert saved[0].get("pool") == pool, saved[0]
        missing = [model for model in pool if model not in requested]
        assert requested == pool, (
            "same-tier pool was not exhausted exhaustively: "
            f"attempted {len(requested)}/{len(pool)} distinct candidates; "
            f"missing={missing}; exit={completed.returncode}; "
            f"stderr={completed.stderr[-500:]}"
        )
        return {
            "case": "pool_twelve_first_eleven_fail",
            "exit": completed.returncode,
            "request_models": requested,
            "missing_models": missing,
            "pool_saved": saved[0],
        }

    return _execution_case(
        label="gate4-pool-twelve",
        run_name=run_name,
        out_path=out_path,
        models=models,
        behaviors=behaviors,
        pool=pool,
        order=pool,
        work=work,
    )


def _case_duplicates(out_path: Path, run_name: str) -> str:
    models = ["model-a", "model-b"]
    pool = ["model-a", "model-b", "model-a", "model-b"]
    behaviors = {"model-a": "rate_limit", "model-b": "ok"}

    def work(workspace, fake, hook_log, control):
        completed = _run_prompt(workspace, "GATE4 DUPLICATES")
        requested = _request_models(fake)
        assert completed.returncode == 0, (
            f"exit {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert requested == ["model-a", "model-b"], requested
        assert len(requested) == len(set(requested)) == 2, requested
        saved = _events(hook_log, "pool_saved")
        assert saved and saved[0].get("pool") == pool, saved
        fallback = _events(hook_log, "fallback_selected")
        assert len(fallback) == 1, fallback
        assert fallback[0].get("attempted") == ["model-a", "model-b"], fallback
        return {
            "case": "no_repeat_duplicate_entries",
            "exit": completed.returncode,
            "request_models": requested,
            "pool_saved": saved[0],
            "fallback": fallback[0],
        }

    return _execution_case(
        label="gate4-duplicates",
        run_name=run_name,
        out_path=out_path,
        models=models,
        behaviors=behaviors,
        pool=pool,
        order=pool,
        work=work,
    )


def _case_catalog_before(out_path: Path, run_name: str) -> str:
    models = ["model-a", "model-b", "model-c"]
    pool = ["model-a", "model-b", "model-c"]
    behaviors = {"model-a": "rate_limit", "model-b": "ok", "model-c": "ok"}

    def work(workspace, fake, hook_log, control):
        # Stage 1: mutate only the fake provider's published /v1/models and ask
        # for every supported reload. This distinguishes the fixture catalog
        # from the active OpenCode registry.
        fake.published.discard("model-b")
        (control / "reload").write_text("reload\n")
        _wait(
            lambda: bool(_events(hook_log, "catalog_reload")),
            timeout=10,
            label="supported catalog reload",
        )
        reload_row = _events(hook_log, "catalog_reload")[-1]
        registry_after_fake_removal = list(reload_row.get("registry") or [])
        fake_catalog_reflected = "model-b" not in registry_after_fake_removal

        # Stage 2: remove the candidate from the active model registry through
        # the public transform/reload path. This is a test-induced registry
        # disappearance, not proof that /v1/models propagation works.
        (control / "remove-models").write_text(json.dumps(["model-b"]) + "\n")
        _wait(
            lambda: bool(_events(hook_log, "registry_removed")),
            timeout=10,
            label="registry removal",
        )
        removed_row = _events(hook_log, "registry_removed")[-1]
        registry = list(removed_row.get("registry") or [])
        assert "model-b" not in registry, removed_row

        completed = _run_prompt(workspace, "GATE4 CATALOG BEFORE")
        requested = _request_models(fake)
        saved = _events(hook_log, "pool_saved")
        assert completed.returncode == 0, (
            f"exit {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert saved and saved[0].get("pool") == pool, saved
        assert requested == ["model-a", "model-c"], requested
        assert "model-b" not in requested, requested
        assert not _events(hook_log, "exhausted_before_dispatch"), _events(
            hook_log, "exhausted_before_dispatch"
        )
        return {
            "case": "catalog_loss_before_context",
            "exit": completed.returncode,
            "request_models": requested,
            "pool_saved": saved[0],
            "catalog_mechanism": {
                "fake_v1_models_removed": ["model-b"],
                "supported_reload": "ctx.model.reload+ctx.provider.reload",
                "registry_after_fake_v1_models_removal": registry_after_fake_removal,
                "fake_provider_catalog_reflected_in_registry": fake_catalog_reflected,
                "registry_removal": "ctx.model.transform(editor.remove)+ctx.model.reload",
                "registry_after_removal": registry,
                "mechanism_status": "simulated",
                "runtime_disappearance_proof": False,
                "label": "simulated test-induced registry removal; fake /v1/models mutation was not reflected",
            },
        }

    return _execution_case(
        label="gate4-catalog-before",
        run_name=run_name,
        out_path=out_path,
        models=models,
        behaviors=behaviors,
        pool=pool,
        order=pool,
        work=work,
    )


def _case_catalog_between(out_path: Path, run_name: str) -> str:
    models = ["model-a", "model-b", "model-c"]
    pool = ["model-a", "model-b", "model-c"]
    behaviors = {"model-a": "ok", "model-b": "ok", "model-c": "ok"}

    def work(workspace, fake, hook_log, control):
        fake.tool_calls = {
            "GATE4 TOOL STEP": {
                "id": "call_gate4_step",
                "name": "gate4_step",
                "arguments": json.dumps({"pause": TOOL_TOKEN}),
            }
        }
        thread, holder = _start_prompt(workspace, "GATE4 TOOL STEP")
        waiting = control / f"tool-waiting-{TOOL_TOKEN}"
        _wait(
            lambda: waiting.exists(),
            timeout=30,
            label="gate 4 tool step",
        )
        # The tool is paused after its completed side effect. Change only the
        # next provider attempt and remove the next fallback candidate before
        # releasing the completed tool result.
        fake.behaviors["model-a"] = "rate_limit"
        (control / "remove-models").write_text(json.dumps(["model-b"]) + "\n")
        _wait(
            lambda: bool(_events(hook_log, "registry_removed")),
            timeout=10,
            label="between-step registry removal",
        )
        removed_row = _events(hook_log, "registry_removed")[-1]
        registry = list(removed_row.get("registry") or [])
        assert "model-b" not in registry, removed_row
        (control / f"release-{TOOL_TOKEN}").write_text("release\n")
        thread.join(timeout=90)
        assert not thread.is_alive(), "between-step prompt did not exit"
        if "error" in holder:
            raise holder["error"]
        completed = holder.get("result")
        assert isinstance(completed, subprocess.CompletedProcess), holder
        requested = _request_models(fake)
        saved = _events(hook_log, "pool_saved")
        tool_rows = _events(hook_log, "tool_execute")
        released = _events(hook_log, "tool_released")
        assert completed.returncode == 0, (
            f"exit {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert saved and saved[0].get("pool") == pool, saved
        assert requested == ["model-a", "model-a", "model-c"], requested
        assert "model-b" not in requested, requested
        assert len(tool_rows) == 1, tool_rows
        assert len(released) == 1, released
        return {
            "case": "catalog_loss_between_tool_steps",
            "exit": completed.returncode,
            "request_models": requested,
            "pool_saved": saved[0],
            "tool_execute": tool_rows,
            "tool_released": released,
            "catalog_mechanism": {
                "registry_removal": "ctx.model.transform(editor.remove)+ctx.model.reload",
                "registry_after_removal": registry,
                "fake_v1_models_mutation": "not used",
                "mechanism_status": "simulated",
                "runtime_disappearance_proof": False,
                "label": "simulated test-induced registry removal between a completed tool call and the next model step; no tool replay",
            },
        }

    return _execution_case(
        label="gate4-catalog-between",
        run_name=run_name,
        out_path=out_path,
        models=models,
        behaviors=behaviors,
        pool=pool,
        order=pool,
        work=work,
    )


def _case_all_unavailable(out_path: Path, run_name: str) -> str:
    models = ["model-a", "model-b", "model-c"]
    pool = ["model-a", "model-b", "model-c"]
    behaviors = {model: "rate_limit" for model in pool}

    def work(workspace, fake, hook_log, control):
        completed = _run_prompt(workspace, "GATE4 EXHAUSTION")
        requested = _request_models(fake)
        exhausted = _events(hook_log, "exhausted")
        assert completed.returncode != 0, (
            "exhausted pool unexpectedly exited 0",
            completed.stdout,
            completed.stderr,
        )
        assert requested == pool, requested
        assert len(requested) == len(set(requested)) == 3, requested
        assert exhausted, "no exhaustion observation"
        assert exhausted[-1].get("attempted") == pool, exhausted[-1]
        assert all(not model.startswith("tier-") for model in requested), requested
        return {
            "case": "all_members_unavailable_is_exhaustion",
            "exit": completed.returncode,
            "request_models": requested,
            "exhaustion": exhausted[-1],
            "pool_saved": _events(hook_log, "pool_saved")[0],
        }

    return _execution_case(
        label="gate4-exhaustion",
        run_name=run_name,
        out_path=out_path,
        models=models,
        behaviors=behaviors,
        pool=pool,
        order=pool,
        work=work,
    )


def _case_no_cross_tier(out_path: Path, run_name: str) -> str:
    models = ["model-a", "model-z"]
    pool = ["model-a"]
    behaviors = {"model-a": "rate_limit", "model-z": "ok"}

    def work(workspace, fake, hook_log, control):
        completed = _run_prompt(workspace, "GATE4 NO CROSS TIER")
        requested = _request_models(fake)
        exhausted = _events(hook_log, "exhausted")
        assert completed.returncode != 0, (
            "single-member exhausted pool unexpectedly exited 0",
            completed.stdout,
            completed.stderr,
        )
        assert requested == ["model-a"], requested
        assert "model-z" not in requested, requested
        assert exhausted and exhausted[-1].get("attempted") == ["model-a"], exhausted
        assert all(not model.startswith("tier-") for model in requested), requested
        return {
            "case": "no_cross_tier",
            "exit": completed.returncode,
            "request_models": requested,
            "exhaustion": exhausted[-1],
            "decoy_model_requests": [
                model for model in requested if model == "model-z"
            ],
        }

    return _execution_case(
        label="gate4-no-cross-tier",
        run_name=run_name,
        out_path=out_path,
        models=models,
        behaviors=behaviors,
        pool=pool,
        order=pool,
        work=work,
    )


CASES: tuple[tuple[str, Callable[[Path, str], str]], ...] = (
    ("pool_twelve_first_eleven_fail", _case_pool_twelve),
    ("no_repeat_duplicate_entries", _case_duplicates),
    ("catalog_loss_before_context", _case_catalog_before),
    ("catalog_loss_between_tool_steps", _case_catalog_between),
    ("all_members_unavailable_is_exhaustion", _case_all_unavailable),
    ("no_cross_tier", _case_no_cross_tier),
)

PRACTICAL = {
    "pool_twelve_first_eleven_fail": {
        "impact": (
            "A same-tier pool larger than eleven candidates cannot be exhausted "
            "within one native model call. If the first eleven candidates are "
            "unavailable, member twelve is never attempted even though the "
            "session snapshot still contains it."
        ),
        "alternative": (
            "For typical small pools (<=11 candidates) the observed native "
            "retry budget is sufficient. Larger pools need a user-authorized "
            "continuation design, for example one bounded retry per native "
            "failure followed by fresh candidate attempts, or a documented "
            "pool-size limit. This gate does not approve, implement, or test a "
            "pool cap or an automatic cross-tier fallback."
        ),
    },
    "catalog_loss_before_context": {
        "impact": (
            "A missing registry member is skipped without rerolling the saved "
            "pool; no undefined/empty-tier chooser is entered. An external "
            "/v1/models change alone was not reflected in the statically "
            "configured registry by the supported reload calls, so this case "
            "does not prove provider-catalog propagation."
        ),
        "alternative": (
            "Use explicit registry/config removal plus ctx.model.reload, or a "
            "provider package with inventory discovery, and keep the saved "
            "session pool unchanged. Treat /v1/models-only mutation as a "
            "simulated or blocked mechanism unless registry refresh is observed."
        ),
    },
    "catalog_loss_between_tool_steps": {
        "impact": (
            "The completed tool call is not replayed when the next model step "
            "falls back. Registry removal is test-induced through the public "
            "model transform rather than an external provider catalog event."
        ),
        "alternative": (
            "Accept the public model-registry boundary for now; add a supported "
            "provider-catalog refresh path before claiming external catalog "
            "disappearance coverage."
        ),
    },
    "all_members_unavailable_is_exhaustion": {
        "impact": (
            "All same-tier candidates are attempted once and the run ends with "
            "a nonzero exhaustion error, not a chooser."
        ),
        "alternative": "No design change required for this case.",
    },
    "no_cross_tier": {
        "impact": (
            "A decoy model outside the saved pool is never requested when the "
            "pool is exhausted."
        ),
        "alternative": "No design change required for this case.",
    },
    "no_repeat_duplicate_entries": {
        "impact": (
            "Duplicate pool entries do not cause a failed model to be retried "
            "within the fallback sequence."
        ),
        "alternative": "No design change required for this case.",
    },
}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default="validation/results/gate4.json",
        help="gate result JSON path (default: validation/results/gate4.json)",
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
        print(f"GATE 4 FAIL\n  environment_version: {exc}")
        return 2

    for name, runner in CASES:
        run_name = f"{stamp}-{name}"
        evidence = out_path.parent / "evidence" / run_name
        try:
            evidence_path = runner(out_path, run_name)
            summary = json.loads((Path(evidence_path) / "summary.json").read_text())
            cases.append(
                {
                    "name": name,
                    "status": "pass",
                    "evidence": f"requests/logs: {evidence_path}",
                    "stop_reason": None,
                    "observations": summary,
                    "practical_impact": PRACTICAL[name]["impact"],
                    "alternative": PRACTICAL[name]["alternative"],
                }
            )
            print(f"PASS {name}: {evidence_path}")
        except BaseException as exc:
            summary: dict[str, Any] = {}
            summary_path = evidence / "summary.json"
            if summary_path.is_file():
                try:
                    summary = json.loads(summary_path.read_text())
                except (OSError, json.JSONDecodeError):
                    summary = {}
            cases.append(
                {
                    "name": name,
                    "status": "fail",
                    "evidence": f"requests/logs: {evidence}",
                    "stop_reason": f"{type(exc).__name__}: {exc}",
                    "observations": summary,
                    "practical_impact": PRACTICAL[name]["impact"],
                    "alternative": PRACTICAL[name]["alternative"],
                }
            )
            print(f"FAIL {name}: {type(exc).__name__}: {exc}")

    status = "pass" if all(case["status"] == "pass" for case in cases) else "fail"
    result = {
        "gate": GATE,
        "status": status,
        "version": version,
        "source_tag": SOURCE_TAG,
        "source_commit": SOURCE_COMMIT,
        "catalog_note": (
            "Fake /v1/models mutation is distinguished from active registry "
            "removal. Catalog cases are labelled simulated: they use public "
            "model.transform/reload and do not claim external provider-catalog "
            "disappearance proof."
        ),
        "cases": cases,
        "stop_reason": None
        if status == "pass"
        else (
            "Gate 4 is not exhaustive for a twelve-member pool: the native "
            "retry budget stops after eleven attempts. Other safe cases were "
            "executed and recorded; this is not an all-pass claim."
        ),
    }
    out_path.write_text(json.dumps(result, indent=2) + "\n")
    if status == "pass":
        print(f"GATE 4 PASS (OpenCode {version}, source {SOURCE_TAG})")
        return 0
    print("GATE 4 FAIL — record the failing case, impact, and alternative")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
