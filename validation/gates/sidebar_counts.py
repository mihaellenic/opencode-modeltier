#!/usr/bin/env python3
"""Acceptance smoke: ModelTier sidebar counts for the current session only (pinned OpenCode 2.1.4).

Drives the host binary named by MODELTIER_E2E_OPENCODE in a private tmux socket. The package
(package.json, root shims server.js/tui.js and dist/) is copied exactly from the checkout; dist/
is used when both built files exist, otherwise it is built into an approved temp outdir. The
provider is a loopback fake. The `standard` pool is fake/model-a (always 429), then fake/model-b.
NODE_ENV=test and MODELTIER_SEED=7 make the first pick deterministic (model-a), so session A
must log a real `fallback`.

Expected sidebar values come from an oracle over the session's modeltier.log records. Records are
JSON lines `{at, level, event, ...data}` written by src/log.ts. Counted: `info` `selection` and
`fallback` events with the exact sessionID and a string tier. Everything shown must come from real
routing in this run, except one labelled foreign-session record that must appear nowhere.

Steps (screen evidence each time, and each step waits for the widget to match):
  1. session A: real prompt; real selection on model-a, real fallback to model-b.
  2. session B: real prompt in a new session.
  3. append one foreign-session fallback record; it must show nowhere.
  4. switch A -> B -> A through the in-TUI session list.
  5. relaunch with `--session A`; counts persist.
Not covered: child-session rollup, unreadable log, log rotation.

Usage:
  MODELTIER_E2E_OPENCODE=/path/to/opencode python3 validation/gates/sidebar_counts.py [evidence.json]
  ... --baseline   pinned host only, no plugin (key and version check)

Evidence defaults to a new file under the approved temp root; an explicit path must be inside it.
Exit: 0 pass, 1 a check failed, 2 preflight or build failed (no product check ran). Not part of CI.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.fake_provider import FakeProvider
from validation.harness.guard import APPROVED_TEMP_ROOT
from validation.harness.workspace import Workspace

EXPECTED_VERSION = "opencode v2.1.4"
MODELS = ["model-a", "model-b"]
TITLE = "ModelTier · current session"
SEED = "7"  # mulberry32 first draw 0.0117 -> index 0 -> fake/model-a
PANE_COLS, PANE_ROWS = 200, 50
ROW = re.compile(r"^([a-z][\w-]*)\s+(\d+)$")
COUNTED = ("selection", "fallback")
FOREIGN = "ses_fixture_foreign_not_a_session"

# In-TUI keys. Leader is ctrl+x. `C-x l` verified on 2.1.4 in --baseline; the others are checked by the run.
SESSION_LIST_KEYS = ("C-x", "l")
NEW_SESSION_KEYS = ("C-x", "n")
MODEL_PICKER_KEYS = ("C-x", "m")

_socket = f"modeltier-sidebar-{os.getpid()}-{secrets.token_hex(3)}"
SESSION = "sidebar"


# -- tmux driver (private socket only; never touches the user's tmux server) ---------------
def tmux(*args: str) -> str:
    return subprocess.run(["tmux", "-L", _socket, *args], capture_output=True, text=True).stdout


def pane() -> str:
    return tmux("capture-pane", "-p", "-t", SESSION)


def wait_until(predicate, timeout: float, what: str) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.5)
    raise AssertionError(f"timed out waiting for {what}; pane tail:\n{pane()[-2500:]}")


def type_text(text: str) -> None:
    tmux("send-keys", "-t", SESSION, "-l", text)
    tmux("send-keys", "-t", SESSION, "Enter")


def press(*keys: str) -> None:
    tmux("send-keys", "-t", SESSION, *keys)
    time.sleep(0.6)


# -- paths and workspace ---------------------------------------------------------------------
def host_binary() -> Path:
    raw = os.environ.get("MODELTIER_E2E_OPENCODE", "")
    if not raw:
        raise SystemExit("preflight: set MODELTIER_E2E_OPENCODE to the pinned host binary")
    path = Path(raw)
    if not path.is_file() or not os.access(path, os.X_OK):
        raise SystemExit(f"preflight: MODELTIER_E2E_OPENCODE is not an executable file: {path}")
    return path


def approved_path(path: Path) -> Path:
    resolved = path.expanduser().resolve()
    approved = APPROVED_TEMP_ROOT.resolve()
    if resolved != approved and approved not in resolved.parents:
        raise SystemExit(f"preflight: {resolved} is outside the approved temp root {approved}")
    return resolved


def make_workspace(fake: FakeProvider) -> Workspace:
    return Workspace.create(
        "sidebar-counts",
        MODELS,
        MODELS,
        config={
            "default_agent": "tiered",
            "providers": {"fake": {"settings": {"baseURL": fake.url + "/v1"}}},
            "policies": [
                {"action": "provider.use", "resource": "*", "effect": "deny"},
                {"action": "provider.use", "resource": "fake", "effect": "allow"},
                {"action": "provider.use", "resource": "modeltier", "effect": "allow"},
            ],
        },
        extra_allowed_providers=("modeltier",),
    )


def pin_host(ws: Workspace, binary: Path) -> None:
    """Pinned binary first on PATH for this run only. The global `opencode` is never used."""
    bindir = ws.root / "bin"
    bindir.mkdir(parents=True, exist_ok=True)
    (bindir / "opencode").symlink_to(binary)
    ws.env["PATH"] = f"{bindir}{os.pathsep}{ws.env['PATH']}"
    ws.env["NODE_ENV"] = "test"
    ws.env["MODELTIER_SEED"] = SEED


def preflight(ws: Workspace) -> None:
    if shutil.which("tmux") is None:
        raise SystemExit("preflight: tmux not found")
    version = ws.run(["--version"]).stdout.strip()
    if version != EXPECTED_VERSION:
        raise SystemExit(f"preflight: host reports {version!r}, expected {EXPECTED_VERSION!r}")


def resolve_dist(build_root: Path) -> tuple[Path, str]:
    """Existing dist/ when both built files exist; otherwise build into an approved outdir."""
    dist = PROJECT_ROOT / "dist"
    if (dist / "server.js").is_file() and (dist / "tui.js").is_file():
        return dist, "existing dist/"
    bun = shutil.which("bun")
    if bun is None:
        raise SystemExit("preflight: dist/ incomplete and bun not found to build it")
    outdir = build_root / "dist"
    env = {**os.environ, "MODELTIER_BUILD_OUTDIR": str(outdir)}
    built = subprocess.run(
        [bun, "scripts/build.ts"], cwd=PROJECT_ROOT, env=env, capture_output=True, text=True, timeout=300
    )
    if built.returncode != 0:
        raise SystemExit(f"preflight: build failed:\n{built.stdout}{built.stderr}")
    for name in ("server.js", "tui.js"):
        if not (outdir / name).is_file():
            raise SystemExit(f"preflight: build produced no {name} in {outdir}")
    return outdir, f"built to {outdir}"


def install_plugin(ws: Workspace, dist: Path) -> None:
    """Exact package layout: the checkout's package.json, root shims, and built dist/ files."""
    plugin = ws.plugin_dir
    (plugin / "dist").mkdir(parents=True, exist_ok=True)
    shutil.copyfile(PROJECT_ROOT / "package.json", plugin / "package.json")
    for name in ("server.js", "tui.js"):
        shutil.copyfile(PROJECT_ROOT / name, plugin / name)
    for name in ("server.js", "tui.js"):
        shutil.copyfile(dist / name, plugin / "dist" / name)
    cfg = ws.root / "config" / "opencode"
    (cfg / "modeltier.jsonc").write_text(
        json.dumps({"tiers": {"standard": ["fake/model-a", "fake/model-b"]}})
    )
    agents = ws.project / ".opencode" / "agents"
    agents.mkdir(parents=True, exist_ok=True)
    (agents / "tiered.md").write_text(
        "---\ndescription: sidebar smoke\nmode: primary\nmodelTier: standard\n---\nYou are a test agent.\n"
    )


