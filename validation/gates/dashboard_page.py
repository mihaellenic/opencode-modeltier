#!/usr/bin/env python3
"""Acceptance smoke: ModelTier `/modeltier-stats` dashboard page (pinned OpenCode 2.1.4).

Drives the host binary named by MODELTIER_E2E_OPENCODE in a private tmux socket, with the same
package layout, loopback fake provider and deterministic seed as sidebar_counts.py. The `standard`
pool is fake/model-a (always 429), then fake/model-b, so a session must log a real `fallback`.
The `premium` tier holds fake/model-c, which is never routed to, so it must show 0 (AC2).

Expected page values come from an oracle over modeltier.log: `info` `selection` -> (tier, model),
`info` `fallback` -> (tier, to); everything else is ignored. Project scope keeps the records of the
P1 session only. Everything counted comes from real routing in this run, except the labelled
fixture records of kind `restore` and a reroute failure, which must change nothing.

Steps (screen evidence each time):
  1. P1 session: real selection on model-a, real fallback to model-b.
  2. P2 (second project directory) session: real routing.
  3. `/modeltier-stats`: "Scope: all projects", per-model counts equal the oracle, unconfigured show 0.
  4. disclaimer ("selection counts", "not usage") visible.
  5. `g`: "Scope: current project", counts equal the P2-only oracle (the session the page opened from).
  6. append restore and reroute-failure fixtures, `r`: counts unchanged.
  7. `q` returns to the session view; reopen, `escape` returns.
  8. log line count is identical before opening and after closing the page.
  9. missing log -> "Nothing recorded yet" and no count rows; log path is a directory ->
     "Dashboard unavailable" (separate launches with XDG_STATE_HOME relocated).
 10. evidence records the host version string from `--version`.

Usage:
  MODELTIER_E2E_OPENCODE=/path/to/opencode python3 validation/gates/dashboard_page.py [evidence.json]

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

EXPECTED_VERSION = os.environ.get("MODELTIER_E2E_EXPECTED_VERSION", "opencode v2.1.4")  # override only for non-pinned hosts; evidence records the actual version
MODELS = ["model-a", "model-b", "model-c"]
TIERS = {"standard": ["fake/model-a", "fake/model-b"], "premium": ["fake/model-c"]}
SEED = "7"  # mulberry32 first draw 0.0117 -> index 0 -> fake/model-a
PANE_COLS, PANE_ROWS = 200, 50
PAGE_TITLE = "/modeltier-stats [read-only]"
GLOBAL_LABEL = "Scope: all projects"
PROJECT_LABEL = "Scope: current project"
DISCLAIMER_PARTS = ("selection counts", "not usage")
EMPTY_TEXT = "Nothing recorded yet"
UNAVAILABLE_TEXT = "Dashboard unavailable"
HINT = "g scope · r refresh · q/esc close"
ROW = re.compile(r"^(.+?)\s+(\d+)$")
COUNTED = ("selection", "fallback")

# In-TUI keys. Leader is ctrl+x; same bindings as sidebar_counts.py.
MODEL_PICKER_KEYS = ("C-x", "m")

_socket = f"modeltier-dashboard-{os.getpid()}-{secrets.token_hex(3)}"
SESSION = "dashboard"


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
        raise SystemExit("preflight: set MODELTIER_E2E_OPENCODE")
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
        "dashboard-page",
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


def preflight(ws: Workspace) -> str:
    if shutil.which("tmux") is None:
        raise SystemExit("preflight: tmux not found")
    version = ws.run(["--version"]).stdout.strip()
    if version != EXPECTED_VERSION:
        raise SystemExit(f"preflight: host reports {version!r}, expected {EXPECTED_VERSION!r}")
    return version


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


def write_agent(project: Path) -> None:
    agents = project / ".opencode" / "agents"
    agents.mkdir(parents=True, exist_ok=True)
    (agents / "tiered.md").write_text(
        "---\ndescription: dashboard smoke\nmode: primary\nmodelTier: standard\n---\nYou are a test agent.\n"
    )


def install_plugin(ws: Workspace, dist: Path) -> Path:
    """Exact package layout: the checkout's package.json, root shims, and built dist/ files.

    Returns the second project directory (P2); the plugin itself is loaded by absolute path.
    """
    plugin = ws.plugin_dir
    (plugin / "dist").mkdir(parents=True, exist_ok=True)
    shutil.copyfile(PROJECT_ROOT / "package.json", plugin / "package.json")
    for name in ("server.js", "tui.js"):
        shutil.copyfile(PROJECT_ROOT / name, plugin / name)
    for name in ("server.js", "tui.js"):
        shutil.copyfile(dist / name, plugin / "dist" / name)
    cfg = ws.root / "config" / "opencode"
    (cfg / "modeltier.jsonc").write_text(json.dumps({"tiers": TIERS}))
    write_agent(ws.project)
    p2 = ws.root / "project2"
    p2.mkdir(parents=True, exist_ok=True)
    write_agent(p2)
    return p2


def launch(ws: Workspace, extra: list[str], cwd: Path | None = None, state: Path | None = None) -> None:
    """Start the TUI in `cwd` (default P1). `state` relocates XDG_STATE_HOME for this launch only."""
    cwd = cwd or ws.project
    env = dict(ws.env)
    env.pop("OPENCODE_SERVER_PASSWORD", None)
    env["PWD"] = str(cwd)
    if state is not None:
        env["XDG_STATE_HOME"] = str(state)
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
         "-s", SESSION, "-c", str(cwd), f"sh {shlex.quote(str(launcher))}"],
        check=True,
    )


# -- oracle and screen parsing ---------------------------------------------------------------
def read_log(path: Path) -> list[dict]:
    if not path.is_file():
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


def line_count(path: Path) -> int | None:
    return len(path.read_text(errors="replace").splitlines()) if path.is_file() else None


def oracle(records: list[dict], sessions: set[str] | None = None) -> dict[tuple[str, str], int]:
    """info selection -> (tier, model); info fallback -> (tier, to). Optional session filter."""
    counts: dict[tuple[str, str], int] = {}
    for rec in records:
        if rec.get("level") != "info" or rec.get("event") not in COUNTED:
            continue
        if sessions is not None and rec.get("sessionID") not in sessions:
            continue
        model = rec.get("model") if rec.get("event") == "selection" else rec.get("to")
        if not isinstance(rec.get("tier"), str) or not isinstance(model, str):
            continue
        key = (rec["tier"], model)
        counts[key] = counts.get(key, 0) + 1
    return counts


def expected_rows(counts: dict[tuple[str, str], int]) -> dict[str, int]:
    """Page rows keyed `tier/model`: every configured model (0 if unseen), then unconfigured pairs."""
    rows = {f"{tier}/{model}": counts.get((tier, model), 0) for tier, models in TIERS.items() for model in models}
    for (tier, model), n in counts.items():
        if model not in TIERS.get(tier, []):
            rows[f"{tier}/{model}"] = n
    return dict(sorted(rows.items()))


def page_block(text: str) -> list[str] | None:
    """Stripped, non-empty lines between the page title and the disclaimer; None if no page."""
    lines = [line.strip() for line in text.splitlines()]
    starts = [i for i, line in enumerate(lines) if PAGE_TITLE in line]
    if len(starts) != 1:
        return None
    block: list[str] = []
    for line in lines[starts[0] + 1 :]:
        if "selection counts" in line:
            break
        if line:
            block.append(line)
    return block


def page_rows(text: str) -> dict[str, int] | None:
    """Parse the count rows. Tier headers have no count; unconfigured rows read `tier / model N`."""
    block = page_block(text)
    if block is None:
        return None
    rows: dict[str, int] = {}
    tier: str | None = None
    for line in block:
        if line.startswith("Scope:") or line.startswith("Excluded "):
            continue
        if line == "Unconfigured":
            tier = None
            continue
        match = ROW.match(line)
        if not match:
            tier = line
            continue
        label, count = match.group(1), int(match.group(2))
        if tier is None:
            rows[label.replace(" / ", "/")] = count
        else:
            rows[f"{tier}/{label}"] = count
    return dict(sorted(rows.items()))


def page_matches(text: str, label: str, expected: dict[str, int]) -> tuple[bool, dict]:
    rows = page_rows(text)
    label_ok = label in text
    detail = {"shown": rows, "expected": expected, "label": label, "label_seen": label_ok}
    return rows is not None and label_ok and rows == expected, detail


def append_records(path: Path, records: list[dict]) -> None:
    with path.open("a") as handle:
        for rec in records:
            handle.write(json.dumps(rec) + "\n")


def session_ids(records: list[dict]) -> list[str]:
    seen: list[str] = []
    for rec in records:
        sid = rec.get("sessionID")
        if isinstance(sid, str) and sid not in seen:
            seen.append(sid)
    return seen


# -- scenarios -----------------------------------------------------------------------------
def pick_standard_model() -> None:
    """A fresh session inherits the last-used model; choose the ModelTier `Standard` entry so the
    agent marker applies (same technique as sidebar_counts.py session B)."""
    press(*MODEL_PICKER_KEYS)
    wait_until(lambda: "Select model" in pane() or "Select Model" in pane(), 20, "model picker")
    tmux("send-keys", "-t", SESSION, "-l", "Standard")
    time.sleep(1)
    tmux("send-keys", "-t", SESSION, "Enter")
    time.sleep(1.5)


def open_dashboard() -> None:
    type_text("/modeltier-stats")
    wait_until(lambda: PAGE_TITLE in pane(), 30, "dashboard page")


def smoke(ws: Workspace, p2: Path, out: dict) -> bool:
    log = ws.root / "state" / "opencode" / "modeltier.log"
    checks: dict[str, bool] = {}
    out["checks"] = checks
    not_covered: dict[str, str] = {}
    out["not_covered"] = not_covered

    def snapshot(name: str, label: str, expected: dict[str, int]) -> None:
        wait_until(lambda: page_matches(pane(), label, expected)[0], 45, f"{name} to match {expected}")
        ok, detail = page_matches(pane(), label, expected)
        out[f"{name}_detail"] = detail
        out[f"{name}_screen"] = pane()
        checks[name] = ok

    # 1. P1 session: real selection and real fallback
    launch(ws, [])
    wait_until(lambda: "Ask anything" in pane(), 60, "TUI start (P1)")
    type_text("DASHBOARD_P1_PROMPT")
    wait_until(lambda: any(r.get("event") == "fallback" for r in read_log(log)), 120,
               "real fallback record for P1")
    records = read_log(log)
    p1_id = session_ids(records)[0]
    out["session_p1"] = p1_id
    first = next(r for r in records if r.get("event") == "selection")
    checks["P1_first_pick_is_model_a"] = str(first.get("model", "")).endswith("model-a")
    checks["P1_fallback_logged"] = any(
        r.get("event") == "fallback" and r.get("sessionID") == p1_id for r in records
    )
    time.sleep(2)

    # 2. P2: second project directory, its own session
    launch(ws, [], cwd=p2)
    wait_until(lambda: "Ask anything" in pane(), 60, "TUI start (P2)")
    pick_standard_model()
    type_text("DASHBOARD_P2_PROMPT")
    wait_until(lambda: any(r.get("sessionID") not in (None, p1_id) and r.get("event") == "selection"
                           for r in read_log(log)), 120, "selection for P2")
    p2_id = next(s for s in session_ids(read_log(log)) if s != p1_id)
    out["session_p2"] = p2_id
    checks["P2_session_distinct"] = p2_id != p1_id
    # P2 starts a fresh host with the same seed and selects the same marker. Its fallback
    # can be logged after its selection becomes visible. Do not freeze the oracle in between.
    wait_until(lambda: any(r.get("sessionID") == p2_id and r.get("event") == "fallback"
                           for r in read_log(log)), 120, "real fallback record for P2")

    # 3. open the page via slash from the P2 session; global scope, oracle over the whole log
    lines_before = line_count(log)
    out["log_lines_before_open"] = lines_before
    records = read_log(log)
    global_oracle = oracle(records)
    project_oracle = oracle(records, {p2_id})
    out["oracle"] = {
        "global": {f"{t}/{m}": n for (t, m), n in global_oracle.items()},
        "project": {f"{t}/{m}": n for (t, m), n in project_oracle.items()},
    }
    open_dashboard()
    global_expected = expected_rows(global_oracle)
    snapshot("global_counts_match_oracle", GLOBAL_LABEL, global_expected)
    checks["global_label"] = GLOBAL_LABEL in pane()
    checks["unconfigured_shows_zero"] = (page_rows(pane()) or {}).get("premium/fake/model-c") == 0
    checks["global_discriminating"] = global_expected != expected_rows(project_oracle)

    # 4. disclaimer
    screen = pane()
    checks["disclaimer_visible"] = all(part in screen for part in DISCLAIMER_PARTS)
    checks["hint_visible"] = HINT in screen

    # 5. `g`: project scope, counts of the originating (P2) session only
    press("g")
    snapshot("project_counts_match_oracle", PROJECT_LABEL, expected_rows(project_oracle))

    # 6. foreign fixtures of other kinds must change nothing after refresh
    now = datetime.now(timezone.utc).isoformat()
    append_records(log, [
        {"at": now, "level": "info", "event": "restore", "sessionID": p2_id, "tier": "standard",
         "model": "fake/model-b", "fixture": "dashboard_page foreign restore, must not count"},
        {"at": now, "level": "warn", "event": "reroute_failed", "sessionID": p2_id, "tier": "standard",
         "from": "fake/model-a", "to": "fake/model-b",
         "fixture": "dashboard_page foreign reroute failure, must not count"},
    ])
    out["foreign_fixtures"] = ["restore", "reroute_failed"]
    press("r")
    snapshot("foreign_kinds_change_nothing", PROJECT_LABEL, expected_rows(project_oracle))
    press("g")
    snapshot("foreign_kinds_change_nothing_global", GLOBAL_LABEL, global_expected)
    lines_after_fixtures = line_count(log)

    # 7. q returns to the prior view; reopen, escape returns
    press("q")
    wait_until(lambda: PAGE_TITLE not in pane() and "DASHBOARD_P2_PROMPT" in pane(), 20, "q to close page")
    out["q_return_screen"] = pane()
    checks["q_returns_to_session"] = PAGE_TITLE not in pane() and "DASHBOARD_P2_PROMPT" in pane()
    open_dashboard()
    press("Escape")
    wait_until(lambda: PAGE_TITLE not in pane() and "DASHBOARD_P2_PROMPT" in pane(), 20,
               "escape to close page")
    out["escape_return_screen"] = pane()
    checks["escape_returns_to_session"] = PAGE_TITLE not in pane() and "DASHBOARD_P2_PROMPT" in pane()

    # 8. opening and closing the page appended nothing (fixture appends are accounted for)
    out["log_lines_after_fixtures"] = lines_after_fixtures
    out["log_lines_after_close"] = line_count(log)
    checks["log_line_count_unchanged"] = (
        lines_before is not None
        and lines_after_fixtures == lines_before + 2
        and line_count(log) == lines_after_fixtures
    )

    # 9. missing log and unreadable log, each in a launch with XDG_STATE_HOME relocated
    missing_state = ws.root / "state-missing"
    (missing_state / "opencode").mkdir(parents=True, exist_ok=True)
    launch(ws, [], state=missing_state)
    wait_until(lambda: "Ask anything" in pane(), 60, "TUI start (missing log)")
    # the plugin creates the log at startup; remove it so the page sees a genuinely missing file
    (missing_state / "opencode" / "modeltier.log").unlink(missing_ok=True)
    open_dashboard()
    wait_until(lambda: EMPTY_TEXT in pane(), 30, "empty state")
    out["missing_log_screen"] = pane()
    block = page_block(pane()) or []
    checks["missing_log_empty_state"] = EMPTY_TEXT in pane() and not any(ROW.match(b) for b in block)

    dir_state = ws.root / "state-dir"
    (dir_state / "opencode" / "modeltier.log").mkdir(parents=True, exist_ok=True)
    launch(ws, [], state=dir_state)
    wait_until(lambda: "Ask anything" in pane(), 60, "TUI start (log is a directory)")
    open_dashboard()
    wait_until(lambda: UNAVAILABLE_TEXT in pane(), 30, "unavailable state")
    out["log_directory_screen"] = pane()
    checks["log_directory_unavailable"] = UNAVAILABLE_TEXT in pane()

    checks["host_version_recorded"] = out.get("host_version") == EXPECTED_VERSION
    out["log_tail"] = log.read_text(errors="replace")[-4000:] if log.exists() else None
    return all(checks.values())


def main() -> int:
    stamp = datetime.now().strftime("%Y%m%dT%H%M%S")
    evidence_dir = APPROVED_TEMP_ROOT / "dashboard-page-evidence"
    args = sys.argv[1:]
    out: dict = {"mode": "smoke", "expected_host": EXPECTED_VERSION}
    rc = 2
    ws = None
    fake = None
    evidence = None
    build_root = APPROVED_TEMP_ROOT / f"dashboard-page-build-{stamp}-{secrets.token_hex(2)}"
    try:
        binary = host_binary()  # fails first with no env var: nothing is launched or created
        evidence = approved_path(Path(args[0])) if args else evidence_dir / f"run-{stamp}.json"
        evidence.parent.mkdir(parents=True, exist_ok=True)
        out["host_binary"] = str(binary)
        fake = FakeProvider(MODELS, MODELS)
        fake.behaviors = {"model-a": "rate_limit", "model-b": "ok", "model-c": "ok"}
        fake.start()
        build_root.mkdir(parents=True, exist_ok=True)
        dist, how = resolve_dist(build_root)
        out["dist"] = f"{how}: {dist}"
        ws = make_workspace(fake)
        pin_host(ws, binary)
        out["host_version"] = preflight(ws)
        p2 = install_plugin(ws, dist)
        rc = 0 if smoke(ws, p2, out) else 1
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
            out.setdefault("log_tail", log.read_text(errors="replace")[-4000:] if log.is_file() else None)
            ws.cleanup()
        if fake is not None:
            fake.shutdown()
        if build_root.exists():
            shutil.rmtree(build_root, ignore_errors=True)
        if evidence is not None:
            evidence.write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps(out.get("checks", {}), indent=2))
    if evidence is not None:
        print(f"evidence: {evidence}")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
