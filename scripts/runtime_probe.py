"""Read the PHI daemon's loopback health contract locally or over an existing SSH alias."""
import argparse
import http.client
import json
import re
import subprocess
import sys

MAX_RESPONSE = 16384
DEFAULT_PORT = 39481


def read_health(host, port):
    if not 1 <= port <= 65535:
        raise ValueError("invalid port")
    if host is not None:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", host):
            raise ValueError("use a configured SSH host alias")
        command = [
            "ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
            "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes",
            "-oConnectTimeout=5", "--", host,
            f"curl -q -fsS --noproxy 127.0.0.1 --max-time 5 --max-filesize {MAX_RESPONSE} http://127.0.0.1:{port}/health",
        ]
        return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              timeout=12, check=True).stdout
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", "/health")
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"health HTTP {response.status}")
        return response.read(MAX_RESPONSE + 1)
    finally:
        connection.close()


def capabilities(raw):
    if len(raw) > MAX_RESPONSE:
        raise ValueError("health response too large")
    data = json.loads(raw)
    if not isinstance(data, dict) or data.get("headless") is not True or data.get("ok") is not True:
        raise ValueError("not a healthy PHI daemon")
    caps = data.get("capabilities")
    if not isinstance(caps, dict) or type(caps.get("schemaVersion")) is not int or caps["schemaVersion"] != 1:
        raise ValueError("no compatible capabilities contract; check daemon version")
    fields = ("gateway", "agentRuntime", "taskScheduler")
    if not all(isinstance(caps.get(key), bool) for key in fields):
        raise ValueError("invalid capability flags")
    return {key: caps[key] for key in fields}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh", metavar="ALIAS")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--require", choices=["gateway", "agentRuntime", "taskScheduler"])
    args = parser.parse_args()
    try:
        result = capabilities(read_health(args.ssh, args.port))
    except (ValueError, OSError, http.client.HTTPException, subprocess.SubprocessError) as exc:
        print(f"probe failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 3 if args.require and not result[args.require] else 0


if __name__ == "__main__":
    sys.exit(main())
