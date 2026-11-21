"""Per-run isolated workspace and private OpenCode server lifecycle."""
from __future__ import annotations

import base64
import copy
import json
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from .guard import (
    APPROVED_TEMP_ROOT,
    assert_isolated,
    terminate_processes_for_root,
)

_PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible"
_DEFAULT_BASE_URL = "http://127.0.0.1:1/v1"
_SENSITIVE_PREFIXES = (
    "OPENCODE_",
    "ANTHROPIC_",
    "OPENAI_",
    "GEMINI_",
    "GOOGLE_",
    "AZURE_",
    "AWS_",
    "DEEPSEEK_",
    "GLM_",
    "ZHIPU_",
    "MOONSHOT_",
    "OPENROUTER_",
    "MISTRAL_",
    "GROQ_",
    "TOGETHER_",
    "FIREWORKS_",
    "COHERE_",
    "HF_",
    "HUGGINGFACE_",
    "XAI_",
)
_SENSITIVE_NAMES = frozenset(
    {
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "NPM_TOKEN",
        "SSH_AUTH_SOCK",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "FTP_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "ftp_proxy",
    }
)
_ENV_KEEP_EXACT = frozenset(
    {
        "PATH",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "SHELL",
        "USER",
        "LOGNAME",
        "TERM",
        "COLORTERM",
        "SYSTEMROOT",
        "COMSPEC",
    }
)
_ENV_KEEP_PREFIXES = ("LC_",)


class WorkspaceAPIError(RuntimeError):
    """Non-2xx response from the private OpenCode API."""

    def __init__(self, status: int, body: str, url: str) -> None:
        super().__init__(f"{url} returned HTTP {status}: {body[:500]}")
        self.status = status
        self.body = body
        self.url = url


def _deep_merge(base: Any, override: Any) -> Any:
    if isinstance(base, dict) and isinstance(override, dict):
        merged = copy.deepcopy(base)
        for key, value in override.items():
            if key in merged:
                merged[key] = _deep_merge(merged[key], value)
            else:
                merged[key] = copy.deepcopy(value)
        return merged
    return copy.deepcopy(override)


