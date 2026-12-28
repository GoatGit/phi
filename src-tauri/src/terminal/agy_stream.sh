# Format `agy --output-format stream-json` NDJSON into live human-readable progress
# while preserving agy's exact exit code and forwarding INT/TERM/HUP cleanly.
# Host the child via python3 subprocess.Popen so POSIX sh backgrounding never
# forces SIGINT/SIGQUIT to SIG_IGN and there is no FIFO/temp-file race.
if ! command -v python3 >/dev/null 2>&1; then
  exec "$@"
fi
exec python3 -u -c '
import json, re, signal, subprocess, sys

argv = sys.argv[1:]
if not argv:
    sys.exit(2)

ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|\x9b[0-?]*[ -/]*[@-~]")
EXIT_LINE_RE = re.compile(r"^Command exited with code (\d+)\.?$")

def strip_ansi(s):
    return ANSI_RE.sub("", s)

def short(v, limit=120):
    s = " ".join(strip_ansi(str(v)).split())
    return s if len(s) <= limit else s[: limit - 1] + "…"

def fmt_tokens(n):
    try:
        n = int(n)
    except Exception:
        return "?"
    return "%.1fk" % (n / 1000.0) if n >= 1000 else str(n)

def tool_detail(info):
    if not isinstance(info, dict):
        return ""
    params = info.get("parameters")
    if not isinstance(params, dict):
        return ""
    for key in ("CommandLine", "Path", "AbsolutePath", "TargetFile", "Query", "SearchPath", "Url", "Description", "Role", "Prompt"):
        if params.get(key):
            return short(params[key])
    for v in params.values():
        if isinstance(v, (str, int, float)) and str(v).strip():
            return short(v)
    return ""

def tool_succeeded(state, info):
    if state != "DONE":
        return False
    if isinstance(info, dict):
        code = info.get("exit_code")
        if isinstance(code, int) and not isinstance(code, bool):
            return code == 0
        raw_out = info.get("output")
        out = raw_out if isinstance(raw_out, str) else ""
    else:
        out = ""
    header = out.split("Command output:", 1)[0]
    codes = []
    for line in header.splitlines():
        m = EXIT_LINE_RE.match(line.strip())
        if m:
            codes.append(int(m.group(1)))
    return all(c == 0 for c in codes) if codes else True

at_bol = True
def emit_line(line):
    global at_bol
    if not at_bol:
        sys.stdout.write("\n")
        at_bol = True
    sys.stdout.write(line + "\n")
    sys.stdout.flush()

proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

def forward(signum, _frame):
    try:
        if proc.poll() is None:
            proc.send_signal(signum)
    except Exception:
        pass

for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(sig, forward)

for raw_bytes in iter(proc.stdout.readline, b""):
    raw = raw_bytes.decode("utf-8", errors="replace")
    try:
        s = raw.strip()
        if not s:
            continue
        if not s.startswith("{"):
            emit_line(strip_ansi(raw.rstrip("\r\n")))
            continue
        try:
            ev = json.loads(s)
        except Exception:
            emit_line(strip_ansi(raw.rstrip("\r\n")))
            continue
        if not isinstance(ev, dict):
            emit_line(strip_ansi(raw.rstrip("\r\n")))
            continue
        kind = ev.get("event")
        if kind == "init":
            init_obj = ev.get("init") if isinstance(ev.get("init"), dict) else {}
            cid = strip_ansi(str(ev.get("conversation_id") or ""))[:8]
            cwd = strip_ansi(str(init_obj.get("cwd") or ""))
            emit_line("\033[2m▸ 会话 %s · %s\033[0m" % (cid, cwd))
        elif kind == "step_update":
            su = ev.get("step_update")
            if not isinstance(su, dict):
                continue
            st = su.get("step_type")
            state = su.get("state")
            if st == "tool":
                ti = su.get("tool_info") if isinstance(su.get("tool_info"), dict) else {}
                name = strip_ansi(str(su.get("tool_name") or ti.get("name") or "tool"))
                if state == "ACTIVE":
                    detail = tool_detail(ti)
                    suffix = "  \033[2m%s\033[0m" % detail if detail else ""
                    emit_line("\033[36m● %s\033[0m%s" % (name, suffix))
                elif state in ("DONE", "ERROR", "FAILED"):
                    dur = su.get("duration_seconds")
                    dur_s = " %.2fs" % dur if isinstance(dur, (int, float)) and not isinstance(dur, bool) else ""
                    if tool_succeeded(state, ti):
                        emit_line("  \033[32m✓\033[0m\033[2m%s\033[0m" % dur_s)
                    else:
                        first = short(ti.get("output") or "", 140)
                        msg = " " + first if first else ""
                        emit_line("  \033[31m✗%s%s\033[0m" % (dur_s, msg))
            elif st == "agent_response":
                delta = su.get("text_delta")
                if isinstance(delta, str) and delta:
                    clean = strip_ansi(delta)
                    sys.stdout.write(clean)
                    sys.stdout.flush()
                    at_bol = clean.endswith("\n")
        elif kind == "result":
            res = ev.get("result") if isinstance(ev.get("result"), dict) else {}
            status = strip_ansi(str(res.get("status") or "DONE"))
            dur = res.get("duration_seconds")
            dur_s = " · %.1fs" % dur if isinstance(dur, (int, float)) and not isinstance(dur, bool) else ""
            u = res.get("usage") if isinstance(res.get("usage"), dict) else {}
            tok = ""
            if u:
                tin = fmt_tokens(u.get("input_tokens", 0))
                tout = fmt_tokens(u.get("output_tokens", 0))
                tcache = fmt_tokens(u.get("cache_read_tokens", 0))
                tok = " · in %s / out %s / cache %s" % (tin, tout, tcache)
            color = "32" if status == "SUCCESS" else "31"
            emit_line("\n\033[2m─── \033[0m\033[%sm%s\033[0m\033[2m%s%s ───\033[0m" % (color, status, dur_s, tok))
    except Exception:
        emit_line(strip_ansi(raw.rstrip("\r\n")))

rc = proc.wait()
sys.exit(128 + (-rc) if rc < 0 else rc)
' "$@"
