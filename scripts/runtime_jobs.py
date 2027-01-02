"""Run named jobs on a trusted POSIX host. See --help for the host configuration."""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import select
import signal
import stat
import subprocess
import sys
import tempfile
import time

ROOT = Path.home() / ".local/share/phi/jobs"
CONFIG = Path.home() / ".config/phi/jobs.json"
PAGE = 32768
MAX_LOG_BYTES = 64 * 1024**2
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}")
ACTIVE = {"starting", "running"}


def private_dir(path: Path):
    meta = path.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
        raise ValueError("unsafe job directory")
    return meta


def private_file_open(path: Path, flags=os.O_RDONLY, mode=0o600):
    allow_replace_retry = not (flags & os.O_CREAT)
    for attempt in range(5):
        fd = os.open(str(path), flags | getattr(os, "O_NOFOLLOW", 0), mode)
        try:
            meta = os.fstat(fd)
            if allow_replace_retry and stat.S_ISREG(meta.st_mode) and meta.st_nlink == 0 and attempt < 4:
                os.close(fd)
                continue
            if (
                not stat.S_ISREG(meta.st_mode)
                or meta.st_nlink != 1
                or meta.st_uid != os.getuid()
                or meta.st_mode & 0o077
            ):
                raise ValueError("file must be private and owned by this account")
            return fd, meta
        except Exception:
            os.close(fd)
            raise
    raise ValueError("file must be private and owned by this account")


def read_private_json(path: Path, max_bytes=1024 * 1024):
    fd, meta = private_file_open(path)
    try:
        if meta.st_size > max_bytes:
            raise ValueError("json file too large")
        with os.fdopen(fd, "r", encoding="utf-8") as stream:
            fd = -1
            return json.load(stream)
    finally:
        if fd >= 0:
            os.close(fd)


def validate(request):
    if not isinstance(request, dict) or set(request) != {"version", "action", "id", "job", "cursor"}:
        raise ValueError("invalid request")
    if type(request["version"]) is not int or request["version"] != 1:
        raise ValueError("unsupported protocol")
    if request["action"] not in ("start", "status", "cancel"):
        raise ValueError("invalid action")
    if type(request["cursor"]) is not int or not 0 <= request["cursor"] < 2**63:
        raise ValueError("invalid byte cursor")
    for field in ("id", "job"):
        if not isinstance(request[field], str) or not NAME.fullmatch(request[field]):
            raise ValueError("invalid job or request ID")


def configuration():
    entries = read_private_json(CONFIG)
    if not isinstance(entries, dict):
        raise ValueError("invalid jobs configuration")
    return entries


def approved(name):
    spec = configuration()[name]
    # Older hosts require argv. A separate key prevents a silent in-place fallback.
    isolate = "worktreeArgv" in spec
    if "isolate" in spec or isolate == ("argv" in spec):
        raise ValueError("specify exactly one of argv or worktreeArgv")
    root, argv = spec["cwd"], spec["worktreeArgv" if isolate else "argv"]
    if not isinstance(argv, list) or not argv or not all(isinstance(s, str) for s in argv):
        raise ValueError("invalid argv")
    if not Path(root).is_absolute() or not Path(argv[0]).is_absolute():
        raise ValueError("use absolute paths for cwd and executable")
    timeout = spec.get("timeout", 3600)
    if type(timeout) is not int or not 1 <= timeout <= 86400:
        raise ValueError("timeout must be between 1 and 86400 seconds")
    return root, argv, timeout, isolate