def _sanitized_env(root: Path, project: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    for key, value in os.environ.items():
        if key in _SENSITIVE_NAMES:
            continue
        if any(key.startswith(prefix) for prefix in _SENSITIVE_PREFIXES):
            continue
        if key in _ENV_KEEP_EXACT or any(
            key.startswith(prefix) for prefix in _ENV_KEEP_PREFIXES
        ):
            env[key] = value
    env.setdefault("PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
    env.setdefault("LANG", "en_US.UTF-8")
    env.setdefault("TERM", "xterm-256color")
    env.update(
        {
            "HOME": str(root / "home"),
            "PWD": str(project),
            "XDG_CONFIG_HOME": str(root / "config"),
            "XDG_DATA_HOME": str(root / "data"),
            "XDG_CACHE_HOME": str(root / "cache"),
            "XDG_STATE_HOME": str(root / "state"),
            "OPENCODE_DB": str(root / "opencode.db"),
            "OPENCODE_CONFIG_DIR": str(root / "config"),
            "OPENCODE_TEST_HOME": str(root),
            "OPENCODE_DISABLE_FILEWATCHER": "true",
            "OPENCODE_SERVER_PASSWORD": secrets.token_urlsafe(24),
            "TMPDIR": str(root / "tmp"),
            "FAKE_API_KEY": "fake-local-only",
            "NO_PROXY": "127.0.0.1,localhost,::1",
            "no_proxy": "127.0.0.1,localhost,::1",
        }
    )
    return env


def _reserve_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class Workspace:
    """One isolated HOME/config/data/cache/state/project/database root."""

    def __init__(self, root: Path, project: Path, plugin_dir: Path, db: Path) -> None:
        self.root = root
        self.project = project
        self.plugin_dir = plugin_dir
        self.db = db
        self.env: dict[str, str] = {}
        self.url: str = ""
        self.config: dict[str, Any] = {}
        self.config_path: Path = root / "config" / "opencode" / "opencode.json"
        self.published: set[str] = set()
        self.logs = root / "logs"
        self._server: subprocess.Popen[bytes] | None = None
        self._server_out = None
        self._server_err = None
        self._processes: list[subprocess.Popen] = []
        self.extra_allowed_providers: tuple[str, ...] = ()

    @classmethod
    def create(
        cls,
        label: str,
        models: list[str],
        published: list[str] | None = None,
        config: dict | None = None,
        extra_allowed_providers: tuple[str, ...] = (),
    ) -> "Workspace":
        if not label or not all(c.isalnum() or c in "._-" for c in label):
            raise ValueError(f"invalid workspace label: {label!r}")
        if not models:
            raise ValueError("Workspace requires at least one model")
        approved = APPROVED_TEMP_ROOT.resolve()
        approved.mkdir(parents=True, exist_ok=True)
        root = Path(tempfile.mkdtemp(prefix=f"modeltier-{label}-", dir=str(approved))).resolve()

        project = root / "project"
        plugin_dir = project / ".opencode" / "plugins" / "modeltier"
        home = root / "home"
        config_root = root / "config"
        for directory in (
            home,
            config_root / "opencode",
            root / "data",
            root / "cache",
            root / "state",
            root / "logs",
            root / "tmp",
            project,
            plugin_dir,
        ):
            directory.mkdir(parents=True, exist_ok=True)
        db = root / "opencode.db"
        db.touch()

        default_config: dict[str, Any] = {
            "model": f"fake/{models[0]}",
            "policies": [
                {"action": "provider.use", "resource": "*", "effect": "deny"},
                {"action": "provider.use", "resource": "fake", "effect": "allow"},
            ],
            "providers": {
                "fake": {
                    "name": "ModelTier local fake",
                    "env": ["FAKE_API_KEY"],
                    "package": _PROVIDER_PACKAGE,
                    "settings": {"baseURL": _DEFAULT_BASE_URL},
                    "models": {model: {"name": model} for model in models},
                }
            },
            "plugins": [str(plugin_dir)],
        }
        merged = _deep_merge(default_config, config or {})
        config_json = json.dumps(merged, indent=2) + "\n"
        (config_root / "opencode" / "opencode.json").write_text(config_json)
        (config_root / "opencode.json").write_text(config_json)

        env = _sanitized_env(root, project)
        env["OPENCODE_CONFIG_CONTENT"] = json.dumps(merged)
        workspace = cls(root, project, plugin_dir, db)
        workspace.config = merged
        workspace.config_path = config_root / "opencode" / "opencode.json"
        workspace.published = set(published if published is not None else models)
        workspace.env = env
        workspace.extra_allowed_providers = tuple(extra_allowed_providers)
        try:
            assert_isolated(env, root, extra_allowed_providers)
        except BaseException:
            shutil.rmtree(root, ignore_errors=True)
            raise
        return workspace

    # -- private server -------------------------------------------------
    def start_server(self) -> str:
        if self._server is not None:
            return self.url
        assert_isolated(self.env, self.root, self.extra_allowed_providers)
        port = _reserve_loopback_port()
        server_out = (self.logs / "server.stdout.log").open("wb")
        server_err = (self.logs / "server.stderr.log").open("wb")
        process = subprocess.Popen(
            [
                "opencode",
                "serve",
                "--hostname",
                "127.0.0.1",
                "--port",
                str(port),
            ],
            cwd=str(self.project),
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=server_out,
            stderr=server_err,
            start_new_session=True,
        )
        self._server = process
        self._server_out = server_out
        self._server_err = server_err
        self.register_process(process)
        self.url = f"http://127.0.0.1:{port}"
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if process.poll() is not None:
                self.stop_server()
                raise RuntimeError(
                    "private opencode server exited early:\n"
                    + (self.logs / "server.stderr.log").read_text(errors="replace")[-4000:]
                )
            try:
                request = urllib.request.Request(
                    self.url + "/openapi.json",
                    headers={"Authorization": self._authorization()},
                )
                with urllib.request.urlopen(request, timeout=1):
                    return self.url
            except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError):
                time.sleep(0.1)
        self.stop_server()
        raise RuntimeError("private opencode server did not expose /openapi.json within 30s")

    def register_process(self, process: subprocess.Popen) -> None:
        """Track a process owned by this workspace for bounded cleanup."""
        if process not in self._processes:
            self._processes.append(process)

    def _forget_process(self, process: subprocess.Popen) -> None:
        try:
            self._processes.remove(process)
        except ValueError:
            pass

    def stop_server(self) -> None:
        process = self._server
        self._server = None
        if process is not None and process.poll() is None:
            _terminate_process(process, timeout=10.0)
        if process is not None:
            self._forget_process(process)
        if self._server_out is not None:
            self._server_out.close()
            self._server_out = None
        if self._server_err is not None:
            self._server_err.close()
            self._server_err = None
        self.url = ""

    # -- commands and API ----------------------------------------------
    def _authorization(self) -> str:
        password = self.env.get("OPENCODE_SERVER_PASSWORD", "")
        token = base64.b64encode(f"opencode:{password}".encode("utf-8")).decode("ascii")
        return f"Basic {token}"

    def run(
        self, args: list[str], timeout: int = 45
    ) -> subprocess.CompletedProcess[str]:
        assert_isolated(self.env, self.root, self.extra_allowed_providers)
        command = ["opencode", *args]
        process = subprocess.Popen(
            command,
            cwd=str(self.project),
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        self.register_process(process)
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            if process.poll() is None:
                _terminate_process(process, timeout=1.0)
            stdout, stderr = process.communicate()
            raise subprocess.TimeoutExpired(command, timeout, output=stdout, stderr=stderr)
        finally:
            self._forget_process(process)
        return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)

    def api(self, method: str, path: str, body: dict | None = None) -> dict:
        if not self.url:
            raise RuntimeError("start_server() must be called before api()")
        assert_isolated(self.env, self.root, self.extra_allowed_providers)
        if not path.startswith("/"):
            raise ValueError("API path must start with '/'")
        data = None
        headers = {
            "Accept": "application/json",
            "Authorization": self._authorization(),
        }
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(
            self.url + path, data=data, headers=headers, method=method.upper()
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = response.read()
        except urllib.error.HTTPError as exc:
            body_text = exc.read().decode("utf-8", "replace")
            raise WorkspaceAPIError(exc.code, body_text, request.full_url) from exc
        if not payload:
            return {}
        return json.loads(payload)

    # -- teardown -------------------------------------------------------
    def cleanup(self, process_timeout: float = 2.0) -> None:
        self.stop_server()
        for process in list(self._processes):
            if process.poll() is None:
                _terminate_process(process, timeout=min(process_timeout, 5.0))
            self._forget_process(process)
        try:
            terminate_processes_for_root(self.root, timeout=process_timeout)
        finally:
            if self.root.exists():
                shutil.rmtree(self.root, ignore_errors=False)
        self.env = {}


def _terminate_process(process: subprocess.Popen, timeout: float) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, 15)  # SIGTERM
    except (ProcessLookupError, PermissionError):
        try:
            process.terminate()
        except ProcessLookupError:
            return
    try:
        process.wait(timeout=timeout)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(process.pid, 9)  # SIGKILL
    except (ProcessLookupError, PermissionError):
        try:
            process.kill()
        except ProcessLookupError:
            return
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"process {process.pid} survived SIGKILL") from exc
