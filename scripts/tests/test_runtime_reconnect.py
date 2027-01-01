import base64
import hashlib
import io
import json
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch

from scripts import runtime_reconnect


class ReconnectTest(unittest.TestCase):
    def run_job(self, mode):
        actions = []

        def exchange(argv, **kwargs):
            action, job, key = argv[4:7]
            actions.append(action)
            n = len(actions)
            chunk = b"private" if n == 1 else b""
            result = dict(id=key, job=job, status="running" if n == 1 else "succeeded",
                          outputBase64=base64.b64encode(chunk).decode(), nextCursor=7,
                          exitCode=0, startedAt=2, finishedAt=8, more=False)
            if n == 3:
                result.update(mode)
            return SimpleNamespace(stdout=json.dumps(result).encode())

        output = io.StringIO()
        with patch.object(runtime_reconnect.subprocess, "run", exchange), \
                patch.object(runtime_reconnect.time, "sleep") as pause, redirect_stdout(output):
            report = runtime_reconnect.verify("alias", "demo", hashlib.sha256(b"private").hexdigest())
        pause.assert_called_once_with(1801)
        self.assertEqual(actions, ["start", "start"] + ["status"] * 19)
        self.assertNotIn("private", output.getvalue())
        self.assertTrue(report["outputMatches"])

    def test_disconnect_and_retry_without_printing_logs(self):
        self.run_job({})

    def test_rejects_reexecution_inconsistent_log_or_different_task(self):
        for changed in (dict(startedAt=3), dict(id="other"), dict(nextCursor=8), dict(exitCode=1)):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                self.run_job(changed)
