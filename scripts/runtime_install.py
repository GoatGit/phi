"""Embedded SSH installer. The desktop app appends install(bundled_source)."""
import json
import os
from pathlib import Path
import stat
import sys
import tempfile


def private_path(relative):
    path = Path.home()
    for part in Path(relative).parent.parts:
        path /= part
        path.mkdir(mode=0o700, exist_ok=True)
        meta = path.lstat()
        if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid()
                or meta.st_mode & 0o022):
            raise ValueError("unsafe-path")
    return path / Path(relative).name


def create_once(path, data):
    # Publish only complete files, including when two clients race to install.
    with tempfile.NamedTemporaryFile(dir=path.parent) as tmp:
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
        try:
            os.link(tmp.name, path)
            return True
        except FileExistsError:
            meta = path.lstat()
            if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid()
                    or meta.st_mode & 0o077):
                raise ValueError("unsafe-path")
            return False


def install(source):
    try:
        if os.name != "posix" or sys.version_info < (3, 9):
            raise ValueError("unsupported-host")
        compile(source, "runtime_jobs.py", "exec")
        runtime = private_path(".local/share/phi/runtime_jobs.py")
        config = private_path(".config/phi/jobs.json")
        installed = create_once(runtime, source)
        if runtime.read_bytes() != source:
            raise ValueError("runtime-conflict")
        default = {"self-check": {
            "cwd": str(runtime.parent), "timeout": 15,
            "argv": [sys.executable, "-I", "-c",
                     "import sys,fcntl; print('PHI runtime v1 OK | Python',sys.version.split()[0])"],
        }}
        configured = create_once(config, (json.dumps(default, indent=2) + "\n").encode())
        print(json.dumps(dict(installed=installed, configured=configured)))
    except ValueError as exc:
        print(json.dumps({"error": str(exc)}))
    except OSError:
        print(json.dumps({"error": "install-failed"}))