def launch(ws: Workspace, extra: list[str]) -> None:
    env = dict(ws.env)
    env.pop("OPENCODE_SERVER_PASSWORD", None)
    launcher = ws.root / "launch.sh"
    lines = ["#!/bin/sh", "exec env -i \\"]
    lines += [f"  {shlex.quote(k)}={shlex.quote(v)} \\" for k, v in env.items()]
    host = shlex.quote(str(ws.root / "bin" / "opencode"))
    lines.append(f"  {host} --standalone {' '.join(map(shlex.quote, extra))}".rstrip())
    launcher.write_text("\n".join(lines) + "\n")
    launcher.chmod(0o700)
    tmux("kill-session", "-t", SESSION)
    subprocess.run(
        ["tmux", "-L", _socket, "new-session", "-d", "-x", str(PANE_COLS), "-y", str(PANE_ROWS),
         "-s", SESSION, "-c", str(ws.project), f"sh {shlex.quote(str(launcher))}"],
        check=True,
    )


# -- oracle and screen parsing ---------------------------------------------------------------
def read_log(path: Path) -> list[dict]:
    if not path.exists():
        return []
    records = []
    for raw in path.read_text(errors="replace").splitlines():
        try:
            value = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict):
            records.append(value)
    return records


def oracle(records: list[dict], session_id: str) -> dict[str, int]:
    """Real log schema: level info, event selection|fallback, exact sessionID, string tier."""
    counts: dict[str, int] = {}
    for rec in records:
        if (
            rec.get("sessionID") == session_id
            and rec.get("level") == "info"
            and rec.get("event") in COUNTED
            and isinstance(rec.get("tier"), str)
        ):
            counts[rec["tier"]] = counts.get(rec["tier"], 0) + 1
    return dict(sorted(counts.items()))


