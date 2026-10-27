#!/usr/bin/env python3
"""Gate 0 calibration: prove the isolated harness can observe the known mechanisms.

Case a: a prompt hook replaces the configured default before the first request.
Case b: a 429 on model-a switches to model-b and retries in the same turn.
Case c: the real TUI preflight dialog confirms once or cancels without a server
        prompt or provider request while the dialog is open.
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
MODELS = ["model-a", "model-b", "model-c"]
FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "gate0" / "plugin"
GATE = 0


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


def _observed_model(rows: list[dict[str, Any]]) -> str | None:
    for row in rows:
        if row.get("event") != "prompt":
            continue
        model = row.get("observedModel")
        if isinstance(model, dict):
            return model.get("id")
    return None


def _check_version() -> str:
    """Read the binary version without inheriting the active HOME/credentials."""
    approved = APPROVED_TEMP_ROOT.resolve()
    approved.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="modeltier-version-", dir=str(approved))).resolve()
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


def _execute_case(
    *,
    label: str,
    run_name: str,
    out_path: Path,
    behaviors: dict[str, str],
    work: Callable[[Workspace, FakeProvider, Path], tuple[list[str], dict[str, Any]]],
) -> str:
    fake = FakeProvider(MODELS, MODELS)
    fake.behaviors = dict(behaviors)
    fake.start()
    workspace: Workspace | None = None
    tui_outputs: list[str] = []
    summary: dict[str, Any] = {}
    error: BaseException | None = None
    evidence_path = ""
    try:
        workspace = Workspace.create(
            label,
            MODELS,
            MODELS,
            config={
                "model": "fake/model-c",
                "providers": {
                    "fake": {"settings": {"baseURL": f"{fake.url}/v1"}}
                },
            },
        )
        shutil.copytree(FIXTURE, workspace.plugin_dir, dirs_exist_ok=True)
        evidence_root = workspace.root / "evidence"
        evidence_root.mkdir(parents=True, exist_ok=True)
        workspace.env["MODELTIER_HOOK_LOG"] = str(evidence_root / "hooks.jsonl")
        workspace.env["MODELTIER_TUI_LOG"] = str(evidence_root / "tui.jsonl")
        tui_outputs, summary = work(workspace, fake, evidence_root)
    except BaseException as exc:  # save evidence for any failure, then re-raise
        error = exc
        summary = {"error": f"{type(exc).__name__}: {exc}"}
    finally:
        cleanup_error: BaseException | None = None
        evidence = None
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


def _case_implicit(out_path: Path, run_name: str) -> str:
    def work(workspace: Workspace, fake: FakeProvider, evidence_root: Path):
        workspace.start_server()
        completed = workspace.run(
            ["run", "--server", workspace.url, "GATE0 IMPLICIT"], timeout=45
        )
        hooks = _jsonl(evidence_root / "hooks.jsonl")
        tui_outputs = []
        summary = {
            "case": "implicit_default_before_first_request",
            "exit": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "requests": [row["model"] for row in fake.requests],
            "configured_model": workspace.config.get("model"),
            "observed_default": _observed_model(hooks),
        }
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert workspace.config.get("model") == "fake/model-c", workspace.config.get("model")
        assert any(row.get("event") == "prompt" for row in hooks), hooks
        assert [row["model"] for row in fake.requests] == ["model-b"], fake.requests
        assert "FAKE_OK" in completed.stdout, completed.stdout
        return tui_outputs, summary

    return _execute_case(
        label="gate0-implicit",
        run_name=run_name,
        out_path=out_path,
        behaviors={"model-a": "ok", "model-b": "ok", "model-c": "ok"},
        work=work,
    )


def _case_retry(out_path: Path, run_name: str) -> str:
    def work(workspace: Workspace, fake: FakeProvider, evidence_root: Path):
        workspace.start_server()
        completed = workspace.run(
            ["run", "--server", workspace.url, "GATE0 RETRY"], timeout=45
        )
        hooks = _jsonl(evidence_root / "hooks.jsonl")
        summary = {
            "case": "retry_switch_same_turn",
            "exit": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "requests": [row["model"] for row in fake.requests],
            "hooks": hooks,
        }
        assert completed.returncode == 0, (
            f"run exited {completed.returncode}: {completed.stdout}\n{completed.stderr}"
        )
        assert [row["model"] for row in fake.requests] == ["model-a", "model-b"], (
            fake.requests
        )
        assert any(
            row.get("event") == "retry" and row.get("status") == 429
            for row in hooks
        ), hooks
        assert "FAKE_OK" in completed.stdout, completed.stdout
        return [], summary

    return _execute_case(
        label="gate0-retry",
        run_name=run_name,
        out_path=out_path,
        behaviors={"model-a": "rate_limit", "model-b": "ok", "model-c": "ok"},
        work=work,
    )


def _wait_count(
    predicate: Callable[[], bool], tui: TuiSession, timeout: float = 30
) -> None:
    tui.wait_for(predicate, timeout=timeout)


def _case_tui(out_path: Path, run_name: str) -> str:
    def work(workspace: Workspace, fake: FakeProvider, evidence_root: Path):
        workspace.start_server()
        hook_log = evidence_root / "hooks.jsonl"
        tui_log = evidence_root / "tui.jsonl"
        outputs: list[str] = []
        observations: dict[str, Any] = {}

        def one_session(cancel: bool) -> None:
            kind = "cancel" if cancel else "confirm"
            tui_log = evidence_root / f"tui-{kind}.jsonl"
            workspace.env["MODELTIER_TUI_LOG"] = str(tui_log)
            tui = TuiSession(workspace, ["--server", workspace.url])
            try:
                tui.wait_for(
                    lambda: any(row.get("event") == "setup" for row in _jsonl(tui_log)),
                    timeout=30,
                )
                time.sleep(1.0)
                hooks_before = len(_jsonl(hook_log))
                before = len(fake.requests)
                text = "GATE0 TUI cancel" if cancel else "GATE0 TUI confirm"
                tui.send(text)
                tui.key("enter")
                tui.wait_for(
                    lambda: any(
                        row.get("event") == "intercept" for row in _jsonl(tui_log)
                    ),
                    timeout=20,
                )
                time.sleep(0.4)
                assert len(_jsonl(hook_log)) == hooks_before, "prompt escaped preflight"
                assert len(fake.requests) == before, "provider request escaped preflight"

                tui.key("escape" if cancel else "enter")
                tui.wait_for(
                    lambda: any(row.get("event") == "choice" for row in _jsonl(tui_log)),
                    timeout=20,
                )
                choices = [
                    row.get("choice")
                    for row in _jsonl(tui_log)
                    if row.get("event") == "choice"
                ]
                assert choices == [None if cancel else "continue"], choices

                if cancel:
                    time.sleep(0.6)
                    assert len(_jsonl(hook_log)) == hooks_before, "cancel admitted a prompt"
                    assert len(fake.requests) == before, "cancel dispatched a provider request"
                    observations["cancel"] = {
                        "hooks": [],
                        "requests": [],
                        "choices": choices,
                    }
                else:
                    _wait_count(
                        lambda: len(fake.requests) > before
                        and len(_jsonl(hook_log)) > hooks_before,
                        tui,
                        timeout=30,
                    )
                    time.sleep(0.5)
                    prompts = [
                        row for row in _jsonl(hook_log) if row.get("event") == "prompt"
                    ]
                    assert len(prompts) == hooks_before + 1, prompts
                    assert prompts[-1].get("text") == text, prompts
                    assert [row["model"] for row in fake.requests] == ["model-c"], (
                        fake.requests
                    )
                    observations["confirm"] = {
                        "hooks": prompts[-1:],
                        "requests": [row["model"] for row in fake.requests[before:]],
                        "choices": choices,
                    }
                outputs.append(tui.capture())
            finally:
                tui.close()

        hook_log.unlink(missing_ok=True)
        one_session(cancel=False)
        one_session(cancel=True)
        summary = {
            "case": "tui_preflight_confirm_and_cancel",
            "observations": observations,
            "requests": [row["model"] for row in fake.requests],
        }
        return outputs, summary

    return _execute_case(
        label="gate0-tui",
        run_name=run_name,
        out_path=out_path,
        behaviors={"model-a": "ok", "model-b": "ok", "model-c": "ok"},
        work=work,
    )


CASES = (
    ("implicit_default_before_first_request", _case_implicit),
    ("retry_switch_same_turn", _case_retry),
    ("tui_preflight_confirm_and_cancel", _case_tui),
)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default="validation/results/gate0.json",
        help="gate result JSON path (default: validation/results/gate0.json)",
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
        print(f"GATE 0 CONTROLS FAIL\n  environment_version: {exc}")
        return 1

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
                    "evidence": f"calibration case {name} failed; see evidence directory",
                    "stop_reason": f"{type(exc).__name__}: {exc}",
                }
            )
            print(f"FAIL {name}: {type(exc).__name__}: {exc}")

    status = "pass" if all(case["status"] == "pass" for case in cases) else "fail"
    result = {"gate": GATE, "status": status, "cases": cases}
    out_path.write_text(json.dumps(result, indent=2) + "\n")
    if status == "pass":
        print(f"GATE 0 CONTROLS PASS (OpenCode {version}, source {SOURCE_TAG})")
        return 0
    print("GATE 0 CONTROLS FAIL — STOP, do not run gates 1-6")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
