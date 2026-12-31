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

    def test_closed_output_does_not_disable_supervision(self):
        source = ("import os,time;print('ready',flush=True);os.close(1);os.close(2);"
                  "time.sleep(2);open('late','w').close()")
        self.cfg.write_text(json.dumps({
            job: dict(cwd=str(self.root), argv=[sys.executable, "-c", source], timeout=limit)
            for job, limit in [("expired", 1), ("stopped", 10)]
        }))
        self.call("start", "stopped", "case")
        for _ in range(40):
            state = self.call("status", "stopped", "case")
            if state["nextCursor"]:
                break
            time.sleep(0.02)
        self.assertEqual(state["status"], "running")
        self.assertEqual(state["nextCursor"], 6)
        self.call("cancel", "stopped", "case")
        self.wait("stopped", "cancelled")
        self.call("start", "expired", "second")
        time.sleep(1.3)
        self.assertEqual(self.call("status", "expired", "second")["status"], "limit")
        time.sleep(1.2)
        self.assertFalse((self.root / "late").exists())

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

    def test_rejects_ambiguous_execution_directory(self):
        command = [sys.executable, "-c", "pass"]
        for extra in (dict(worktreeArgv=command), dict(isolate=True)):
            spec = dict(cwd=str(self.root), argv=command, **extra)
            self.cfg.write_text(json.dumps({"agent": spec}))
            self.call("start", "agent", "case", ok=False)

    def test_isolated_agent_keeps_original_and_replays_same_checkout(self):
        repo = self.root / "project"
        repo.mkdir()
        def git(*args):
            return subprocess.check_output(["git","-c","user.name=Test","-c","user.email=test@localhost",*args],cwd=repo,text=True).strip()
        git("init","-q")
        (repo/"code.py").write_text("original")
        git("add",".")
        git("commit","-qm","initial")
        base=git("rev-parse","HEAD")
        (repo/"code.py").write_text("unsaved")
        self.cfg.write_text(json.dumps({"agent":dict(cwd=str(repo),worktreeArgv=[sys.executable,"-I","-c","open('code.py','a').write('!')"])}))
        self.call("start","agent","case")
        reply=self.wait("agent","succeeded")
        self.assertEqual(reply["base"],base)
        self.assertEqual(reply["branch"],"phi/job-case")
        self.assertEqual((repo/"code.py").read_text(),"unsaved")
        self.assertEqual(self.call("start","agent","case")["branch"],reply["branch"])
        tree=self.root/".local/share/phi/jobs/case/checkout"
        self.assertEqual((tree/"code.py").read_text(),"original!")
        self.assertEqual(git("rev-parse","HEAD"),base)
