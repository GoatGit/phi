# Format `agy --output-format stream-json` NDJSON into live human-readable progress
# while preserving agy's exact exit code (POSIX sh has no pipefail).
if ! command -v python3 >/dev/null 2>&1; then
  exec "$@"
fi
phi_st=$(mktemp "${TMPDIR:-/tmp}/phi-agy-status.XXXXXX" 2>/dev/null) || exec "$@"
trap 'rm -f "$phi_st"' EXIT INT TERM
(
  "$@" 2>&1
  printf "%s" "$?" >"$phi_st"
) | python3 -u -c '
import json, sys

def short(v, limit=120):
    s = " ".join(str(v).split())
    return s if len(s) <= limit else s[: limit - 1] + "…"

def fmt_tokens(n):
    try:
        n = int(n)
    except Exception:
        return "?"
    return "%.1fk" % (n / 1000.0) if n >= 1000 else str(n)

def tool_detail(info):
    params = (info or {}).get("parameters") or {}
    if not isinstance(params, dict):
        return ""
    for key in ("CommandLine", "Path", "AbsolutePath", "TargetFile", "Query", "SearchPath", "Url", "Description", "Role", "Prompt"):
        if params.get(key):
            return short(params[key])
    for v in params.values():
        if isinstance(v, (str, int, float)) and str(v).strip():
            return short(v)
    return ""

at_bol = True
def emit_line(line):
    global at_bol
    if not at_bol:
        sys.stdout.write("\n")
        at_bol = True
    sys.stdout.write(line + "\n")
    sys.stdout.flush()

for raw in sys.stdin:
    s = raw.strip()
    if not s:
        continue
    if not s.startswith("{"):
        emit_line(raw.rstrip("\r\n"))
        continue
    try:
        ev = json.loads(s)
    except Exception:
        emit_line(raw.rstrip("\r\n"))
        continue
    kind = ev.get("event")
    if kind == "init":
        cid = str(ev.get("conversation_id") or "")[:8]
        cwd = (ev.get("init") or {}).get("cwd") or ""
        emit_line("\033[2m▸ 会话 %s · %s\033[0m" % (cid, cwd))
    elif kind == "step_update":
        su = ev.get("step_update") or {}
        st = su.get("step_type")
        state = su.get("state")
        if st == "tool":
            name = su.get("tool_name") or (su.get("tool_info") or {}).get("name") or "tool"
            if state == "ACTIVE":
                detail = tool_detail(su.get("tool_info"))
                suffix = "  \033[2m%s\033[0m" % detail if detail else ""
                emit_line("\033[36m● %s\033[0m%s" % (name, suffix))
            elif state in ("DONE", "ERROR", "FAILED"):
                dur = su.get("duration_seconds")
                dur_s = " %.2fs" % dur if isinstance(dur, (int, float)) else ""
                out = str((su.get("tool_info") or {}).get("output") or "")
                ok = state == "DONE" and ("Command exited with code 0" in out or "Command exited with code " not in out)
                if ok:
                    emit_line("  \033[32m✓\033[0m\033[2m%s\033[0m" % dur_s)
                else:
                    first = short(out, 140)
                    msg = " " + first if first else ""
                    emit_line("  \033[31m✗%s%s\033[0m" % (dur_s, msg))
        elif st == "agent_response":
            delta = su.get("text_delta")
            if delta:
                sys.stdout.write(delta)
                sys.stdout.flush()
                at_bol = delta.endswith("\n")
    elif kind == "result":
        res = ev.get("result") or {}
        status = res.get("status") or "DONE"
        dur = res.get("duration_seconds")
        dur_s = " · %.1fs" % dur if isinstance(dur, (int, float)) else ""
        u = res.get("usage") or {}
        tok = ""
        if u:
            tin = fmt_tokens(u.get("input_tokens", 0))
            tout = fmt_tokens(u.get("output_tokens", 0))
            tcache = fmt_tokens(u.get("cache_read_tokens", 0))
            tok = " · in %s / out %s / cache %s" % (tin, tout, tcache)
        color = "32" if status == "SUCCESS" else "31"
        emit_line("\n\033[2m─── \033[0m\033[%sm%s\033[0m\033[2m%s%s ───\033[0m" % (color, status, dur_s, tok))
'
phi_rc=$(cat "$phi_st" 2>/dev/null || echo 1)
case "$phi_rc" in
  ''|*[!0-9]*) phi_rc=1 ;;
esac
exit "$phi_rc"
