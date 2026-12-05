import os
import socket
import subprocess
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from uuid import uuid4
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import app


class LocalFlow(unittest.TestCase):
    def setUp(self):
        db = app.ROOT / f"test-{uuid4().hex}.sqlite3"
        self.addCleanup(db.unlink, missing_ok=True)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.env = {**os.environ, "PORT": str(self.port),
                    "REPAIR_DB": str(db),
                    "PAYMENT_MODE": "mock", "ROUTERAI_API_KEY": "", "ROUTERAI_MODEL": ""}
        self.start()

    def start(self):
        process = subprocess.Popen([sys.executable, "app.py"], env=self.env, stdout=subprocess.DEVNULL)
        self.addCleanup(self.stop, process)
        self.process = process
        for _ in range(50):
            if process.poll() is not None:
                self.fail("Server stopped during startup")
            try:
                self.send("/api/profile")
                return
            except OSError:
                time.sleep(.04)
        self.fail("Server failed to start")

    @staticmethod
    def stop(process):
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)

    def send(self, path, body=None, raw=False):
        request = Request(f"http://127.0.0.1:{self.port}{path}",
                          data=app.encode(body).encode() if body is not None else None,
                          headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=2) as response:
            payload = response.read()
        return payload if raw else app.json.loads(payload)

    def test_browser_endpoints_and_persistent_payment(self):
        self.assertIn(b'id="app"', self.send("/", raw=True))
        self.assertIn(b"function client", self.send("/app.js", raw=True))
        case_id = self.send("/api/c", app.PROFILE["demo"])["id"]
        path = "/api/c/" + case_id
        self.assertIn(b'id="app"', self.send("/c/" + case_id, raw=True))
        selection = {"text": "Разъём меняйте. Батарею оставьте как есть."}
        state = self.send(path + "/message", {"text": "Что показала диагностика?"})
        self.assertEqual(state["messages"][-1]["text"], app.PROFILE["demo"]["diagnosis"])
        state = self.send(path + "/message", selection)
        self.assertEqual(state["draft"]["due"], 250000)
        stale = state["draft"]["id"]
        stopped = self.send(path + "/message", {"text": "Замените разъём, если не дороже 3 000 ₽."})
        self.assertEqual(stopped["state"], "OPEN")
        with self.assertRaises(HTTPError) as response:
            self.send(path + "/confirm", {"draft_id": stale})
        self.assertEqual(response.exception.code, 409)
        self.assertEqual(self.send("/api/workshop")[0]["create_calls"], 0)

        draft = self.send(path + "/message", selection)["draft"]
        def confirm():
            try:
                self.send(path + "/confirm", {"draft_id": draft["id"]})
            except HTTPError as error:
                self.assertEqual(error.code, 409)
        with ThreadPoolExecutor(2) as executor:
            list(executor.map(lambda _: confirm(), range(2)))
        self.stop(self.process)
        self.start()
        self.send(path + "/confirm", {"draft_id": draft["id"]})
        self.assertEqual(self.send(path + "/check", {})["state"], "PENDING")
        self.assertNotIn("order", self.send("/api/workshop")[0])
        self.send(path + "/simulate", {})
        paid = self.send(path + "/check", {})
        again = self.send(path + "/check", {})
        self.assertEqual(paid["state"], "PAID")
        self.assertEqual(paid["order"], again["order"])
        self.assertEqual(paid["order"], self.send("/api/workshop")[0]["order"])
        self.assertEqual(self.send("/api/workshop")[0]["create_calls"], 1)


class ProviderFailure(unittest.TestCase):
    def test_lost_create_response_prevents_retry_after_reload(self):
        class FakeMCP:
            def __init__(self, _token):
                pass

            def prepare(self, _name, _args):
                pass

            def call(self, name, args):
                self_calls.append((name, args))
                raise TimeoutError()

        self_calls = []
        db = app.ROOT / f"test-{uuid4().hex}.sqlite3"
        self.addCleanup(db.unlink, missing_ok=True)
        with patch.multiple(
                app, DB=str(db), MODE="live",
                MCPClient=FakeMCP, AI_KEY=""):
            app.init()
            case_id = app.create({**app.PROFILE["demo"], "deposit": 0})
            rev, case = app.read(case_id)
            app.message(case_id, case, rev, {"text": "Разъём меняйте."})
            rev, case = app.read(case_id)
            consent = {"draft_id": case["draft"]["id"], "contact": "sample@example.com"}
            app.confirm(case_id, case, rev, consent)
            rev, reloaded = app.read(case_id)
            self.assertEqual(reloaded["state"], "PAYMENT_CREATION_UNKNOWN")
            app.confirm(case_id, reloaded, rev, consent)
            self.assertEqual(len(self_calls), 1)
            self.assertEqual(self_calls[0][0], "create_payment")
            self.assertEqual(app.workshop()[0]["create_calls"], 1)
            self.assertNotIn("order", app.workshop()[0])


if __name__ == "__main__":
    unittest.main()
