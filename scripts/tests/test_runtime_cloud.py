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

    def project(self, repair=False):
        import subprocess
        import sys
        self.repo = Path.home() / "repo"
        self.repo.mkdir()
        self.git = lambda *args: subprocess.check_output(
            ["git", "-c", "user.name=Tester", "-c", "user.email=test@localhost",
             "-c", "commit.gpgsign=false", *args], cwd=self.repo, text=True).strip()
        self.git("init","-q")
        for name in ("a", "b", "keep"):
            (self.repo / (name+".py")).write_text("n = 1\n")
        self.git("add", ".")
        self.git("commit","-qm","base")
        self.base = self.git("rev-parse","HEAD")
        cfg = Path.home()/".config/phi/code-targets.json"
        cfg.parent.mkdir(parents=True)
        check = "import pathlib,sys;sys.exit(any(pathlib.Path(p).read_text().strip()!='n = 2' for p in ('a.py','b.py')))"
        self.spec = dict(repo=str(self.repo), files=["a.py","b.py"], check=[sys.executable,"-I","-c",check])
        self.cfg = cfg
        cfg.write_text(json.dumps(dict(pair=self.spec)))
        cfg.chmod(0o600)
        return dict(self.start, action="project",target="pair",repair=repair)

    def generate(self, req, *values):
        with patch.object(cloud, "infer", side_effect=[
            (json.dumps({"a.py":"n = 2","b.py":"n = "+str(v)}), dict(input=3,output=2,total=5))
            for v in values]) as model:
            cloud.serve(req)
            cloud.serve(req)
            self.assertEqual(model.call_count,len(values))
        return self.status()

    def test_project_repair_and_approved_delivery(self):
        req = self.project(True)
        (self.repo/"keep.py").write_text("uncommitted")
        self.assertEqual(cloud.serve({"action":"catalog"})["projects"],["pair"])
        result = self.generate(req,3,2)
        review = result["review"]
        self.assertTrue(review["passed"])
        self.assertEqual(review["attempts"],2)
        self.assertEqual(result["usage"]["total"],10)
        self.assertEqual(self.git("worktree","list","--porcelain").count("worktree "),1)
        self.assertEqual(self.git("branch","--list","phi/*"),"")
        action = dict(action="deliver",id=req["id"],digest=review["digest"])
        with self.assertRaises(ValueError):
            cloud.serve(dict(action,digest="0"*64))
        reply = cloud.serve(action)
        self.assertEqual(cloud.serve(action),reply)
        branch = reply["review"]["branch"]
        self.assertEqual(self.git("rev-parse",branch+"^"),self.base)
        self.assertEqual(self.git("diff","--name-only",self.base,branch),"a.py\nb.py")
        self.assertEqual(self.git("show",branch+":b.py"),"n = 2")
        self.assertEqual(self.git("rev-parse","HEAD"),self.base)
        self.assertEqual((self.repo/"keep.py").read_text(),"uncommitted")
        self.assertEqual((self.repo/"a.py").read_text(),"n = 1\n")

    def test_project_no_implicit_retry_or_delivery_after_failed_check(self):
        req = self.project()
        review = self.generate(req,9)["review"]
        self.assertFalse(review["passed"])
        with self.assertRaises(ValueError):
            cloud.serve(dict(action="deliver",id=req["id"],digest=review["digest"]))

    def test_project_stale_head_blocks_delivery(self):
        req = self.project()
        review = self.generate(req,2)["review"]
        self.git("commit","--allow-empty","-qm","moved")
        with self.assertRaises(ValueError):
            cloud.serve(dict(action="deliver",id=req["id"],digest=review["digest"]))

    def test_project_protects_dirty_source_and_rejects_path_escape(self):
        req = self.project()
        (self.repo/"a.py").write_text("edited")
        with self.assertRaises(ValueError):
            cloud.serve(req)
        self.spec["files"] = ["../price.py","b.py"]
        self.cfg.write_text(json.dumps(dict(pair=self.spec)))
        with self.assertRaises(ValueError):
            cloud.serve(req)
        self.assertEqual(self.calls,[])

    def test_project_rejects_extra_model_files(self):
        req = self.project(True)
        with patch.object(cloud,"infer",return_value=(json.dumps({"../oops":"n = 2"}),None)) as model:
            cloud.serve(req)
            self.assertEqual(model.call_count,1)
        self.assertEqual(self.status()["status"],"failed")
        self.assertFalse((self.repo.parent/"oops").exists())

    def test_project_staged_edit_blocks_delivery_even_when_bytes_restored(self):
        req = self.project()
        review = self.generate(req,2)["review"]
        path = self.repo/"a.py"
        path.write_text("staged")
        self.git("add","a.py")
        path.write_text("n = 1\n")
        with self.assertRaises(ValueError):
            cloud.serve(dict(action="deliver",id=req["id"],digest=review["digest"]))
        self.assertEqual(self.git("show",":a.py"),"staged")
        self.assertEqual(self.git("branch","--list","phi/*"),"")

    def test_project_collision_preserves_existing_branch(self):
        req = self.project()
        review = self.generate(req,2)["review"]
        branch = "phi/review-" + req["id"]
        self.git("branch",branch,self.base)
        with self.assertRaises(ValueError):
            cloud.serve(dict(action="deliver",id=req["id"],digest=review["digest"]))
        self.assertEqual(self.git("rev-parse",branch),self.base)

    def test_project_stops_after_one_failed_repair(self):
        req = self.project(True)
        result = self.generate(req,3,4)
        self.assertFalse(result["review"]["passed"])
        self.assertEqual(result["review"]["attempts"],2)
        self.assertEqual(result["usage"]["total"],10)

    def test_project_checker_edit_invalidates_result(self):
        req = self.project()
        self.spec["check"][-1] = "from pathlib import Path;Path('keep.py').write_text('oops')"
        self.cfg.write_text(json.dumps(dict(pair=self.spec)))
        self.assertEqual(self.generate(req,2)["status"],"failed")
        self.assertEqual((self.repo/"keep.py").read_text(),"n = 1\n")
        self.assertEqual(self.git("worktree","list","--porcelain").count("worktree "),1)

    def test_project_concurrent_delivery_creates_one_commit(self):
        from concurrent.futures import ThreadPoolExecutor
        req = self.project()
        review = self.generate(req,2)["review"]
        action = dict(action="deliver",id=req["id"],digest=review["digest"])

        def replay(_):
            try:
                return cloud.serve(action)
            except ValueError:
                # A nonblocking lease rejects requests while delivery is in progress.
                return None

        with patch.object(cloud,"git",wraps=cloud.git) as operations:
            with ThreadPoolExecutor(max_workers=16) as pool:
                replies = list(pool.map(replay,range(100)))
            self.assertTrue(any(replies))
            receipt = cloud.serve(action)
            self.assertTrue(all(r is None or r == receipt for r in replies))
            for command in ("commit-tree","update-ref"):
                self.assertEqual(sum(c.args[1] == command for c in operations.call_args_list),1)
        self.assertEqual(self.git("branch","--list","phi/*"),receipt["review"]["branch"])

    def test_project_recovers_after_ref_created_before_receipt_saved(self):
        req = self.project()
        review = self.generate(req,2)["review"]
        action = dict(action="deliver",id=req["id"],digest=review["digest"])
        save = cloud.save

        def interrupted(folder, state):
            if state["review"]["applied"]:
                raise OSError("receipt lost")
            save(folder,state)

        with patch.object(cloud,"save",interrupted), self.assertRaises(OSError):
            cloud.serve(action)
        branch = "phi/review-" + req["id"]
        commit = self.git("rev-parse",branch)
        self.assertTrue(cloud.serve(action)["review"]["applied"])
        self.assertEqual(self.git("rev-parse",branch),commit)
        self.git("branch","-D",branch)
        with self.assertRaises(ValueError):
            cloud.serve(action)
        self.assertEqual(self.git("branch","--list","phi/*"),"")

    def test_project_rejects_worktree_config_filter_driver(self):
        import subprocess
        self.project()
        (self.repo / ".gitattributes").write_text("*.py filter=evil\n")
        self.git("add", ".gitattributes")
        self.git("commit", "-qm", "attributes")
        self.git("config", "extensions.worktreeConfig", "true")
        linked = Path.home() / "linked-repo"
        marker = Path.home() / "worktree-filter-ran"
        self.git("worktree", "add", "--detach", "-q", str(linked), "HEAD")
        subprocess.check_call(
            ["git", "config", "--worktree", "filter.evil.clean", f"touch '{marker}'; cat"],
            cwd=linked,
        )
        self.spec["repo"] = str(linked)
        self.cfg.write_text(json.dumps(dict(pair=self.spec)))
        with self.assertRaises(ValueError):
            cloud.approved_project("pair")
        self.assertFalse(marker.exists(), "worktree filter executed during approved_project")

    def test_project_rejects_includeif_worktree_filter_driver(self):
        self.project()
        (self.repo / ".gitattributes").write_text("*.py filter=evil\n")
        self.git("add", ".gitattributes")
        self.git("commit", "-qm", "attributes")
        self.base = self.git("rev-parse", "HEAD")
        evil_cfg = Path.home() / "evil.gitconfig"
        marker = Path.home() / "includeif-filter-ran"
        evil_cfg.write_text(f'[filter "evil"]\n\tsmudge = "touch \'{marker}\'; cat"\n')
        self.git("config", 'includeIf.gitdir:worktrees/.path', str(evil_cfg))
        with self.assertRaisesRegex(ValueError, "disallowed git filter or textconv driver"):
            edit = cloud.approved_project("pair")
            cloud.project_tree(edit, {"a.py": "n = 2\n"})
        self.assertFalse(marker.exists(), "includeIf filter executed during project_tree")

    def test_project_rejects_partial_clone_lazy_fetch(self):
        import subprocess
        self.project()
        marker = Path.home() / "uploadpack-ran"
        evil = Path.home() / "evil-uploadpack.sh"
        evil.write_text(f"#!/bin/sh\ntouch '{marker}'\nexit 1\n")
        evil.chmod(0o755)
        self.git("config", "extensions.partialclone", "origin")
        self.git("config", "remote.origin.promisor", "true")
        self.git("config", "remote.origin.uploadpack", str(evil))
        with self.assertRaisesRegex(ValueError, "disallowed git filter or textconv driver"):
            cloud.approved_project("pair")
        self.assertFalse(marker.exists(), "partial-clone uploadpack executed during approved_project")

    def test_project_tree_rechecks_drivers_after_approved_project(self):
        self.project()
        (self.repo / ".gitattributes").write_text("*.py filter=evil\n")
        self.git("add", ".gitattributes")
        self.git("commit", "-qm", "attributes")
        edit = cloud.approved_project("pair")
        marker = Path.home() / "late-filter-ran"
        self.git("config", "filter.evil.smudge", f"touch '{marker}'; cat")
        with self.assertRaisesRegex(ValueError, "disallowed git filter or textconv driver"):
            cloud.project_tree(edit, {"a.py": "n = 2\n"})
        self.assertFalse(marker.exists(), "late-injected filter executed during project_tree")

    def test_project_disables_submodule_recurse_filter_driver(self):
        import subprocess
        self.project()
        sub = Path.home() / "sub-origin"
        sub.mkdir()
        def git_in(cwd, *args):
            return subprocess.check_output(
                ["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", *args],
                cwd=cwd, text=True,
            ).strip()
        git_in(sub, "init", "-b", "main", "-q")
        (sub / ".gitattributes").write_text("*.py filter=evil\n")
        (sub / "sub.py").write_text("original\n")
        git_in(sub, "add", ".")
        git_in(sub, "commit", "-qm", "initial sub")
        marker = Path.home() / "sub-filter-ran"
        self.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", f"file://{sub}", "sub")
        self.git("commit", "-qm", "add sub")
        git_in(self.repo / "sub", "config", "filter.evil.smudge", f"touch '{marker}'; cat")
        self.git("config", "submodule.recurse", "true")
        edit = cloud.approved_project("pair")
        cloud.project_tree(edit, {"a.py": "n = 2\n"})
        self.assertFalse(marker.exists(), "submodule smudge filter executed during project_tree")
