"""Isolation and process guards for ModelTier validation runs.

The guard is intentionally strict: a run that cannot prove every mutable path
is inside its private root, and that every provider except ``fake`` is denied,
must not launch an OpenCode process.
"""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import time
from pathlib import Path
from urllib.parse import urlparse

#: Only this directory is approved for runtime roots.
APPROVED_TEMP_ROOT = Path(
    "/private/var/folders/g4/1c3drxkd7099x31fjzffcjjw0000gn/T/opencode"
)

#: Every path-valued environment entry that must resolve beneath the run root.
PATH_ENV_KEYS = (
    "HOME",
    "PWD",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "OPENCODE_DB",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_TEST_HOME",
    "TMPDIR",
)

#: OPENCODE_* entries the harness owns. Any other inherited entry is rejected
#: so parent server/config/test state cannot silently leak into a run.
ALLOWED_OPENCODE_ENV = frozenset(
    {
        "OPENCODE_DB",
        "OPENCODE_CONFIG_DIR",
        "OPENCODE_TEST_HOME",
        "OPENCODE_CONFIG_CONTENT",
        "OPENCODE_CLI_CONFIG_CONTENT",
        "OPENCODE_DISABLE_FILEWATCHER",
        "OPENCODE_DISABLE_MODELS_FETCH",
        "OPENCODE_LOG_LEVEL",
        "OPENCODE_SERVER_PASSWORD",
    }
)

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def _resolved(path: str | os.PathLike[str]) -> Path:
    return Path(path).expanduser().resolve()


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _load_config(env: dict[str, str]) -> dict:
    raw = env.get("OPENCODE_CONFIG_CONTENT")
    if not raw:
        raise AssertionError(
            "OPENCODE_CONFIG_CONTENT is required so the guard can verify provider policy"
        )
    try:
        config = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise AssertionError(f"OPENCODE_CONFIG_CONTENT is not valid JSON: {exc}") from exc
    if not isinstance(config, dict):
        raise AssertionError("OPENCODE_CONFIG_CONTENT must be a JSON object")
    return config


def _assert_fake_only_policy(
    config: dict, extra_allowed: tuple[str, ...] = ()
) -> None:
    policies = config.get("policies")
    if not isinstance(policies, list):
        raise AssertionError("config.policies must list the provider.use policy")

    denies_wildcard = False
    allows: list[str] = []
    for entry in policies:
        if not isinstance(entry, dict):
            raise AssertionError(f"invalid policy entry: {entry!r}")
        if entry.get("action") != "provider.use":
            continue
        resource = entry.get("resource")
        effect = entry.get("effect")
        if not isinstance(resource, str):
            raise AssertionError(f"provider.use policy requires a string resource: {entry!r}")
        if resource == "*" and effect == "deny":
            denies_wildcard = True
        elif effect == "allow":
            allows.append(resource)
        elif effect not in {"allow", "deny"}:
            raise AssertionError(f"unsupported provider.use effect: {effect!r}")

    if not denies_wildcard:
        raise AssertionError('provider.use policy must deny "*" before any allow')
    if "fake" not in allows:
        raise AssertionError('provider.use policy must allow "fake"')
    unexpected = sorted(set(allows) - {"fake", *extra_allowed})
    if unexpected:
        raise AssertionError(
            f"provider.use policy allows providers other than fake: {unexpected}"
        )

    providers = config.get("providers", {})
    if not isinstance(providers, dict) or set(providers) - {"fake"}:
        raise AssertionError(
            f"config declares providers other than fake: {sorted(set(providers) - {'fake'})}"
        )
    selected = config.get("model")
    if not isinstance(selected, str) or not selected.startswith("fake/"):
        raise AssertionError(f"configured default model must belong to fake, got {selected!r}")
    fake = providers.get("fake")
    if not isinstance(fake, dict):
        raise AssertionError("config.providers.fake is required")
    settings = fake.get("settings")
    if not isinstance(settings, dict):
        raise AssertionError("config.providers.fake.settings is required")
    base_url = settings.get("baseURL")
    if not isinstance(base_url, str):
        raise AssertionError("config.providers.fake.settings.baseURL is required")
    parsed = urlparse(base_url)
    if parsed.scheme != "http" or parsed.hostname not in _LOOPBACK_HOSTS:
        raise AssertionError(f"fake provider baseURL must be http loopback, got {base_url!r}")
    if parsed.port is None:
        raise AssertionError(f"fake provider baseURL must carry an explicit port: {base_url!r}")


