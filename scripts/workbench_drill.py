"""Repeat the scheduler recovery suite in fresh test processes on the current OS."""
import argparse
import json
import os
from pathlib import Path
import platform
import socket
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
TESTS = [
    "super_agent::tests::" + case for case in (
        "dispatch_records_session_attempt_and_quota",
        "two_cards_on_one_session_do_not_both_dispatch_in_the_same_tick",
        "an_interrupted_worker_is_restarted_by_the_next_tick",
        "worker_records_keep_the_pane_a_restarted_scheduler_has_to_find",
        "concurrent_webhook_replays_create_one_task",
    )
]


def binary():
    result = subprocess.run(
        ["cargo", "test", "--lib", "--no-run", "--message-format=json-render-diagnostics"],
        cwd=ROOT / "src-tauri", stdout=subprocess.PIPE, check=True,
    )
    files = [item["executable"] for item in map(json.loads, result.stdout.splitlines())
             if item.get("reason") == "compiler-artifact" and item.get("executable")
             and item["profile"]["test"]]
    if len(files) != 1:
        raise RuntimeError("expected one library test binary")
    return Path(files[0])


def drill(executable, rounds):
    for iteration in range(1, rounds + 1):
        with tempfile.TemporaryDirectory(prefix="phi-recovery-") as folder:
            env = dict(os.environ, TMPDIR=folder, TEMP=folder, TMP=folder, PHI_TEST_HOME=folder)
            start = time.monotonic()
            result = subprocess.run(
                [str(executable), "--exact", "--test-threads=1", *TESTS],
                cwd=ROOT / "src-tauri", env=env, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, timeout=120,
            )
            log = result.stdout.decode("utf-8", errors="replace")
            missing = [case for case in TESTS if f"test {case} ... ok" not in log]
            if result.returncode or missing:
                raise RuntimeError(f"round {iteration} failed or skipped {missing}\n{log}")
            print(json.dumps({"os": platform.system(), "round": iteration,
                              "passed": len(TESTS), "seconds": round(time.monotonic()-start, 3)}),
                  flush=True)


def daemon_drill(executable, rounds):
    """Exercise a packaged binary on loopback. Only stop children we started."""
    from runtime_probe import capabilities, read_health

    command = [str(executable.resolve(strict=True)), "daemon"]
    for iteration in range(1, rounds + 1):
        with tempfile.TemporaryDirectory(prefix="phi-daemon-") as folder:
            env = dict(os.environ, HOME=folder, PHI_TEST_HOME=folder,
                       PHI_DAEMON_DIR=str(Path(folder) / "daemon"))
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            started = time.monotonic()
            for phase in ("interrupt", "recover"):
                child = subprocess.Popen([*command, "start", "--foreground", "--port", str(port)],
                                         env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
                try:
                    deadline = time.monotonic() + 15
                    while child.poll() is None and time.monotonic() < deadline:
                        try:
                            raw = read_health(None, port)
                        except OSError:
                            time.sleep(0.05)
                            continue
                        capabilities(raw)
                        if json.loads(raw)["pid"] != child.pid:
                            raise RuntimeError("unexpected health responder")
                        break
                    else:
                        raise RuntimeError(f"daemon did not start in round {iteration} ({phase})")
                    state = json.loads(subprocess.check_output([*command, "status"], env=env, timeout=10))
                    if not state["running"] or state["pid"] != child.pid or state["port"] != port:
                        raise RuntimeError("status did not match the running child")
                    if phase == "interrupt":
                        child.kill()
                    else:
                        stop = subprocess.Popen([*command, "stop"], env=env, stdout=subprocess.DEVNULL)
                        try:
                            if child.wait(timeout=12) != 0 or stop.wait(timeout=12) != 0:
                                raise RuntimeError("shutdown failed")
                        finally:
                            if stop.poll() is None:
                                stop.kill()
                                stop.wait()
                finally:
                    if child.poll() is None:
                        child.kill()
                    child.wait()
            if json.loads(subprocess.check_output([*command, "status"], env=env, timeout=10))["running"]:
                raise RuntimeError("daemon still running after shutdown")
            print(json.dumps({"os": platform.system(), "round": iteration,
                              "recovered": True, "seconds": round(time.monotonic()-started, 3)}),
                  flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=30)
    parser.add_argument("--app", type=Path, help="exercise the packaged PHI executable in daemon mode")
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("rounds must be positive")
    if args.app:
        daemon_drill(args.app, args.rounds)
    else:
        drill(binary(), args.rounds)
