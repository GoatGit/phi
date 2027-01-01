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

    def install(self):
        source = (SCRIPTS / "runtime_install.py").read_text()
        source += "\ninstall(" + repr((SCRIPTS / "runtime_jobs.py").read_bytes()) + ")\n"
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

    def test_refuses_symlinked_install_path(self):
        target = self.home / "other"
        target.mkdir()
        (self.home / ".local").symlink_to(target)
        self.assertEqual(self.install(), {"error": "unsafe-path"})
        self.assertEqual(list(target.iterdir()), [])
        self.assertFalse(self.config.exists())