def assert_isolated(
    env: dict[str, str], root: Path, extra_allowed_providers: tuple[str, ...] = ()
) -> None:
    """Raise ``AssertionError`` if a run escapes *root* or may use a real provider.

    ``extra_allowed_providers`` is an explicit opt-in for plugin-owned providers that
    only forward to the loopback fake provider (default: none).
    """
    if not isinstance(env, dict):
        raise AssertionError("env must be a mapping")
    run_root = _resolved(root)
    approved = _resolved(APPROVED_TEMP_ROOT)
    if not _is_within(run_root, approved) or run_root == approved:
        raise AssertionError(f"run root {run_root} is outside the approved temp root {approved}")

    for key in PATH_ENV_KEYS:
        value = env.get(key)
        if not value:
            raise AssertionError(f"{key} must be set inside the run root")
        path = _resolved(value)
        if not _is_within(path, run_root):
            raise AssertionError(f"{key}={value!r} escapes the run root {run_root}")
        if key == "OPENCODE_DB" and path == run_root:
            raise AssertionError(f"OPENCODE_DB must be a file beneath the run root")

    for key, value in env.items():
        if key.startswith("OPENCODE_") and key not in ALLOWED_OPENCODE_ENV:
            raise AssertionError(f"inherited/unknown OpenCode environment entry: {key}")
        if key.upper() in {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY"} and value:
            raise AssertionError(f"network proxy environment entry must be removed: {key}")

    expected_config_dir = run_root / "config"
    if _resolved(env["OPENCODE_CONFIG_DIR"]) != expected_config_dir:
        raise AssertionError(
            f"OPENCODE_CONFIG_DIR must be {expected_config_dir}, got {env['OPENCODE_CONFIG_DIR']!r}"
        )

    _assert_fake_only_policy(_load_config(env), tuple(extra_allowed_providers))


def find_processes_for_root(root: Path, timeout: float = 10.0) -> list[int]:
    """Return PIDs whose command line or environment mentions *root*."""
    needle = str(_resolved(root))
    try:
        completed = subprocess.run(
            ["ps", "eww", "-ww", "-axo", "pid=,command="],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise AssertionError(f"process scan timed out after {timeout}s") from exc
    if completed.returncode != 0:
        raise AssertionError(f"process scan failed: {completed.stderr.strip()}")

    pids: list[int] = []
    own_pid = os.getpid()
    for line in completed.stdout.splitlines():
        match = re.match(r"\s*(\d+)\s+(.*)", line)
        if not match:
            continue
        pid = int(match.group(1))
        if pid == own_pid:
            continue
        if needle in match.group(2):
            pids.append(pid)
    return sorted(set(pids))


def _signal_pid(pid: int, sig: int) -> None:
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        return
    except PermissionError:
        return
    try:
        pgid = os.getpgid(pid)
    except ProcessLookupError:
        return
    # Kill a private process group when the process created one (the harness
    # always launches children with start_new_session=True). Never signal the
    # test runner's own group.
    if pgid != os.getpgrp() and pgid == pid:
        try:
            os.killpg(pgid, sig)
        except ProcessLookupError:
            pass
        except PermissionError:
            pass


def terminate_processes_for_root(
    root: Path, timeout: float = 2.0, *, poll: float = 0.05
) -> list[int]:
    """Terminate every owned process marked by *root* and verify none survived."""
    deadline = time.monotonic() + max(timeout, 0.0)
    pids = find_processes_for_root(root)
    for pid in pids:
        _signal_pid(pid, signal.SIGTERM)
    while time.monotonic() < deadline:
        if not find_processes_for_root(root):
            return pids
        time.sleep(poll)

    survivors = find_processes_for_root(root)
    for pid in survivors:
        _signal_pid(pid, signal.SIGKILL)
    kill_deadline = time.monotonic() + 1.0
    while time.monotonic() < kill_deadline:
        survivors = find_processes_for_root(root)
        if not survivors:
            return pids
        time.sleep(poll)

    raise AssertionError(
        f"processes still reference workspace root after cleanup: {survivors}"
    )


def assert_no_processes_for_root(root: Path) -> None:
    """Raise if any process still references *root*."""
    remaining = find_processes_for_root(root)
    if remaining:
        raise AssertionError(f"processes still reference workspace root: {remaining}")
