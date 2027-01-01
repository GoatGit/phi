import concurrent.futures
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

SCRIPTS = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.name == "posix", "POSIX runtime")
class SessionTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.env = dict(os.environ, HOME=temp.name)
        self.root = self.home / ".local/share/phi"
        self.root.mkdir(parents=True)
        shutil.copy(SCRIPTS / "runtime_jobs.py", self.root)
        self.calls = []
        self.hold = threading.Event()
        self.hold.set()
        self.reason = "stop"
        fixture = self

        class Model(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                assert self.path == "/v1/chat/completions"
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fixture.calls.append(request)
                fixture.hold.wait(8)
                message = dict(role="assistant", content="answer-" + str(len(fixture.calls)))
                data = json.dumps(dict(choices=[dict(message=message, finish_reason=fixture.reason)]))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(data.encode())

        server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.hold.set)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.profile = self.home / ".config/phi/sessions/demo.json"
        self.profile.parent.mkdir(parents=True)
        self.spec = dict(port=server.server_port, model="fixture", turns=[
            dict(job="draft", prompt="private draft"), dict(job="review", prompt="review it")])
        self.profile.write_text(json.dumps(self.spec))
        self.profile.chmod(0o600)
        self.config = self.profile.parent.parent / "jobs.json"
        self.config.write_text(json.dumps({
            name: dict(cwd=temp.name, argv=[sys.executable, "-I", str(SCRIPTS / "runtime_session.py"),
                                          "demo", name]) for name in ("draft", "review")
        }))
        self.config.chmod(0o600)

    def call(self, action, *jobs, key="sample"):
        result = subprocess.run([sys.executable, "-I", str(SCRIPTS / "runtime_flow.py"),
                                 action, key, *jobs], env=self.env, capture_output=True,
                                check=True, timeout=10)
        self.assertNotIn(b"private draft", result.stdout)
        return json.loads(result.stdout)

    def wait(self, status, key="sample"):
        for _ in range(80):
            reply = self.call("status", key=key)
            if reply["status"] == status:
                return reply
            if reply["status"] in ("succeeded", "failed"):
                break
            time.sleep(.06)
        self.fail(reply)

    def test_context_replay_and_isolation(self):
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            list(pool.map(lambda _: self.call("start", "draft", "review"), range(4)))
        done = self.wait("succeeded")
        self.assertEqual(self.call("resume"), done)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.calls[1]["messages"], [
            dict(role="user", content="private draft"), dict(role="assistant", content="answer-1"),
            dict(role="user", content="review it")])
        log = self.root / "jobs" / done["steps"][1]["id"] / "output"
        self.assertEqual(log.read_text().strip(), "answer-2")
        self.call("start", "draft", "review", key="other")
        self.wait("succeeded", "other")
        self.assertEqual(self.calls[2]["messages"], self.calls[0]["messages"])

    def test_interrupted_scheduler_does_not_repeat_model_request(self):
        self.hold.clear()
        self.call("start", "draft", "review")
        self.wait_for_request()
        os.kill(int((self.root / "flows/sample/pid").read_text()), signal.SIGKILL)
        self.wait("interrupted")
        self.hold.set()
        self.call("resume")
        self.wait("succeeded")
        self.assertEqual(len(self.calls), 2)

    def wait_for_request(self):
        for _ in range(100):
            if self.calls:
                return
            time.sleep(.03)
        self.fail("missing request")

    def test_changed_profile_blocks_continuation(self):
        self.hold.clear()
        self.call("start", "draft", "review")
        self.wait_for_request()
        self.profile.write_text(json.dumps(dict(self.spec, model="other")))
        self.hold.set()
        self.wait("failed")
        self.assertEqual(len(self.calls), 1)

    def test_truncated_answer_stops_review(self):
        self.reason = "length"
        self.call("start", "draft", "review")
        self.wait("failed")
        self.assertEqual(len(self.calls), 1)

    def test_reject_unapproved_order_or_public_profile(self):
        self.call("start", "review", "draft")
        self.wait("failed")
        self.profile.chmod(0o644)
        self.call("start", "draft", "review", key="other")
        self.wait("failed", "other")
        self.assertEqual(self.calls, [])

    def test_job_definitions_do_not_expose_prompts(self):
        result = subprocess.run([sys.executable, "-I", str(SCRIPTS / "runtime_session.py"),
                                 "--jobs", "demo"], env=self.env, capture_output=True,
                                check=True, timeout=10)
        self.assertNotIn(b"private draft", result.stdout)
        jobs = json.loads(result.stdout)
        self.assertEqual(set(jobs), {"draft", "review"})
        self.assertEqual(jobs["draft"]["argv"][-2:], ["demo", "draft"])
        self.config.write_bytes(result.stdout)
        self.call("start", "draft", "review")
        self.wait("succeeded")

    def test_ambiguous_request_marker_stops_replay(self):
        self.hold.clear()
        state = self.call("start", "draft", "review")
        self.wait_for_request()
        folder = self.root / "flows/sample"
        second = state["steps"][1]["id"]
        (folder / ("request-" + second)).touch(mode=0o600)
        self.hold.set()
        self.wait("failed")
        self.assertEqual(len(self.calls), 1)
        self.assertEqual((folder / "conversation.json").stat().st_mode & 0o777, 0o600)

    @unittest.skipUnless(os.environ.get("PHI_QA_CHAT_MODEL") and os.environ.get("PHI_QA_CHAT_PORT"),
                         "requires an explicitly selected local chat endpoint")
    def test_local_model_recall(self):
        import secrets
        code = secrets.token_hex(5)
        self.spec.update(port=int(os.environ["PHI_QA_CHAT_PORT"]), model=os.environ["PHI_QA_CHAT_MODEL"])
        self.spec["turns"][0]["prompt"] = f"Remember this reference code: {code}. Reply only OK."
        self.spec["turns"][1]["prompt"] = "Repeat the reference code from my previous message. Only the code."
        self.profile.write_text(json.dumps(self.spec))
        self.call("start", "draft", "review")
        deadline = time.monotonic() + 320
        while time.monotonic() < deadline:
            state = self.call("status")
            if state["status"] != "running":
                break
            time.sleep(.5)
        else:
            self.call("cancel")
            self.fail("local inference timed out")
        self.assertEqual(state["status"], "succeeded")
        output = self.root / "jobs" / state["steps"][1]["id"] / "output"
        self.assertTrue(output.read_text().strip() == code, "model did not recall the reference code")
        self.assertEqual(self.call("resume"), state)
