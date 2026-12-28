import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest


@unittest.skipUnless(os.name == "posix", "host requires POSIX")
class FlowTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        scripts = Path(__file__).resolve().parents[1]
        self.script = scripts / "runtime_flow.py"
        root = self.home / ".local/share/phi"
        root.mkdir(parents=True)
        shutil.copy(scripts / "runtime_jobs.py", root)
        config = self.home / ".config/phi/jobs.json"
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({
            name: dict(cwd=temp.name, argv=[sys.executable, "-c",
                       f"open('seen','a').write('{name} ');print('private');" + body])
            for name, body in {"build": "import time;time.sleep(1.2)",
                               "review": "", "fail": "raise SystemExit(3)"}.items()
        }))
        config.chmod(0o600)
        self.seen = self.home / "seen"

    def call(self, action, *jobs, ok=True):
        result = subprocess.run([sys.executable, "-I", str(self.script), action, "sample", *jobs],
                                env=dict(os.environ, HOME=str(self.home)), capture_output=True, timeout=10)
        if not ok:
            self.assertNotEqual(result.returncode, 0)
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(b"private", result.stdout)
        return json.loads(result.stdout)

    def wait(self, status):
        for _ in range(80):
            state = self.call("status")
            if state["status"] == status:
                return state
            time.sleep(0.05)
        self.fail(state)

    def test_parallel_start_replay_and_conflict(self):
        with concurrent.futures.ThreadPoolExecutor(5) as pool:
            replies = list(pool.map(lambda _: self.call("start", "build", "review"), range(5)))
        self.assertEqual(len({s["steps"][0]["id"] for s in replies}), 1)
        self.call("start", "review", ok=False)
        done = self.wait("succeeded")
        self.assertEqual(self.call("resume"), done)
        self.assertEqual(self.seen.read_text(), "build review ")

    def test_fail_closed(self):
        self.call("start", "review", "unknown", ok=False)
        self.assertFalse(self.seen.exists())
        self.call("start", "fail", "review")
        state = self.wait("failed")
        self.assertEqual(state["steps"][0]["exitCode"], 3)
        self.assertEqual(self.call("resume"), state)
        self.assertEqual(self.seen.read_text(), "fail ")

    def test_cancel_stops_following_stage(self):
        self.call("start", "build", "review")
        self.call("cancel")
        self.wait("cancelled")
        self.assertNotIn("review", self.seen.read_text() if self.seen.exists() else "")

    def test_recover_scheduler_without_restarting_worker(self):
        self.call("start", "build", "review")
        for _ in range(80):
            if self.seen.exists():
                break
            time.sleep(.04)
        self.assertTrue(self.seen.exists())
        folder = self.home / ".local/share/phi/flows/sample"
        os.kill(int((folder / "pid").read_text()), signal.SIGKILL)
        lost = self.wait("interrupted")
        self.call("resume")
        done = self.wait("succeeded")
        self.assertEqual(lost["steps"][0]["id"], done["steps"][0]["id"])
        self.assertEqual(self.seen.read_text(), "build review ")

    def test_cancel_before_start_ack_does_not_launch_anything(self):
        folder = self.home / ".local/share/phi/flows/sample"
        folder.mkdir(parents=True)
        state = dict(version=1, id="sample", status="running",
                     steps=[dict(id="before", job="review", status="dispatching")])
        (folder / "state.json").write_text(json.dumps(state))
        self.call("cancel")
        self.wait("cancelled")
        self.assertFalse(self.seen.exists())

    def test_abandoned_worker_is_never_relaunched(self):
        folder = self.home / ".local/share/phi/flows/sample"
        folder.mkdir(parents=True)
        state = dict(version=1, id="sample", status="running",
                     steps=[dict(id="gone", job="review", status="starting")])
        (folder / "state.json").write_text(json.dumps(state))
        self.call("resume")
        self.wait("failed")
        self.assertFalse(self.seen.exists())

    def test_rejects_invalid_plans_and_symlink(self):
        self.call("start", *["review"] * 17, ok=False)
        self.call("start", "../review", ok=False)
        target = self.home / "elsewhere"
        target.mkdir()
        (self.home / ".local/share/phi/flows").symlink_to(target)
        self.call("start", "review", ok=False)
        self.assertEqual(list(target.iterdir()), [])

    def test_lost_start_receipt_reuses_the_worker(self):
        root = self.home / ".local/share/phi"
        folder = root / "flows/sample"
        folder.mkdir(parents=True)
        state = dict(version=1, id="sample", status="running",
                     steps=[dict(id="bound", job="review", status="dispatching")])
        (folder / "state.json").write_text(json.dumps(state))
        # The start reached the worker, but the scheduler never recorded the reply.
        subprocess.run([sys.executable, "-I", str(root / "runtime_jobs.py"),
                        "start", "review", "bound"], check=True, capture_output=True,
                       env=dict(os.environ, HOME=str(self.home)), timeout=10)
        self.call("resume")
        finished = self.wait("succeeded")
        self.assertEqual(finished["steps"][0]["id"], "bound")
        self.assertEqual(self.seen.read_text(), "review ")