def checkout(root, folder, job_id):
    private_dir(folder)
    repo = Path(root).resolve(strict=True)
    target = folder / "checkout"
    branch = "phi/job-" + job_id
    env = {"PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
           "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_GLOBAL": os.devnull,
           "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_NO_REPLACE_OBJECTS": "1",
           "GIT_LITERAL_PATHSPECS": "1",
           "GIT_NO_LAZY_FETCH": "1"}
    def git(*args):
        return subprocess.run(["git", "-c", "core.hooksPath=" + os.devnull,
                               "-c", "core.fsmonitor=false",
                               "-c", "submodule.recurse=false", *args],
                              cwd=repo, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, check=True, timeout=60,
                              env=env).stdout.decode().strip()
    if Path(git("rev-parse", "--show-toplevel")).resolve() != repo or os.path.lexists(target):
        raise ValueError("expected repository root and unused checkout")
    driver_re = (
        r"^(filter\.|diff\.external$|diff\..*\.(textconv|command)"
        r"|extensions\.partialclone$|remote\..*\.(promisor|uploadpack)$"
        r"|protocol\.ext\.allow$|core\.sshcommand$)"
    )

    def assert_no_drivers(cwd_dir):
        check_cfg = subprocess.run(
            ["git", "-c", "core.hooksPath=" + os.devnull,
             "-c", "core.fsmonitor=false",
             "-c", "submodule.recurse=false",
             "config", "--includes", "--get-regexp", driver_re],
            cwd=cwd_dir, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdout=subprocess.PIPE, timeout=10, env=env,
        )
        if check_cfg.returncode not in (0, 1):
            raise ValueError("failed to inspect repository git config")
        if check_cfg.returncode == 0 and check_cfg.stdout.strip():
            raise ValueError("repository has disallowed git filter or textconv driver")

    assert_no_drivers(repo)
    base = git("rev-parse", "--verify", "HEAD^{commit}")
    git("check-ref-format", "--branch", branch)
    # Create the linked worktree with --no-checkout first so includeIf rules
    # matching the new branch (onbranch:phi/**) or worktree gitdir are evaluated
    # in the real worktree context before checking out any file.
    git("worktree", "add", "--quiet", "--no-checkout", "-b", branch, "--", str(target), base)
    try:
        assert_no_drivers(target)
        subprocess.run(
            ["git", "-c", "core.hooksPath=" + os.devnull,
             "-c", "core.fsmonitor=false",
             "-c", "submodule.recurse=false",
             "checkout", "--quiet", "--force", "--no-recurse-submodules", "HEAD"],
            cwd=target, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdout=subprocess.PIPE, check=True, timeout=60, env=env,
        )
    except Exception:
        subprocess.run(
            ["git", "-c", "core.hooksPath=" + os.devnull,
             "-c", "core.fsmonitor=false",
             "-c", "submodule.recurse=false", "worktree", "remove", "--force", str(target)],
            cwd=repo, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdout=subprocess.PIPE, timeout=15, env=env,
        )
        subprocess.run(
            ["git", "-c", "core.hooksPath=" + os.devnull,
             "-c", "core.fsmonitor=false",
             "-c", "submodule.recurse=false", "branch", "-D", branch],
            cwd=repo, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdout=subprocess.PIPE, timeout=15, env=env,
        )
        raise
    return str(target), branch, base


def save(folder, state):
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=folder, prefix=".state-", suffix=".tmp", delete=False
        ) as file:
            tmp_path = Path(file.name)
            json.dump(state, file)
            file.flush()
            os.fsync(file.fileno())
        os.replace(tmp_path, folder / "state.json")
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def supervise(folder, lock):
    # The inherited descriptor keeps the job lease alive after the SSH session exits.
    state = read_private_json(folder / "state.json")
    proc = None
    try:
        cwd, argv, limit, isolate = approved(state["job"])
        if (folder / "cancel").exists():
            state["status"] = "cancelled"
            return
        if isolate:
            cwd, state["branch"], state["base"] = checkout(cwd, folder, state["id"])
            save(folder, state)
            if (folder / "cancel").exists():
                state["status"] = "cancelled"
                return
        out_fd, _ = private_file_open(
            folder / "output", os.O_WRONLY | os.O_CREAT, 0o600
        )
        os.ftruncate(out_fd, 0)
        with os.fdopen(out_fd, "wb") as log:
            proc = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, start_new_session=True)
            deadline = time.monotonic() + limit
            written = 0
            pipe_fd = proc.stdout.fileno()
            state.update(status="running", startedAt=int(time.time()))
            save(folder, state)
            eof = False
            while not eof:
                cancel = (folder / "cancel").exists()
                if cancel or time.monotonic() >= deadline:
                    state["status"] = "cancelled" if cancel else "limit"
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    break
                ready, _, _ = select.select([pipe_fd], [], [], 0.1)
                if ready:
                    chunk = os.read(pipe_fd, 65536)
                    if not chunk:
                        eof = True
                        break
                    remaining = MAX_LOG_BYTES - written
                    if len(chunk) > remaining:
                        if remaining > 0:
                            log.write(chunk[:remaining])
                            written += remaining
                        state["status"] = "limit"
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        break
                    log.write(chunk)
                    written += len(chunk)
                elif proc.poll() is not None:
                    while select.select([pipe_fd], [], [], 0)[0]:
                        tail = os.read(pipe_fd, 65536)
                        if not tail:
                            break
                        remaining = MAX_LOG_BYTES - written
                        if len(tail) > remaining:
                            if remaining > 0:
                                log.write(tail[:remaining])
                                written += remaining
                            state["status"] = "limit"
                            break
                        log.write(tail)
                        written += len(tail)
                    break
            proc.stdout.close()
            state["exitCode"] = proc.wait()
            if state["status"] == "running":
                state["status"] = "succeeded" if not proc.returncode else "failed"
    except Exception:
        state["status"] = "failed"
        if proc and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
    finally:
        state["finishedAt"] = int(time.time())
        save(folder, state)
        os.close(lock)


