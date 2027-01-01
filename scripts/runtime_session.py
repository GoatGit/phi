"""Host-side chat turns for named PHI jobs. Use --jobs PROFILE to print job definitions."""
import argparse
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

ROOT = Path.home() / ".local/share/phi"
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}")
MAX_BYTES = 1024 * 1024


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def private_json(path):
    meta = path.lstat()
    require(stat.S_ISREG(meta.st_mode) and meta.st_uid == os.getuid()
            and not meta.st_mode & 0o077 and meta.st_size <= MAX_BYTES, "unsafe file")
    return json.loads(path.read_bytes())


def profile(name):
    require(NAME.fullmatch(name), "invalid profile")
    spec = private_json(Path.home() / ".config/phi/sessions" / (name + ".json"))
    require(isinstance(spec, dict) and set(spec) == {"port", "model", "turns"}, "bad profile")
    require(type(spec["port"]) is int and 1024 <= spec["port"] <= 65535, "bad port")
    require(isinstance(spec["model"], str) and 0 < len(spec["model"].strip()) <= 256, "bad model")
    turns = spec["turns"]
    require(isinstance(turns, list) and 1 <= len(turns) <= 16, "bad turns")
    for turn in turns:
        require(isinstance(turn, dict) and set(turn) == {"job", "prompt"}
                and NAME.fullmatch(turn["job"]) and isinstance(turn["prompt"], str)
                and 0 < len(turn["prompt"].strip()) <= 16384, "bad turn")
    return spec


def complete(spec, messages):
    # A direct loopback socket avoids proxy settings and never follows redirects.
    body = json.dumps(dict(model=spec["model"], messages=messages, stream=False,
                           max_tokens=1024, temperature=0), ensure_ascii=False).encode()
    require(len(body) <= MAX_BYTES, "context too large")
    conn = http.client.HTTPConnection("127.0.0.1", spec["port"], timeout=120)
    try:
        conn.request("POST", "/v1/chat/completions", body, {"Content-Type": "application/json"})
        response = conn.getresponse()
        require(response.status == 200, "model unavailable")
        data = response.read(MAX_BYTES + 1)
        require(len(data) <= MAX_BYTES, "reply too large")
        choice = json.loads(data)["choices"][0]
        message = choice["message"]
        require(choice.get("finish_reason") == "stop" and message.get("role") == "assistant"
                and not message.get("tool_calls") and not message.get("function_call")
                and isinstance(message["content"], str) and message["content"].strip()
                and len(message["content"]) <= 32768, "incomplete answer")
        return message["content"]
    finally:
        conn.close()


def write_checkpoint(folder, data):
    payload = json.dumps(data, ensure_ascii=False).encode()
    require(len(payload) <= MAX_BYTES, "checkpoint too large")
    with tempfile.NamedTemporaryFile(dir=folder, delete=False) as temp:
        path = Path(temp.name)
        try:
            temp.write(payload)
            temp.flush()
            os.fsync(temp.fileno())
            path.replace(folder / "conversation.json")
        finally:
            path.unlink(missing_ok=True)


def run(name, job, spec):
    key, worker = os.environ["PHI_FLOW_ID"], os.environ["PHI_FLOW_STEP_ID"]
    require(NAME.fullmatch(key) and NAME.fullmatch(worker), "missing flow")
    folder = ROOT / "flows" / key
    meta = folder.lstat()
    require(stat.S_ISDIR(meta.st_mode) and meta.st_uid == os.getuid()
            and not meta.st_mode & 0o077, "unsafe flow")
    with (folder / "conversation.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        flow = private_json(folder / "state.json")
        steps = flow["steps"]
        require(flow["id"] == key and flow["status"] == "running"
                and not (folder / "cancel").exists()
                and [s["job"] for s in steps] == [t["job"] for t in spec["turns"]], "wrong plan")
        ids = [s["id"] for s in steps]
        index = ids.index(worker)
        require(steps[index]["job"] == job and len(set(ids)) == len(ids)
                and steps[index]["status"] in ("dispatching", "starting", "running")
                and all(s["status"] == "succeeded" for s in steps[:index]), "wrong step")
        identity = json.dumps([name, spec, ids], sort_keys=True).encode()
        fingerprint = hashlib.sha256(identity).hexdigest()
        path = folder / "conversation.json"
        state = private_json(path) if path.exists() else dict(profile=fingerprint, answers=[])
        answers = state["answers"]
        require(state["profile"] == fingerprint and isinstance(answers, list)
                and len(answers) in (index, index + 1), "session changed")
        if len(answers) > index:
            return answers[index]
        messages = []
        for turn, answer in zip(spec["turns"], answers):
            messages.extend([dict(role="user", content=turn["prompt"]),
                             dict(role="assistant", content=answer)])
        messages.append(dict(role="user", content=spec["turns"][index]["prompt"]))
        # A crash after sending a request is ambiguous. Do not submit it twice.
        with (folder / ("request-" + worker)).open("xb") as marker:
            os.fsync(marker.fileno())
        answer = complete(spec, messages)
        answers.append(answer)
        write_checkpoint(folder, state)
        return answer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--jobs", action="store_true")
    parser.add_argument("profile")
    parser.add_argument("job", nargs="?")
    args = parser.parse_args()
    os.umask(0o077)
    spec = profile(args.profile)
    if args.jobs and args.job is None:
        print(json.dumps({turn["job"]: dict(cwd=str(ROOT), timeout=150, argv=[
            sys.executable, "-I", str(Path(__file__).resolve()), args.profile, turn["job"]
        ]) for turn in spec["turns"]}, indent=2))
    elif args.job and not args.jobs:
        print(run(args.profile, args.job, spec))
    else:
        parser.error("specify either --jobs or a job name")


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError, ValueError, TypeError, AttributeError, IndexError, http.client.HTTPException):
        sys.exit("PHI session stopped. Check the approved plan, private profile and local model.")
