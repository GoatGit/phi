import base64
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


@unittest.skipUnless(os.name == "posix", "worker requires a POSIX host")
class RuntimeJobsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = dict(os.environ, HOME=temp.name)
        self.script = Path(__file__).resolve().parents[1] / "runtime_jobs.py"
        self.cfg = self.root / ".config/phi/jobs.json"
        self.cfg.parent.mkdir(parents=True)
        self.cfg.write_text(json.dumps({
            job: dict(cwd=temp.name, argv=[sys.executable, "-c", source])
            for job, source in {
                "demo": "open('counter','a').write('x');print('a'*40000)",
                "slow": "import time;print('started',flush=True);time.sleep(10)",
                "fail": "raise SystemExit(4)",
            }.items()
        }))
        self.cfg.chmod(0o600)

    def call(self, *args, ok=True):
        result = subprocess.run([sys.executable, str(self.script), *args], env=self.env,
                                capture_output=True, timeout=10)
        if ok:
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)
        self.assertNotEqual(result.returncode, 0)

    def wait(self, job, expected):
        for _ in range(60):
            result = self.call("status", job, "case")
            if result["status"] == expected:
                return result
            time.sleep(0.05)
        self.fail(result["status"])

    def test_catalog_lists_only_names_and_does_not_run_jobs(self):
        self.assertEqual(self.call("catalog"), {"version": 1, "jobs": ["demo", "fail", "slow"]})
        self.assertFalse((self.root / "counter").exists())
        self.call("catalog", "demo", ok=False)
        self.cfg.chmod(0o644)
        self.call("catalog", ok=False)

    def test_disconnect_replay_and_resume(self):
        with concurrent.futures.ThreadPoolExecutor(5) as pool:
            list(pool.map(lambda _: self.call("start", "demo", "case"), range(10)))
        first = self.wait("demo", "succeeded")
        self.assertTrue(first["more"])
        second = self.call("status", "demo", "case", "--cursor", str(first["nextCursor"]))
        self.assertEqual(b"".join(base64.b64decode(r["outputBase64"]) for r in (first, second)),
                         b"a" * 40000 + b"\n")
        self.assertFalse(second["more"])
        self.assertEqual((self.root / "counter").read_text(), "x")
        self.call("start", "slow", "case", ok=False)
        self.call("status", "demo", "case", "--cursor", "40002", ok=False)

    def test_cancel_active_job(self):
        self.call("start", "slow", "case")
        self.wait("slow", "running")
        self.assertTrue(self.call("cancel", "slow", "case")["cancelRequested"])
        self.wait("slow", "cancelled")
        self.assertEqual(self.call("start", "slow", "case")["status"], "cancelled")

    def test_failure_and_validation(self):
        self.call("start", "demo", "../bad", ok=False)
        self.call("start", "unknown", "case", ok=False)
        self.call("start", "fail", "case")
        self.assertEqual(self.wait("fail", "failed")["exitCode"], 4)
        self.cfg.chmod(0o644)
        self.call("start", "demo", "case2", ok=False)
