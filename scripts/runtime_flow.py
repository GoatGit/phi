"""Run a durable sequence of approved jobs on a PHI host. No commands or logs in the plan."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
import uuid

NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}")
FINAL = {"succeeded", "failed", "cancelled", "limit"}
ROOT = Path.home() / ".local/share/phi"


def validate(action, key, jobs):
    if action not in ("start", "status", "resume", "cancel") or not NAME.fullmatch(key):
        raise ValueError("invalid flow request")
    if (action == "start") != bool(jobs) or len(jobs) > 16 or not all(map(NAME.fullmatch, jobs)):
        raise ValueError("start requires 1 to 16 approved job names; other actions take no jobs")


def runtime():
    root_meta = ROOT.lstat()
    if (
        not stat.S_ISDIR(root_meta.st_mode)
        or root_meta.st_uid != os.getuid()
        or root_meta.st_mode & 0o022
    ):
        raise ValueError("unsafe runtime directory")
    script = ROOT / "runtime_jobs.py"
    meta = script.lstat()
    if (
        not stat.S_ISREG(meta.st_mode)
        or meta.st_nlink != 1
        or meta.st_uid != os.getuid()
        or meta.st_mode & 0o022
    ):
        raise ValueError("unsafe runtime_jobs.py")
    spec = importlib.util.spec_from_file_location("runtime_jobs", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read_private_json(path: Path, max_bytes=1024 * 1024):
    fd = os.open(str(path), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        meta = os.fstat(fd)
        if (
            not stat.S_ISREG(meta.st_mode)
            or meta.st_uid != os.getuid()
            or meta.st_mode & 0o077
            or meta.st_size > max_bytes
        ):
            raise ValueError("unsafe flow state file")
        with os.fdopen(fd, "r", encoding="utf-8") as stream:
            fd = -1
            return json.load(stream)
    finally:
        if fd >= 0:
            os.close(fd)


def advance(api, folder, state):
    import fcntl
    # Serialize cancellation with dispatch. Never hold the lock while waiting on a job.
    while True:
        with (folder / "dispatch").open("a") as guard:
            fcntl.flock(guard, fcntl.LOCK_EX)
            step = next((s for s in state["steps"] if s["status"] != "succeeded"), None)
            cancel = (folder / "cancel").exists()
            if step is None or (cancel and step["status"] == "pending"):
                state["status"] = "succeeded" if step is None else "cancelled"
                api.save(folder, state)
                return
            # Write intent first. A lost start response can only replay this exact run ID.
            if step["status"] == "pending":
                step["status"] = "dispatching"
                api.save(folder, state)
            dispatching = step["status"] == "dispatching"
            if (cancel or not dispatching) and not (api.ROOT / step["id"] / "state.json").is_file():
                # An acknowledged worker with missing state must never be recreated.
                state["status"] = "cancelled" if cancel else "failed"
                step["status"] = "cancelled" if cancel else "interrupted"
                api.save(folder, state)
                return
            action = "cancel" if cancel else "start" if dispatching else "status"
            if action == "start":
                # Only the detached scheduler and its worker inherit these identities.
                os.environ.update(PHI_FLOW_ID=state["id"], PHI_FLOW_STEP_ID=step["id"])
            reply = api.respond(dict(version=1, action=action, job=step["job"], id=step["id"], cursor=0))
            status = reply["status"]
            if status == "succeeded" and reply.get("exitCode") != 0:
                status = "failed"
            if status not in api.ACTIVE | FINAL | {"interrupted"}:
                raise ValueError("unknown worker state")
            if status != step["status"]:
                step.update(status=status, exitCode=reply.get("exitCode"))
                if status == "interrupted":
                    # A lost worker is not a lost scheduler. Never rerun ambiguous work.
                    state["status"] = "failed"
                elif status in FINAL:
                    state["status"] = status if status != "succeeded" else "running"
                api.save(folder, state)
            if state["status"] in FINAL:
                return
        if status in api.ACTIVE:
            time.sleep(.4)


def detach(api, folder, state, lease):
    # Single-threaded POSIX helper. Only the scheduler retains the flock after SSH exits.
    if os.fork():
        return
    try:
        os.setsid()
        with open(os.devnull, "r+b") as null:
            for fd in range(3):
                os.dup2(null.fileno(), fd)
        (folder / "pid").write_text(str(os.getpid()))
        try:
            advance(api, folder, state)
        except (ValueError, KeyError, TypeError):
            state["status"] = "failed"
            api.save(folder, state)
    finally:
        os.close(lease.fileno())
        os._exit(0)


def serve(action, key, jobs):
    import fcntl
    validate(action, key, jobs)
    os.umask(0o077)
    api = runtime()
    folder = ROOT / "flows" / key
    for path in (folder.parent, folder):
        if action == "start":
            path.mkdir(exist_ok=True, mode=0o700)
        meta = path.lstat()
        if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
            raise ValueError("unsafe flow directory")
    with (folder / "lease").open("a") as lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            owner = True
        except BlockingIOError:
            owner = False
        path = folder / "state.json"
        if not owner and not path.exists():
            for _ in range(100):
                time.sleep(.02)
                if path.exists():
                    break
        if path.exists() or path.is_symlink():
            state = read_private_json(path)
            if action == "start" and [s["job"] for s in state["steps"]] != jobs:
                raise ValueError("flow ID already bound to a different plan")
            if state["status"] in FINAL:
                return state
            if owner and action in ("status", "start"):
                return dict(state, status="interrupted")
        elif owner and action == "start":
            for job in jobs:
                api.approved(job)
            state = dict(version=1, id=key, status="running", steps=[
                dict(job=job, id="flow-" + uuid.uuid4().hex, status="pending") for job in jobs])
            api.save(folder, state)
        else:
            raise ValueError("unknown flow")
        if action == "cancel":
            with (folder / "dispatch").open("a") as guard:
                fcntl.flock(guard, fcntl.LOCK_EX)
                (folder / "cancel").touch()
        if owner:
            detach(api, folder, state, lease)
        return dict(state, cancelRequested=(folder / "cancel").exists())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh", metavar="ALIAS")
    parser.add_argument("action", choices=("start", "status", "cancel", "resume"))
    parser.add_argument("id")
    parser.add_argument("jobs", nargs="*")
    args = parser.parse_args()
    validate(args.action, args.id, args.jobs)
    if not args.ssh:
        result = serve(args.action, args.id, args.jobs)
    else:
        if not NAME.fullmatch(args.ssh):
            raise ValueError("invalid host")
        command = ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
                   "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes",
                   "-oConnectTimeout=5", "--", args.ssh, "python3 -I -"]
        request = json.dumps([args.action, args.id, args.jobs])
        source = Path(__file__).read_text(encoding="utf-8")
        payload = source + "\nprint(json.dumps(serve(*json.loads(" + repr(request) + "))))\n"
        raw = subprocess.run(command, input=payload.encode(), stdout=subprocess.PIPE,
                             check=True, timeout=15).stdout
        result = json.loads(raw)
        if result["id"] != args.id or result["version"] != 1:
            raise ValueError("unexpected flow identity")
    print(json.dumps(result))


if __name__ == "__main__" and sys.argv[0] != "-":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        sys.exit(f"flow failed: {error}")
