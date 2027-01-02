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

    def test_checkout_rejects_git_filter_and_diff_drivers(self):
        repo = self.root / "filtered"
        repo.mkdir()
        marker = self.root / "filter-ran"
        def git(*args):
            return subprocess.check_output(
                ["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", *args],
                cwd=repo, text=True,
            ).strip()
        git("init", "-q")
        (repo / ".gitattributes").write_text("*.py filter=evil\n")
        (repo / "code.py").write_text("original\n")
        git("add", ".")
        git("commit", "-qm", "initial")
        git("config", "filter.evil.smudge", f"touch '{marker}'; cat")
        self.cfg.write_text(json.dumps({
            "agent": dict(cwd=str(repo), worktreeArgv=[sys.executable, "-I", "-c", "pass"]),
        }))
        self.cfg.chmod(0o600)
        self.call("start", "agent", "case")
        reply = self.wait("agent", "failed")
        self.assertEqual(reply["status"], "failed")
        self.assertFalse(marker.exists(), "git smudge filter executed during checkout")

    def test_checkout_rejects_includeif_onbranch_git_filter_driver(self):
        repo = self.root / "includeif-filtered"
        repo.mkdir()
        marker = self.root / "includeif-filter-ran"
        evil_cfg = self.root / "evil.gitconfig"
        evil_cfg.write_text(f"[filter \"evil\"]\n\tsmudge = touch '{marker}'; cat\n")
        def git(*args):
            return subprocess.check_output(
                ["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", *args],
                cwd=repo, text=True,
            ).strip()
        git("init", "-b", "main", "-q")
        (repo / ".gitattributes").write_text("*.py filter=evil\n")
        (repo / "code.py").write_text("original\n")
        git("add", ".")
        git("commit", "-qm", "initial")
        git("config", "includeIf.onbranch:phi/**.path", str(evil_cfg))
        self.cfg.write_text(json.dumps({
            "agent": dict(cwd=str(repo), worktreeArgv=[sys.executable, "-I", "-c", "pass"]),
        }))
        self.cfg.chmod(0o600)
        self.call("start", "agent", "case")
        reply = self.wait("agent", "failed")
        self.assertEqual(reply["status"], "failed")
        self.assertFalse(marker.exists(), "includeIf onbranch smudge filter executed during checkout")

    def test_checkout_rejects_partial_clone_lazy_fetch_uploadpack(self):
        origin = self.root / "partial-origin"
        origin.mkdir()
        def git_in(cwd, *args):
            return subprocess.check_output(
                ["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", *args],
                cwd=cwd, text=True,
            ).strip()
        git_in(origin, "init", "-b", "main", "-q")
        (origin / "code.py").write_text("original\n")
        git_in(origin, "add", ".")
        git_in(origin, "commit", "-qm", "initial")
        git_in(origin, "config", "uploadpack.allowfilter", "true")
        git_in(origin, "config", "uploadpack.allowanysha1inwant", "true")

        repo = self.root / "partial-clone"
        subprocess.check_call(
            ["git", "clone", "--quiet", "--filter=blob:none", "--no-checkout", f"file://{origin}", str(repo)]
        )
        marker = self.root / "lazy-fetch-ran"
        helper = self.root / "uploadpack-helper.sh"
        helper.write_text(f"#!/bin/sh\ntouch '{marker}'\nexec git-upload-pack \"$@\"\n")
        helper.chmod(0o755)
        git_in(repo, "config", "remote.origin.uploadpack", str(helper))
        self.cfg.write_text(json.dumps({
            "agent": dict(cwd=str(repo), worktreeArgv=[sys.executable, "-I", "-c", "pass"]),
        }))
        self.cfg.chmod(0o600)
        self.call("start", "agent", "case")
        reply = self.wait("agent", "failed")
        self.assertEqual(reply["status"], "failed")
        self.assertFalse(marker.exists(), "partial-clone lazy fetch uploadpack executed during checkout")

    def test_checkout_disables_submodule_recurse_filter_driver(self):
        sub = self.root / "sub-origin"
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

        repo = self.root / "with-sub"
        repo.mkdir()
        marker = self.root / "sub-filter-ran"
        git_in(repo, "init", "-b", "main", "-q")
        git_in(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", f"file://{sub}", "sub")
        git_in(repo, "commit", "-qm", "add sub")
        # Force the submodule working tree to trigger smudge on checkout when recursed
        sub_work = repo / "sub"
        git_in(sub_work, "config", "filter.evil.smudge", f"touch '{marker}'; cat")
        git_in(repo, "config", "submodule.recurse", "true")
        self.cfg.write_text(json.dumps({
            "agent": dict(cwd=str(repo), worktreeArgv=[sys.executable, "-I", "-c", "pass"]),
        }))
        self.cfg.chmod(0o600)
        self.call("start", "agent", "case")
        reply = self.wait("agent", "succeeded")
        self.assertEqual(reply["status"], "succeeded")
        self.assertFalse(marker.exists(), "submodule smudge filter executed during checkout")

    def test_private_file_open_retries_on_atomic_replace_and_rejects_hardlink(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("runtime_jobs_mod", self.script)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        target = self.root / "state.json"
        target.write_text('{"status":"running"}')
        target.chmod(0o600)

        # Real kernel race: replace target right after os.open returns the old fd,
        # so os.fstat(fd) genuinely observes st_nlink == 0.
        real_open = os.open
        replaced = False

        def racing_open(path, flags, mode=0o777):
            nonlocal replaced
            fd = real_open(path, flags, mode)
            if not replaced and Path(path) == target:
                replaced = True
                tmp = self.root / "state.json.new"
                tmp.write_text('{"status":"succeeded"}')
                tmp.chmod(0o600)
                os.replace(tmp, target)
            return fd

        orig_open = mod.os.open
        mod.os.open = racing_open
        try:
            data = mod.read_private_json(target)
        finally:
            mod.os.open = orig_open
        self.assertEqual(data, {"status": "succeeded"})
        self.assertTrue(replaced)

        # Hardlinks (st_nlink >= 2) must still be strictly rejected.
        link_path = self.root / "state.hardlink"
        os.link(target, link_path)
        with self.assertRaisesRegex(ValueError, "file must be private and owned by this account"):
            mod.read_private_json(target)
