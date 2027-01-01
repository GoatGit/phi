"""Exercise one pre-approved, deterministic SSH job. Never print its output."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid


def verify(alias, job, expected, seconds=1801, count=20):
    run_id = "qa-" + uuid.uuid4().hex
    script = Path(__file__).with_name("runtime_jobs.py")
    cursor = 0
    digest = hashlib.sha256()
    started = None
    finished = None
    for attempt in range(count + 1):
        # Re-submit the identical ID once, then reconnect with the saved byte cursor.
        action = "start" if attempt <= 1 else "status"
        data = subprocess.run([sys.executable, str(script), "--ssh", alias, action,
                               job, run_id, "--cursor", str(cursor)],
                              check=True, stdout=subprocess.PIPE, timeout=20)
        reply = json.loads(data.stdout)
        chunk = base64.b64decode(reply["outputBase64"], validate=True)
        if (len(chunk) > 32768 or reply["nextCursor"] != cursor + len(chunk)
                or reply["id"] != run_id or reply["job"] != job):
            raise ValueError("invalid log cursor or job identity")
        cursor += len(chunk)
        digest.update(chunk)
        if attempt:
            if reply["status"] != "succeeded" or reply.get("exitCode") != 0:
                raise ValueError("job did not finish during disconnection")
            if started is None:
                started, finished = reply["startedAt"], reply["finishedAt"]
            if (started, finished) != (reply["startedAt"], reply["finishedAt"]):
                raise ValueError("job execution timestamps changed")
        elif reply["status"] not in ("starting", "running"):
            raise ValueError("job was not active at disconnect")
        print(json.dumps({"attempt": attempt, "id": run_id, "status": reply["status"],
                          "bytes": cursor}), flush=True)
        if not attempt:
            time.sleep(seconds)
    if reply["more"] or digest.hexdigest() != expected:
        raise ValueError("log incomplete or output mismatch")
    return {"offlineSeconds": seconds, "reconnections": count, "bytes": cursor,
            "runtimeSeconds": finished - started, "outputMatches": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh", required=True, help="trusted SSH host alias")
    parser.add_argument("--job", required=True, help="approved job finishing before reconnect")
    parser.add_argument("--expected-output", type=Path, required=True, help="file of exact expected bytes")
    parser.add_argument("--seconds", type=int, default=1801)
    args = parser.parse_args()
    if args.seconds < 1:
        parser.error("seconds must be positive")
    checksum = hashlib.sha256(args.expected_output.read_bytes()).hexdigest()
    print(json.dumps(verify(args.ssh, args.job, checksum, args.seconds)))
