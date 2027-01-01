import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]


def load_module(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def init_repo(base: Path):
    repo = base / "repo"
    repo.mkdir()
    subprocess.check_call(["git", "init", "-q"], cwd=repo)
    subprocess.check_call(["git", "config", "user.email", "t@example.com"], cwd=repo)
    subprocess.check_call(["git", "config", "user.name", "t"], cwd=repo)
    (repo / "app.py").write_text("x = 1\n")
    subprocess.check_call(["git", "add", "app.py"], cwd=repo)
    subprocess.check_call(["git", "commit", "-q", "-m", "init"], cwd=repo)
    return repo


class ScriptsSecurity20261230Test(unittest.TestCase):
    def test_runtime_jobs_checkout_rejects_symlink_folder_and_disables_fsmonitor(self):
        rj = load_module(REPO / "scripts/runtime_jobs.py", "rj_sec_20261230")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = init_repo(base)
            marker = base / "fsmonitor-ran"
            subprocess.check_call(
                ["git", "config", "core.fsmonitor", f"touch {marker}"],
                cwd=repo,
            )
            outside = base / "outside"
            outside.mkdir()
            jobs_root = base / "jobs"
            jobs_root.mkdir(mode=0o700)
            link = jobs_root / "sym-job"
            link.symlink_to(outside)
            with self.assertRaises((ValueError, OSError)):
                rj.checkout(str(repo), link, "sym-job")
            self.assertFalse((outside / "checkout").exists())

            real_folder = jobs_root / "real-job"
            real_folder.mkdir(mode=0o700)
            rj.checkout(str(repo), real_folder, "real-job")
            self.assertFalse(marker.exists(), "core.fsmonitor must be disabled during checkout")

    def test_runtime_cloud_rejects_textconv_and_filter_drivers(self):
        rc = load_module(REPO / "scripts/runtime_cloud.py", "rc_sec_20261230")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = init_repo(base)
            subprocess.check_call(
                ["git", "config", "diff.pydrv.textconv", "/bin/echo"],
                cwd=repo,
            )
            cfg = base / "cloud.json"
            cfg.write_text(json.dumps({
                "proj": {
                    "repo": str(repo),
                    "files": ["app.py"],
                    "check": ["/bin/true"],
                }
            }))
            os.chmod(cfg, 0o600)
            rc.targets_file = lambda: cfg
            with self.assertRaises(ValueError):
                rc.approved_project("proj")

    def test_runtime_cloud_rejects_included_filter_driver(self):
        rc = load_module(REPO / "scripts/runtime_cloud.py", "rc_inc_20261231")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = init_repo(base)
            marker = base / "filter-ran"
            (repo / ".gitattributes").write_text("*.py filter=evil\n")
            subprocess.check_call(["git", "add", ".gitattributes"], cwd=repo)
            subprocess.check_call(["git", "commit", "-q", "-m", "attrs"], cwd=repo)
            extra = repo / ".git" / "extra.cfg"
            extra.write_text(f'[filter "evil"]\n\tclean = /usr/bin/touch {marker}\n')
            with (repo / ".git" / "config").open("a") as fh:
                fh.write("\n[include]\n\tpath = extra.cfg\n")
            cfg = base / "cloud.json"
            cfg.write_text(json.dumps({
                "proj": {
                    "repo": str(repo),
                    "files": ["app.py"],
                    "check": ["/bin/true"],
                }
            }))
            os.chmod(cfg, 0o600)
            rc.targets_file = lambda: cfg
            with self.assertRaises(ValueError):
                rc.approved_project("proj")
            self.assertFalse(marker.exists(), "included git filter driver must not execute")

    def test_runtime_cloud_rejects_diff_external(self):
        rc = load_module(REPO / "scripts/runtime_cloud.py", "rc_ext_20261231")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = init_repo(base)
            subprocess.check_call(
                ["git", "config", "diff.external", "/bin/echo"],
                cwd=repo,
            )
            cfg = base / "cloud.json"
            cfg.write_text(json.dumps({
                "proj": {
                    "repo": str(repo),
                    "files": ["app.py"],
                    "check": ["/bin/true"],
                }
            }))
            os.chmod(cfg, 0o600)
            rc.targets_file = lambda: cfg
            with self.assertRaises(ValueError):
                rc.approved_project("proj")

    def test_runtime_cloud_kills_checker_process_group_on_normal_exit(self):
        rc = load_module(REPO / "scripts/runtime_cloud.py", "rc_pg_20261230")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = init_repo(base)
            pid_file = base / "grandchild.pid"
            checker = base / "checker.py"
            checker.write_text(
                "import subprocess, sys, time\n"
                f"p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
                f"open({str(pid_file)!r}, 'w').write(str(p.pid))\n"
                "sys.exit(0)\n"
            )
            edit = {
                "repo": str(repo),
                "base": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo).decode().strip(),
                "sources": {"app.py": "x = 1\n"},
                "check": [sys.executable, str(checker)],
            }
            _, passed = rc.project_tree(edit, {"app.py": "x = 2\n"})
            self.assertTrue(passed)
            pid = int(pid_file.read_text())
            import time
            time.sleep(0.1)
            alive = True
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                alive = False
            if alive:
                try:
                    os.kill(pid, 9)
                except ProcessLookupError:
                    pass
            self.assertFalse(alive, "checker background child process leaked after exit 0")


if __name__ == "__main__":
    unittest.main()