def respond(request):
    import fcntl
    if (isinstance(request, dict) and type(request.get("version")) is int
            and request == {"version": 1, "action": "catalog"}):
        names = sorted(name for name in configuration() if NAME.fullmatch(name))
        if len(names) > 256:
            raise ValueError("too many jobs for catalog")
        return {"version": 1, "jobs": names}
    validate(request)
    os.umask(0o077)
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    private_dir(ROOT)
    job_id = request["id"]
    folder = ROOT / job_id
    action = request["action"]
    reg_fd, _ = private_file_open(ROOT / ".registry", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(reg_fd, "a") as registry:
        fcntl.flock(registry, fcntl.LOCK_EX)
        if not folder.exists() and not folder.is_symlink():
            if action != "start":
                raise ValueError("unknown job ID")
            _, _, _, isolate = approved(request["job"])
            if isolate and (".." in job_id or job_id.endswith((".", ".lock"))):
                raise ValueError("invalid isolated run ID")
            folder.mkdir(mode=0o700)
            state = dict(version=1, id=job_id, job=request["job"], status="starting")
            save(folder, state)
            lease_fd, _ = private_file_open(
                folder / "lease", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600
            )
            with os.fdopen(lease_fd, "a") as lease:
                fcntl.flock(lease, fcntl.LOCK_EX)
                subprocess.Popen([sys.executable, "-I", str(Path(__file__).resolve()),
                                  "_worker", job_id, str(lease.fileno())],
                                 pass_fds=(lease.fileno(),), start_new_session=True,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL)
        private_dir(folder)
        state = read_private_json(folder / "state.json")
        if state["job"] != request["job"]:
            raise ValueError("ID already used for a different job")
        if state["status"] in ACTIVE:
            lease_fd, _ = private_file_open(
                folder / "lease", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600
            )
            with os.fdopen(lease_fd, "a") as lease:
                try:
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    if action == "cancel":
                        cfd, _ = private_file_open(
                            folder / "cancel", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600
                        )
                        os.close(cfd)
                else:
                    state = read_private_json(folder / "state.json")
                    if state["status"] in ACTIVE:
                        state["status"] = "interrupted"
                        save(folder, state)
        state["cancelRequested"] = (folder / "cancel").exists()
    cursor = request["cursor"]
    chunk = b""
    log = folder / "output"
    size = 0
    if log.exists() or log.is_symlink():
        fd, meta = private_file_open(log, os.O_RDONLY)
        try:
            size = meta.st_size
            if cursor > size:
                raise ValueError("cursor past end of log")
            if cursor < size:
                with os.fdopen(fd, "rb") as stream:
                    fd = -1
                    stream.seek(cursor)
                    chunk = stream.read(PAGE)
        finally:
            if fd >= 0:
                os.close(fd)
    elif cursor > 0:
        raise ValueError("cursor past end of log")
    return dict(state, nextCursor=cursor + len(chunk), more=cursor + len(chunk) < size,
                outputBase64=base64.b64encode(chunk).decode("ascii"))


def main():
    os.umask(0o077)
    if sys.argv[1:2] == ["_worker"]:
        if not NAME.fullmatch(sys.argv[2]):
            raise ValueError("invalid job ID")
        supervise(ROOT / sys.argv[2], int(sys.argv[3]))
        return
    if sys.argv[1:] == ["_serve"]:
        result = respond(json.loads(sys.stdin.buffer.read(4096)))
    else:
        parser = argparse.ArgumentParser(description=__doc__, epilog=(
            'Host: install this file at ~/.local/share/phi/runtime_jobs.py and create a private '
            '~/.config/phi/jobs.json (chmod 600), e.g. '
            '{"check":{"cwd":"/path/project","argv":["/usr/bin/git","status","--short"]}}. '
            'Replace argv with worktreeArgv for a Git-root job to create a checkout in '
            '~/.local/share/phi/jobs/<id>/checkout on branch phi/job-<id>. '
            'Use a fresh ID for each run. Logs are base64 encoded with a byte cursor.'))
        parser.add_argument("action", choices=["start", "status", "cancel", "catalog"])
        parser.add_argument("job", nargs="?")
        parser.add_argument("id", nargs="?")
        parser.add_argument("--cursor", type=int, default=0)
        parser.add_argument("--ssh", metavar="ALIAS")
        args = vars(parser.parse_args())
        host = args.pop("ssh")
        request = dict(args, version=1)
        if request["action"] == "catalog":
            if request["job"] or request["id"] or request["cursor"]:
                parser.error("catalog takes no job, id or cursor")
            request = {"version": 1, "action": "catalog"}
        else:
            validate(request)
        if host is None:
            result = respond(request)
        else:
            if not NAME.fullmatch(host):
                raise ValueError("invalid SSH alias")
            command = ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
                       "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes",
                       "-oConnectTimeout=5", "--", host,
                       'python3 -I "$HOME/.local/share/phi/runtime_jobs.py" _serve']
            reply = subprocess.run(command, input=json.dumps(request).encode(),
                                   stdout=subprocess.PIPE, check=True, timeout=15)
            result = json.loads(reply.stdout)
            if request["action"] == "catalog":
                names = result.get("jobs")
                if (result.get("version") != 1 or not isinstance(names, list) or len(names) > 256
                        or not all(isinstance(s, str) and NAME.fullmatch(s) for s in names)):
                    raise ValueError("invalid catalog")
                result = {"version": 1, "jobs": names}
            elif any(result.get(key) != request[key] for key in ("version", "id", "job")):
                raise ValueError("unexpected job reply")
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"job request failed: {error}")
