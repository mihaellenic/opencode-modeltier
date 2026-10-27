"""Failing-first tests for the ModelTier validation guard and workspace cleanup."""
from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.guard import assert_isolated, find_processes_for_root
from validation.harness.workspace import Workspace


class GuardTests(unittest.TestCase):
    def test_home_outside_root_is_rejected(self) -> None:
        workspace = Workspace.create("guard-home", ["model-a"])
        try:
            env = dict(workspace.env)
            env["HOME"] = str(workspace.root.parent / "escaped-home")
            with self.assertRaises(AssertionError):
                assert_isolated(env, workspace.root)
        finally:
            workspace.cleanup()

    def test_database_outside_root_is_rejected(self) -> None:
        workspace = Workspace.create("guard-db", ["model-a"])
        try:
            env = dict(workspace.env)
            env["OPENCODE_DB"] = str(workspace.root.parent / "escaped.db")
            with self.assertRaises(AssertionError):
                assert_isolated(env, workspace.root)
        finally:
            workspace.cleanup()

    def test_second_provider_policy_is_rejected(self) -> None:
        workspace = Workspace.create("guard-provider", ["model-a"])
        try:
            env = dict(workspace.env)
            config = json.loads(env["OPENCODE_CONFIG_CONTENT"])
            config["policies"].append(
                {"action": "provider.use", "resource": "other", "effect": "allow"}
            )
            env["OPENCODE_CONFIG_CONTENT"] = json.dumps(config)
            with self.assertRaises(AssertionError):
                assert_isolated(env, workspace.root)
        finally:
            workspace.cleanup()

    def test_cleanup_timeout_leaves_no_marked_child(self) -> None:
        workspace = Workspace.create("guard-cleanup", ["model-a"])
        child = subprocess.Popen(
            ["/bin/sh", "-c", f"while :; do sleep 1; done # {workspace.root}"],
            start_new_session=True,
        )
        try:
            self.assertIsNone(child.poll())
            workspace.cleanup(process_timeout=0.5)
            child.wait(timeout=2)
            self.assertIsNotNone(child.poll())
            self.assertEqual(find_processes_for_root(workspace.root), [])
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


if __name__ == "__main__":
    unittest.main()