def screen_block(text: str) -> tuple[dict[str, int], bool, bool]:
    """Return (rows under the title, title seen exactly once, 'last route' shown)."""
    lines = text.splitlines()
    hits = [i for i, line in enumerate(lines) if TITLE in line]
    if len(hits) != 1:
        return {}, False, False
    col = lines[hits[0]].index(TITLE)
    rows: dict[str, int] = {}
    segments = [line[col:].strip() if len(line) > col else "" for line in lines[hits[0] + 1 : hits[0] + 12]]
    for segment in segments:
        if not segment:
            continue
        match = ROW.match(segment)
        if not match:
            break
        rows[match.group(1)] = int(match.group(2))
    last_route = any("last route" in seg.lower() for seg in segments)
    return dict(sorted(rows.items())), True, last_route


def sidebar_matches(text: str, expected: dict[str, int]) -> tuple[bool, dict]:
    rows, single_title, last_route = screen_block(text)
    ok = single_title and not last_route and rows == expected
    return ok, {"shown": rows, "expected": expected, "single_title": single_title, "last_route": last_route}


def session_ids(records: list[dict]) -> list[str]:
    seen: list[str] = []
    for rec in records:
        sid = rec.get("sessionID")
        if isinstance(sid, str) and sid not in seen:
            seen.append(sid)
    return seen


def append_records(path: Path, records: list[dict]) -> None:
    with path.open("a") as handle:
        for rec in records:
            handle.write(json.dumps(rec) + "\n")


# -- scenarios -----------------------------------------------------------------------------
def baseline(ws: Workspace, out: dict) -> None:
    launch(ws, [])
    wait_until(lambda: "Ask anything" in pane(), 60, "TUI start")
    out["start_pane"] = pane()
    press(*SESSION_LIST_KEYS)
    out["session_list_pane"] = pane()
    press("Escape")


