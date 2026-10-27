"""Pseudo-terminal driver for a private OpenCode terminal UI."""
from __future__ import annotations

import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import termios
import time
from typing import Callable, Sequence
from urllib.parse import urlparse

from .guard import assert_isolated

_ANSI = re.compile(
    r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])"
)
_KEYS = {
    "enter": b"\r",
    "return": b"\r",
    "escape": b"\x1b",
    "esc": b"\x1b",
    "tab": b"\t",
    "backspace": b"\x7f",
    "space": b" ",
    "up": b"\x1b[A",
    "down": b"\x1b[B",
    "right": b"\x1b[C",
    "left": b"\x1b[D",
    "ctrl-c": b"\x03",
    "ctrl-d": b"\x04",
}


def _plain(text: str) -> str:
    return _ANSI.sub("", text).replace("\r\n", "\n").replace("\r", "")


def _loopback_arg(args: list[str]) -> bool:
    for index, value in enumerate(args):
        if value == "--standalone":
            return True
        if value == "--server" and index + 1 < len(args):
            parsed = urlparse(args[index + 1])
            return parsed.hostname in {"127.0.0.1", "localhost", "::1"}
        if value.startswith("--server="):
            parsed = urlparse(value.split("=", 1)[1])
            return parsed.hostname in {"127.0.0.1", "localhost", "::1"}
    return False


class TuiSession:
    """Drive a real terminal UI through an owned pseudo-terminal."""

    def __init__(self, workspace, args: Sequence[str] = ()) -> None:
        self.workspace = workspace
        self.args = list(args)
        if "--server" in self.args and not _loopback_arg(self.args):
            raise AssertionError("TuiSession refuses a non-loopback --server target")
        if not _loopback_arg(self.args):
            self.args.append("--standalone")
        env = dict(workspace.env)
        env["TERM"] = "xterm-256color"
        assert_isolated(env, workspace.root)
        self.env = env

        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 160, 0, 0))
        self._master = master
        self.output = bytearray()
        self._closed = False
        try:
            self.process = subprocess.Popen(
                ["opencode", *self.args],
                cwd=str(workspace.project),
                env=env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                start_new_session=True,
            )
        finally:
            os.close(slave)
        workspace.register_process(self.process)

    def _read(self, timeout: float = 0.0) -> None:
        if self._closed:
            return
        while True:
            ready, _, _ = select.select([self._master], [], [], timeout)
            if not ready:
                return
            try:
                chunk = os.read(self._master, 65536)
            except OSError:
                return
            if not chunk:
                return
            self.output.extend(chunk)
            timeout = 0.0

    def wait_for(
        self, predicate: Callable[[], bool], timeout: float = 30
    ) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self._read(0.05)
            if predicate():
                return
            if self.process.poll() is not None:
                self._read()
                raise AssertionError(
                    "TUI exited before condition; output tail:\n" + self.capture()[-3000:]
                )
        self._read()
        raise AssertionError(
            f"TUI condition not met within {timeout}s; output tail:\n"
            + self.capture()[-3000:]
        )

    def send(self, text: str) -> None:
        if self._closed:
            raise RuntimeError("TuiSession is closed")
        os.write(self._master, text.encode("utf-8"))

    def key(self, name: str) -> None:
        if name not in _KEYS:
            raise ValueError(f"unknown key {name!r}; known keys: {sorted(_KEYS)}")
        if self._closed:
            raise RuntimeError("TuiSession is closed")
        os.write(self._master, _KEYS[name])

    def capture(self) -> str:
        self._read()
        return _plain(self.output.decode("utf-8", "replace"))

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        process = self.process
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                process.terminate()
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    process.kill()
                try:
                    process.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    self._close_master()
                    raise AssertionError(f"TUI process {process.pid} survived SIGKILL")
        self._close_master()
        self.workspace._forget_process(process)

    def _close_master(self) -> None:
        if getattr(self, "_master", None) is not None:
            try:
                os.close(self._master)
            except OSError:
                pass
            self._master = None

    def __enter__(self) -> "TuiSession":
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()
