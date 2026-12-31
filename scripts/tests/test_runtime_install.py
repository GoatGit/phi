import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.name == "posix", "POSIX runtime")
class RuntimeInstallTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.config = self.home / ".config/phi/jobs.json"
        self.runtime = self.home / ".local/share/phi/runtime_jobs.py"

    def install(self, upgrade=False, previous=None, rollback=False):
        source = (SCRIPTS / "runtime_install.py").read_text()
        if previous is not None:
            source += "\nPREVIOUS_RUNTIME = hashlib.sha256(" + repr(previous) + ").hexdigest()"
        source += "\ninstall(" + repr((SCRIPTS / "runtime_jobs.py").read_bytes()) + ", " + repr(upgrade) + ", " + repr(rollback) + ")\n"
        result = subprocess.run([sys.executable, "-I", "-"], env=dict(os.environ, HOME=str(self.home)),
                                input=source, capture_output=True, timeout=10, text=True, check=True)
        return json.loads(result.stdout)

    def test_parallel_install_is_idempotent(self):
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            replies = list(pool.map(lambda _: self.install(), range(4)))
        self.assertEqual(sum(r["installed"] for r in replies), 1)
        self.assertEqual(sum(r["configured"] for r in replies), 1)
        self.assertEqual(self.runtime.read_bytes(), (SCRIPTS / "runtime_jobs.py").read_bytes())
        self.assertEqual(list(json.loads(self.config.read_text())), ["self-check"])
        for path in (self.config, self.runtime):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_preserves_config_and_rejects_different_runtime(self):
        self.config.parent.mkdir(parents=True)
        self.config.write_text("{}")
        self.config.chmod(0o600)
        self.assertFalse(self.install()["configured"])
        self.assertEqual(self.config.read_text(), "{}")
        self.runtime.write_text("custom")
        self.assertEqual(self.install(), {"error": "runtime-conflict"})
        self.assertEqual(self.runtime.read_text(), "custom")

    def test_upgrade_verifies_bundle_and_preserves_backup_and_config(self):
        self.install()
        self.config.write_text("{}")
        self.runtime.write_bytes(b"custom")
        self.assertEqual(self.install(upgrade=True), {"error": "runtime-conflict"})
        self.assertEqual(self.runtime.read_bytes(), b"custom")
        previous = b"old version"
        self.runtime.write_bytes(previous)
        self.assertTrue(self.install(upgrade=True, previous=previous)["installed"])
        self.assertEqual(self.runtime.read_bytes(), (SCRIPTS / "runtime_jobs.py").read_bytes())
        self.assertEqual(next(self.runtime.parent.glob("*.bak")).read_bytes(), previous)
        self.assertEqual(self.config.read_text(), "{}")
        self.assertFalse(self.install(upgrade=True)["installed"])

    def test_refuses_symlinked_install_path(self):
        target = self.home / "other"
        target.mkdir()
        (self.home / ".local").symlink_to(target)
        self.assertEqual(self.install(), {"error": "unsafe-path"})
        self.assertEqual(list(target.iterdir()), [])
        self.assertFalse(self.config.exists())

    def test_rollback_requires_both_known_versions(self):
        old = b"print('previous')"
        self.install()
        self.config.write_text("{}")
        self.runtime.write_bytes(old)
        self.install(True, old)
        backup = next(self.runtime.parent.glob("*.bak"))
        new = self.runtime.read_bytes()
        backup.write_bytes(b"changed")
        self.assertIn("error", self.install(False, old, True))
        self.assertEqual(self.runtime.read_bytes(), new)
        backup.write_bytes(old)
        self.runtime.write_bytes(b"custom")
        self.assertIn("error", self.install(False, old, True))
        self.assertEqual(self.runtime.read_bytes(), b"custom")
        self.runtime.write_bytes(new)
        self.assertTrue(self.install(False, old, True)["installed"])
        self.assertEqual(self.runtime.read_bytes(), old)
        self.assertEqual(self.config.read_text(), "{}")
        self.assertFalse(self.install(False, old, True)["installed"])