def smoke(ws: Workspace, out: dict) -> bool:
    log = ws.root / "state" / "opencode" / "modeltier.log"
    checks: dict[str, bool] = {}
    out["checks"] = checks

    def snapshot(name: str, expected: dict[str, int], marker: str) -> None:
        wait_until(lambda: marker in pane() and sidebar_matches(pane(), expected)[0], 45,
                   f"{name} widget to match {expected}")
        ok, detail = sidebar_matches(pane(), expected)
        out[f"{name}_detail"] = detail
        out[f"{name}_screen"] = pane()
        checks[f"{name}_widget_exact"] = ok

    launch(ws, [])
    wait_until(lambda: "Ask anything" in pane(), 60, "TUI start")

    # 1. session A: real selection and real fallback
    type_text("SIDEBAR_A_PROMPT")
    wait_until(lambda: any(r.get("event") == "fallback" for r in read_log(log)), 120,
               "real fallback record for A")
    records = read_log(log)
    a_id = session_ids(records)[0]
    out["session_a"] = a_id
    first = next(r for r in records if r.get("event") == "selection")
    checks["A_first_pick_is_model_a"] = str(first.get("model", "")).endswith("model-a")
    checks["A_fallback_logged"] = any(r.get("event") == "fallback" and r.get("sessionID") == a_id for r in records)
    expect_a = oracle(records, a_id)
    snapshot("A", expect_a, "SIDEBAR_A_PROMPT")

    # 2. session B: real routing in a new session
    # A new session inherits the last-used model (model-b after A's fallback), so the agent marker
    # is not applied. Pick the ModelTier `Standard` entry in the model picker to set the marker.
    press(*NEW_SESSION_KEYS)
    press(*MODEL_PICKER_KEYS)
    wait_until(lambda: "Select model" in pane() or "Select Model" in pane(), 20, "model picker")
    tmux("send-keys", "-t", SESSION, "-l", "Standard")
    time.sleep(1)
    tmux("send-keys", "-t", SESSION, "Enter")
    time.sleep(1.5)
    out["B_model_pick_pane"] = pane()
    type_text("SIDEBAR_B_PROMPT")
    wait_until(lambda: any(r.get("sessionID") not in (None, a_id) and r.get("event") == "selection"
                           for r in read_log(log)), 120, "selection for B")
    records = read_log(log)
    b_id = next(s for s in session_ids(records) if s != a_id)
    out["session_b"] = b_id
    expect_b = oracle(records, b_id)
    snapshot("B", expect_b, "SIDEBAR_B_PROMPT")

    # 3. foreign session record (labelled fixture): must show nowhere
    append_records(log, [{"at": datetime.now(timezone.utc).isoformat(), "level": "info",
                          "event": "fallback", "sessionID": FOREIGN, "tier": "lowCost",
                          "from": "fake/model-x", "to": "fake/model-y"}])
    out["foreign_session"] = FOREIGN

    # 4. switch A -> B -> A through the session list (widget must reload after each switch)
    press(*SESSION_LIST_KEYS)
    out["session_list_pane"] = pane()
    press("Down", "Enter")
    snapshot("switch_to_A", expect_a, "SIDEBAR_A_PROMPT")
    checks["switch_to_A_no_foreign"] = "lowCost" not in pane() and "premium" not in pane()

    press(*SESSION_LIST_KEYS)
    press("Up", "Enter")
    snapshot("switch_to_B", expect_b, "SIDEBAR_B_PROMPT")
    checks["switch_to_B_no_foreign"] = "lowCost" not in pane()

    # 5. relaunch on A: counts persist
    launch(ws, ["--session", a_id])
    snapshot("reopen_A", oracle(read_log(log), a_id), "SIDEBAR_A_PROMPT")

    checks["discriminating"] = expect_a != expect_b
    out["oracle"] = {"A": expect_a, "B": expect_b, "foreign": FOREIGN}
    out["log_tail"] = log.read_text(errors="replace")[-4000:] if log.exists() else None
    return all(checks.values())


def main() -> int:
    args = [a for a in sys.argv[1:] if a != "--baseline"]
    is_baseline = len(args) != len(sys.argv[1:])
    stamp = datetime.now().strftime("%Y%m%dT%H%M%S")
    evidence_dir = APPROVED_TEMP_ROOT / f"sidebar-counts-evidence"
    evidence = approved_path(Path(args[0])) if args else evidence_dir / f"run-{stamp}.json"
    evidence.parent.mkdir(parents=True, exist_ok=True)
    build_root = APPROVED_TEMP_ROOT / f"sidebar-counts-build-{stamp}-{secrets.token_hex(2)}"

    out: dict = {"mode": "baseline" if is_baseline else "smoke", "host": EXPECTED_VERSION}
    rc = 2
    fake = FakeProvider(MODELS, MODELS)
    fake.behaviors = {"model-a": "rate_limit", "model-b": "ok"}
    fake.start()
    ws = None
    try:
        binary = host_binary()
        out["host_binary"] = str(binary)
        if not is_baseline:
            build_root.mkdir(parents=True, exist_ok=True)
            dist, how = resolve_dist(build_root)
            out["dist"] = f"{how}: {dist}"
        ws = make_workspace(fake)
        pin_host(ws, binary)
        preflight(ws)
        if is_baseline:
            baseline(ws, out)
            rc = 0
        else:
            install_plugin(ws, dist)
            rc = 0 if smoke(ws, out) else 1
    except SystemExit as exc:
        out["preflight"] = str(exc)
        print(exc, file=sys.stderr)
        rc = 2
    except AssertionError as exc:
        out["error"] = str(exc)
        print(exc, file=sys.stderr)
        rc = 1
    finally:
        subprocess.run(["tmux", "-L", _socket, "kill-server"], capture_output=True)
        if ws is not None:
            log = ws.root / "state" / "opencode" / "modeltier.log"
            out.setdefault("log_tail", log.read_text(errors="replace")[-4000:] if log.exists() else None)
            state = ws.root / "state" / "opencode"
            out.setdefault("state_files", {
                p.name: p.read_text(errors="replace")[:1500]
                for p in sorted(state.glob("*")) if p.is_file() and p.name != "modeltier.log"
            } if state.exists() else None)
            ws.cleanup()
        fake.shutdown()
        if build_root.exists():
            shutil.rmtree(build_root, ignore_errors=True)
        evidence.write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps(out.get("checks", {}), indent=2))
    print(f"evidence: {evidence}")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
