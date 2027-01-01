import json
import unittest
from unittest.mock import patch
from scripts import runtime_probe as probe


class RuntimeProbeTest(unittest.TestCase):
    def test_strict_flags_and_redacted_output(self):
        caps = dict(schemaVersion=1, gateway=True, agentRuntime=False, taskScheduler=False)
        payload = dict(ok=True, headless=True, capabilities=caps, private="hidden")
        self.assertEqual(probe.capabilities(json.dumps(payload)),
                         dict(gateway=True, agentRuntime=False, taskScheduler=False))
        for bad in [None, {}, dict(caps, agentRuntime="true"), dict(caps, schemaVersion=2)]:
            with self.assertRaises(ValueError):
                probe.capabilities(json.dumps(dict(payload, capabilities=bad)))

    @patch("scripts.runtime_probe.subprocess.run")
    def test_host_is_an_alias_not_a_command(self, run):
        for alias in ["-V", "a b", "dev;echo", ""]:
            with self.assertRaises(ValueError):
                probe.read_health(alias, 39481)
        run.assert_not_called()
        probe.read_health("dev-box", 39481)
        args = run.call_args.args[0]
        self.assertIn("-oStrictHostKeyChecking=yes", args)
        self.assertEqual(args[-2], "dev-box")
        self.assertTrue(args[-1].endswith("http://127.0.0.1:39481/health"))

    def test_loopback_and_missing_runtime(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from threading import Thread

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200 if self.path == "/health" else 404)
                self.end_headers()
                self.wfile.write(json.dumps(dict(ok=True, headless=True, capabilities=dict(
                    schemaVersion=1, gateway=True, agentRuntime=False, taskScheduler=False
                ))).encode())

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            server.timeout = 5
            worker = Thread(target=server.handle_request)
            worker.start()
            with patch("sys.argv", ["probe", "--port", str(server.server_port), "--require", "agentRuntime"]):
                self.assertEqual(probe.main(), 3)
            worker.join()
