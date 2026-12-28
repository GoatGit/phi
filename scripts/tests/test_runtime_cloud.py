import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

if os.name == "posix":
    from scripts import runtime_cloud as cloud


@unittest.skipUnless(os.name == "posix", "SSH host requires POSIX")
class CloudTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        (home / ".phi").mkdir()
        self.db = sqlite3.connect(home / ".phi/phi.db")
        self.addCleanup(self.db.close)
        self.db.executescript("""CREATE TABLE gateway_catalog(payload TEXT);
            CREATE TABLE gateway_supplier_secrets(supplier_id TEXT, api_key TEXT, auth_field TEXT);
            INSERT INTO gateway_supplier_secrets VALUES ('a','hidden-credential','ANTHROPIC_AUTH_TOKEN');""")
        self.model = "deepseek-v4.1-flash-1214"
        self.supplier = dict(id="a", name="阿里云", endpoint=dict(baseUrl=cloud.BASE, protocol="anthropic"),
                             models=[self.model, "auto", "unknown"])
        self.catalog()
        self.start = dict(action="send", id="a"*32, model=self.model, turn=1, prompt="hello")
        self.calls = []
        self.real_infer = cloud.infer
        for item in [patch.object(Path, "home", return_value=home),
                     patch.object(cloud, "infer", self.infer),
                     patch.object(cloud, "detach", lambda folder, state, lease: cloud.finish(folder, state))]:
            item.start()
            self.addCleanup(item.stop)

    def catalog(self):
        self.db.execute("delete from gateway_catalog")
        self.db.execute("insert into gateway_catalog values (?)", (json.dumps(dict(suppliers=[self.supplier])),))
        self.db.commit()

    def infer(self, model, messages, supplier):
        self.calls.append(list(messages))
        return "answer", {"input": 3, "output": 2, "total": 5}

    def status(self):
        return cloud.serve(dict(action="status", id=self.start["id"]))

    def test_pinned_catalog_and_context(self):
        self.assertEqual(cloud.serve({"action":"catalog"})["models"], [self.model])
        cloud.serve(self.start)
        self.assertEqual(self.status()["answer"], "answer")
        cloud.serve(self.start)
        cloud.serve(dict(self.start, turn=2, prompt="next"))
        self.assertEqual(len(self.calls), 2)
        self.assertEqual([m["content"] for m in self.calls[1]], ["hello","answer","next"])
        self.assertEqual(self.status()["usage"], {"input":6,"output":4,"total":10})
        self.assertNotIn("hidden-credential", json.dumps(self.status()))

    def test_invalid_or_unapproved_route_fails_closed(self):
        for change in [dict(model="auto"), dict(turn=2), dict(id="../x"), dict(prompt=" "), dict(url="x")]:
            with self.assertRaises(ValueError):
                cloud.serve(dict(self.start, **change))
        self.supplier["endpoint"]["baseUrl"] = cloud.BASE + ".invalid"
        self.catalog()
        with self.assertRaises(ValueError):
            cloud.serve(self.start)
        self.assertEqual(self.calls, [])

    def test_lost_reply_cannot_charge_twice(self):
        with patch.object(cloud,"infer",side_effect=TimeoutError()) as send:
            cloud.serve(self.start)
            self.assertEqual(self.status()["status"],"failed")
            cloud.serve(self.start)
            self.assertEqual(send.call_count, 1)
        with self.assertRaises(ValueError):
            cloud.serve(dict(self.start,prompt="changed"))

    def test_orphan_is_not_restarted(self):
        with patch.object(cloud,"detach"):
            cloud.serve(self.start)
        self.assertEqual(self.status()["status"], "interrupted")
        cloud.serve(self.start)
        self.assertFalse(self.calls)

    def test_unknown_usage_is_not_zero(self):
        with patch.object(cloud,"infer",return_value=("answer",None)):
            cloud.serve(self.start)
        self.assertIsNone(self.status()["usage"])

    def test_detached_worker_keeps_the_lease_and_exits(self):
        import subprocess
        import sys
        import time
        source = Path(cloud.__file__).read_bytes()
        # Substitute only the inference call in the isolated worker.
        worker = source + b"\nimport time\ndef infer(*args):\n time.sleep(.3)\n return 'answer',None\n"
        def remote(request):
            code = source + ("\nWORKER_SOURCE=" + repr(worker) +
                "\nos.umask(0o077)\nprint(json.dumps(serve(" + repr(request) + ")))\n").encode()
            return json.loads(subprocess.check_output([sys.executable, "-I", "-"], input=code,
                              env=dict(os.environ, HOME=str(Path.home())), timeout=10))
        self.assertEqual(remote(self.start)["status"], "running")
        for _ in range(40):
            state = remote(dict(action="status", id=self.start["id"]))
            if state["status"] != "running":
                break
            time.sleep(.05)
        self.assertEqual(state["status"], "succeeded")
        self.assertEqual(state["answer"], "answer")

    def test_provider_is_pinned_and_rejects_mismatched_or_truncated_output(self):
        with patch.object(cloud.http.client, "HTTPSConnection") as connect:
            client = connect.return_value
            response = client.getresponse.return_value
            response.status = 200
            choice = dict(finish_reason="stop", message=dict(role="assistant", content="done"))
            payload = dict(model=self.model, choices=[choice],
                           usage=dict(prompt_tokens=7, completion_tokens=4, total_tokens=11))
            response.read.return_value = json.dumps(payload).encode()
            answer, usage = self.real_infer(self.model, [], "a")
            self.assertEqual((answer, usage["total"]), ("done", 11))
            connect.assert_called_once_with("token-plan.maas.qianwenaiapi.com", timeout=120)
            method, path, body, headers = client.request.call_args.args
            self.assertEqual((method, path), ("POST", "/compatible-mode/v1/chat/completions"))
            self.assertEqual(json.loads(body)["model"], self.model)
            self.assertNotIn(b"hidden-credential", body)
            self.assertEqual(headers["Authorization"], "Bearer hidden-credential")
            for changed in (dict(payload, model="other"),
                            dict(payload, choices=[dict(choice, finish_reason="length")])):
                response.read.return_value = json.dumps(changed).encode()
                with self.assertRaises(ValueError):
                    self.real_infer(self.model, [], "a")
            response.status = 302
            with self.assertRaises(ValueError):
                self.real_infer(self.model, [], "a")
            self.assertEqual(client.request.call_count, 4)
            self.assertEqual(client.close.call_count, 4)

    def proposal(self):
        self.file = Path.home() / "price.py"
        self.file.write_text("total = 1\n")
        self.cfg = Path.home() / ".config/phi/code-targets.json"
        self.cfg.parent.mkdir(parents=True)
        import sys
        verify = [sys.executable, "-I", "-c",
                  "import sys;sys.exit(sys.stdin.read().strip() != 'total = 2')"]
        self.cfg.write_text(json.dumps({"price": dict(file=str(self.file), check=verify)}))
        self.cfg.chmod(0o600)
        return dict(self.start, action="propose", target="price")

    def review(self, answer):
        req = self.proposal()
        with patch.object(cloud, "infer", return_value=(answer, None)) as model:
            cloud.serve(req)
            cloud.serve(req)
            self.assertEqual(model.call_count, 1)
        self.assertEqual(self.file.read_text(), "total = 1\n")
        return dict(id=req["id"], action="apply", digest=self.status()["review"]["digest"])

    def test_review_requires_confirmation_and_supports_undo(self):
        req = self.review("total = 2\n")
        self.assertIn("+total = 2", self.status()["answer"])
        with self.assertRaises(ValueError):
            cloud.serve(dict(req, digest="0"*64))
        self.assertTrue(cloud.serve(req)["review"]["applied"])
        self.assertEqual(self.file.read_text(), "total = 2\n")
        self.assertTrue(cloud.serve(req)["review"]["applied"])
        self.assertFalse(cloud.serve(dict(req, action="undo"))["review"]["applied"])
        self.assertEqual(self.file.read_text(), "total = 1\n")

    def test_review_rejects_external_changes(self):
        req = self.review("total = 2\n")
        self.file.write_text("total = 3\n")
        with self.assertRaises(ValueError):
            cloud.serve(req)
        self.assertEqual(self.file.read_text(), "total = 3\n")

    def test_review_rejects_failed_validation(self):
        req = self.review("total = 9\n")
        self.assertFalse(self.status()["review"]["passed"])
        with self.assertRaises(ValueError):
            cloud.serve(req)
        self.assertEqual(self.file.read_text(), "total = 1\n")

    def test_review_refuses_unapproved_targets_and_links(self):
        req = self.proposal()
        with self.assertRaises(ValueError):
            cloud.serve(dict(req,target="../price"))
        self.file.unlink()
        self.file.symlink_to(self.cfg)
        with self.assertRaises(ValueError):
            cloud.serve(req)
        self.assertFalse(self.calls)

    def test_undo_preserves_later_edits_and_prevents_late_apply(self):
        req = self.review("total = 2\n")
        cloud.serve(req)
        self.file.write_text("total = 5\n")
        undo = dict(req, action="undo")
        with self.assertRaises(ValueError):
            cloud.serve(undo)
        self.assertEqual(self.file.read_text(), "total = 5\n")
        self.file.write_text("total = 2\n")
        cloud.serve(undo)
        self.assertTrue(cloud.serve(undo)["review"]["reverted"])
        with self.assertRaises(ValueError):
            cloud.serve(req)
        self.assertEqual(self.file.read_text(), "total = 1\n")

    def test_changed_checker_rejects_apply(self):
        req = self.review("total = 2\n")
        data = json.loads(self.cfg.read_bytes())
        data["price"]["check"] = ["/usr/bin/true"]
        self.cfg.write_text(json.dumps(data))
        with self.assertRaises(ValueError):
            cloud.serve(req)
        self.assertEqual(self.file.read_text(), "total = 1\n")

    def test_refuse_hidden_direction_changes(self):
        req = self.proposal()
        with patch.object(cloud,"infer",return_value=("total = 2 # \u202e", None)):
            cloud.serve(req)
        self.assertEqual(self.status()["status"], "failed")
