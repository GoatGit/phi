"""Embedded SSH installer. The desktop app appends install(bundled_source)."""
import hashlib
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


# Only replace an unmodified bundled release. Unknown scripts remain user-owned.
PREVIOUS_RUNTIME = "2b96c6ed2e88b1de2d79fa8ee567cd7c4fe301478a39cee6f235d6972c61f6dd"


def upgrade_runtime(runtime, source, rollback=False):
    import fcntl
    with runtime.open("rb") as current:
        fcntl.flock(current, fcntl.LOCK_EX)
        old = current.read()
        backup = runtime.with_name("runtime_jobs.py." + PREVIOUS_RUNTIME[:12] + ".bak")
        if rollback:
            if hashlib.sha256(old).hexdigest() == PREVIOUS_RUNTIME:
                return False
            meta = backup.lstat()
            if (old != source or not stat.S_ISREG(meta.st_mode)
                    or meta.st_uid != os.getuid() or meta.st_mode & 0o077):
                raise ValueError("rollback-unavailable")
            source = backup.read_bytes()
            if hashlib.sha256(source).hexdigest() != PREVIOUS_RUNTIME:
                raise ValueError("rollback-unavailable")
        else:
            if hashlib.sha256(old).hexdigest() != PREVIOUS_RUNTIME:
                raise ValueError("runtime-conflict")
            if not create_once(backup, old) and backup.read_bytes() != old:
                raise ValueError("runtime-conflict")
        fd, tmp = tempfile.mkstemp(dir=runtime.parent)
        try:
            with os.fdopen(fd, "wb") as staged:
                staged.write(source)
                staged.flush()
                os.fsync(staged.fileno())
            if not os.path.samestat(runtime.lstat(), os.fstat(current.fileno())) or runtime.read_bytes() != old:
                raise ValueError("runtime-conflict")
            os.replace(tmp, runtime)
            return True
        finally:
            Path(tmp).unlink(missing_ok=True)


def install(source, upgrade=False, rollback=False):
    try:
        if os.name != "posix" or sys.version_info < (3, 9):
            raise ValueError("unsupported-host")
        compile(source, "runtime_jobs.py", "exec")
        runtime = private_path(".local/share/phi/runtime_jobs.py")
        if rollback:
            meta = runtime.lstat()
            if (upgrade or not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid()
                    or meta.st_mode & 0o077):
                raise ValueError("rollback-unavailable")
            changed = upgrade_runtime(runtime, source, True)
            print(json.dumps(dict(installed=changed, configured=False)))
            return
        config = private_path(".config/phi/jobs.json")
        installed = create_once(runtime, source)
        if runtime.read_bytes() != source:
            if not upgrade:
                raise ValueError("runtime-conflict")
            upgrade_runtime(runtime, source)
            installed = True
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
