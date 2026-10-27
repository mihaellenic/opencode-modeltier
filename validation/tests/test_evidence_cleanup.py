"""Regression for review finding F1: evidence failure must not skip cleanup."""
from __future__ import annotations

import importlib.util
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from validation.harness.guard import APPROVED_TEMP_ROOT


class EvidenceFailure(RuntimeError):
    pass


def _load_gate0():
    path = PROJECT_ROOT / "validation" / "gates" / "gate0_controls.py"
    spec = importlib.util.spec_from_file_location("modeltier_gate0_controls", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _FakeProvider:
    def __init__(self, models, published=None):
        self.models = models
        self.published = published
        self.behaviors = {}
        self.requests = []
        self.url = "http://127.0.0.1:1"
        self.started = False
        self.shutdown_calls = 0

    def start(self):
        self.started = True

    def shutdown(self):
        self.shutdown_calls += 1


class _FakeWorkspace:
    def __init__(self, root):
        self.root = root
        self.plugin_dir = root / "plugin"
        self.env = {}
        self.cleanup_calls = 0

    def cleanup(self):
        self.cleanup_calls += 1


class _FakeWorkspaceFactory:
    @classmethod
    def create(cls, label, models, published=None, config=None):
        return _FakeWorkspace(Path(tempfile.mkdtemp(
            prefix="modeltier-f1-regression-", dir=str(APPROVED_TEMP_ROOT.resolve())
        )))


class EvidenceCleanupTests(unittest.TestCase):
    def test_evidence_failure_still_cleans_workspace_and_shuts_down_provider(self):
        module = _load_gate0()
        workspace = None
        provider = _FakeProvider(module.MODELS, module.MODELS)
        sentinel = EvidenceFailure("injected evidence copy failure")
        work_called = False

        def failing_save_evidence(*args, **kwargs):
            raise sentinel

        def work(fake_workspace, fake_provider, evidence_root):
            nonlocal work_called
            self.assertIs(fake_provider, provider)
            self.assertTrue(evidence_root.is_dir())
            work_called = True
            return [], {"case": "f1-regression"}

        factory = _FakeWorkspaceFactory()
        original_create = factory.create
        out_root = Path(tempfile.mkdtemp(
            prefix="modeltier-f1-out-", dir=str(APPROVED_TEMP_ROOT.resolve())
        ))

        def create(*args, **kwargs):
            nonlocal workspace
            workspace = original_create(*args, **kwargs)
            return workspace

        factory.create = create
        try:
            with mock.patch.object(module, "FakeProvider", lambda *a, **k: provider), \
                 mock.patch.object(module, "Workspace", factory), \
                 mock.patch.object(module, "_save_evidence", failing_save_evidence):
                with self.assertRaises(EvidenceFailure) as caught:
                    module._execute_case(
                        label="f1-regression",
                        run_name="f1-regression",
                        out_path=out_root / "gate0.json",
                        behaviors={},
                        work=work,
                    )
            self.assertIs(caught.exception, sentinel)
            self.assertTrue(work_called)
            self.assertTrue(provider.started)
            self.assertEqual(provider.shutdown_calls, 1)
            self.assertIsNotNone(workspace)
            self.assertEqual(workspace.cleanup_calls, 1)
        finally:
            if workspace is not None:
                shutil.rmtree(workspace.root, ignore_errors=True)
            shutil.rmtree(out_root, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
