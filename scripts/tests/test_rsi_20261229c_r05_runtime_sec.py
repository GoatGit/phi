import importlib.util
import json
import os
from pathlib import Path
import stat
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


class RuntimeSecurityTest(unittest.TestCase):
    def test_runtime_jobs_rejects_symlink_config_and_output(self):
        mod = load_module(REPO / "scripts/runtime_jobs.py", "rj_test")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            secret = base / "secret.json"
            secret.write_text('{"ok":{"cwd":"/tmp","argv":["/bin/true"]}}')
            os.chmod(secret, 0o600)
            link = base / "jobs.json"
            link.symlink_to(secret)
            mod.CONFIG = link
            with self.assertRaises((ValueError, OSError)):
                mod.configuration()

    def test_runtime_jobs_sets_077_umask_on_worker_output(self):
        mod = load_module(REPO / "scripts/runtime_jobs.py", "rj_umask")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            cfg = base / "jobs.json"
            cfg.write_text(json.dumps({
                "hi": {"cwd": str(base), "argv": ["/bin/echo", "hello"]}
            }))
            os.chmod(cfg, 0o600)
            root = base / "jobs"
            root.mkdir(mode=0o700)
            job_dir = root / "job1"
            job_dir.mkdir(mode=0o700)
            (job_dir / "state.json").write_text(json.dumps({
                "version": 1, "id": "job1", "job": "hi", "status": "starting"
            }))
            lease = os.open(str(job_dir / "lease"), os.O_CREAT | os.O_RDWR, 0o600)
            script = (
                f"import importlib.util, os; from pathlib import Path; "
                f"os.umask(0o022); "
                f"s = importlib.util.spec_from_file_location('rj', {str(REPO / 'scripts/runtime_jobs.py')!r}); "
                f"m = importlib.util.module_from_spec(s); s.loader.exec_module(m); "
                f"m.ROOT = Path({str(root)!r}); m.CONFIG = Path({str(cfg)!r}); "
                f"import sys; sys.argv = ['runtime_jobs.py', '_worker', 'job1', {str(lease)!r}]; "
                f"m.main()"
            )
            subprocess.check_call([sys.executable, "-c", script], pass_fds=(lease,))
            out_mode = stat.S_IMODE((job_dir / "output").lstat().st_mode)
            state_mode = stat.S_IMODE((job_dir / "state.json").lstat().st_mode)
            self.assertEqual(out_mode & 0o077, 0, f"output mode too broad: {oct(out_mode)}")
            self.assertEqual(state_mode & 0o077, 0, f"state mode too broad: {oct(state_mode)}")

    def test_runtime_jobs_output_capped_via_pipe(self):
        mod = load_module(REPO / "scripts/runtime_jobs.py", "rj_cap")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            cfg = base / "jobs.json"
            cfg.write_text(json.dumps({
                "flood": {
                    "cwd": str(base),
                    "argv": [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'x' * (80 * 1024 * 1024))"],
                }
            }))
            os.chmod(cfg, 0o600)
            root = base / "jobs"
            root.mkdir(mode=0o700)
            job_dir = root / "flood1"
            job_dir.mkdir(mode=0o700)
            (job_dir / "state.json").write_text(json.dumps({
                "version": 1, "id": "flood1", "job": "flood", "status": "starting"
            }))
            mod.ROOT = root
            mod.CONFIG = cfg
            lease = os.open(str(job_dir / "lease"), os.O_CREAT | os.O_RDWR, 0o600)
            mod.supervise(job_dir, lease)
            state = json.loads((job_dir / "state.json").read_text())
            size = (job_dir / "output").stat().st_size
            self.assertEqual(state["status"], "limit")
            self.assertLessEqual(size, 64 * 1024 * 1024)

    def test_runtime_flow_rejects_symlink_runtime_and_group_readable_dir(self):
        mod = load_module(REPO / "scripts/runtime_flow.py", "rf_test")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            target = base / "real_jobs.py"
            target.write_text("# benign\n")
            os.chmod(target, 0o600)
            (base / "runtime_jobs.py").symlink_to(target)
            mod.ROOT = base
            with self.assertRaises((ValueError, OSError)):
                mod.runtime()

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            rj = base / "runtime_jobs.py"
            rj.write_text((REPO / "scripts/runtime_jobs.py").read_text())
            os.chmod(rj, 0o600)
            flows = base / "flows"
            flows.mkdir(mode=0o700)
            flow_dir = flows / "f1"
            flow_dir.mkdir(mode=0o750)
            os.chmod(flow_dir, 0o750)
            mod.ROOT = base
            with self.assertRaises(ValueError):
                mod.serve("status", "f1", [])


if __name__ == "__main__":
    unittest.main()
