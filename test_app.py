import os
import socket
import subprocess
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Thread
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
        self.assertIn(b"<svg", self.send("/assets/step-active.svg", raw=True))
        self.assertGreater(len(self.send("/assets/Manrope.ttf", raw=True)), 10000)
        case_id = self.send("/api/c", app.PROFILE["demo"])["id"]
        path = "/api/c/" + case_id
        self.assertIn(b'id="app"', self.send("/c/" + case_id, raw=True))
        selection = {"text": "Разъём меняйте. Батарею оставьте как есть."}
        state = self.send(path + "/message", {"text": "Что показала диагностика?"})
        self.assertEqual(state["messages"][-1]["text"], app.PROFILE["demo"]["diagnosis"])
        self.assertIn("at", state["messages"][-1])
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

    def test_budget_question_stops_payment_and_catalog_sets_the_price(self):
        source = self.send("/api/profile")["catalog"][0]
        # A submitted amount is ignored when the workshop selected a catalog entry.
        case_id = self.send("/api/c", {**app.PROFILE["demo"],
            "items": [{"catalog_id": source["id"], "name": "Другая цена", "cents": 1}]})["id"]
        path = "/api/c/" + case_id
        self.assertEqual(self.send(path)["items"][0]["cents"], source["cents"])
        result = self.send(path + "/message", {"text": "Заменим разъём, если уложимся в 3 000 ₽."})
        self.assertEqual(result["state"], "OPEN")
        self.assertEqual(result["clarification"]["kind"], "budget_scope")
        self.assertEqual(result["clarification"]["total"], 350000)
        self.assertEqual(result["clarification"]["due"], 250000)
        result = self.send(path + "/message", {"text": "Лимит на доплату."})
        self.assertEqual(result["state"], "OPEN")
        self.assertNotIn("draft", result)
        self.assertIn("укладывается", result["messages"][-1]["text"])
        self.assertEqual(self.send("/api/workshop")[0]["create_calls"], 0)
        self.assertTrue(self.send("/api/workshop")[0]["clarifying"])

    def test_second_workshop_profile_is_used_at_startup(self):
        profile_path = app.ROOT / f"test-profile-{uuid4().hex}.json"
        self.addCleanup(profile_path.unlink, missing_ok=True)
        new_profile = {**app.PROFILE, "name": "Профиль телефонов", "catalog": [
            {"id": "display", "name": "Замена дисплея", "keyword": "дисплей", "cents": 790000}
        ]}
        profile_path.write_text(app.encode(new_profile), encoding="utf-8")
        self.stop(self.process)
        self.env["WORKSHOP_PROFILE"] = str(profile_path)
        self.start()
        profile = self.send("/api/profile")
        self.assertEqual(profile["name"], new_profile["name"])
        self.assertEqual(profile["catalog"], new_profile["catalog"])
        case_id = self.send("/api/c", {"device": "Телефон", "diagnosis": "Повреждён дисплей",
                                      "items": [{"catalog_id": "display"}]})["id"]
        selection = self.send("/api/c/" + case_id + "/message", {"text": "Дисплей меняйте."})
        self.assertEqual(selection["draft"]["due"], 790000)

    def test_mock_finance_payments_and_post_paid_chat(self):
        case_id = self.send("/api/c", {**app.PROFILE["demo"], "deposit": 100000})["id"]
        path = "/api/c/" + case_id
        draft = self.send(path + "/message", {"text": "Разъём меняйте."})["draft"]
        self.send(path + "/confirm", {"draft_id": draft["id"], "contact": "client@example.com"})
        self.send(path + "/simulate", {})
        paid = self.send(path + "/check", {})
        self.assertEqual(paid["state"], "PAID")

        followup = self.send(path + "/message", {"text": "Когда можно забрать устройство?"})
        self.assertEqual(followup["state"], "PAID")
        self.assertGreater(len(followup["messages"]), len(paid["messages"]))

        self.assertEqual(self.send("/api/payments"), [])
        finance = self.send("/api/finance")
        self.assertEqual(finance["mode"], "mock")
        self.assertEqual(finance["payments_cents"], 250000)
        self.assertEqual(finance["payments"][0]["client_contact"], "client@example.com")

        with self.assertRaises(HTTPError) as err:
            self.send("/api/refund", {"payment_id": "mock-1", "cents": 10000})
        self.assertEqual(err.exception.code, 409)
        workshop_row = self.send("/api/workshop")[0]
        self.assertIn("create_payment", workshop_row["mcp_trace"])
        self.assertIn("get_payment", workshop_row["mcp_trace"])


class ProviderFailure(unittest.TestCase):
    def test_refund_after_draft_is_saved_and_blocks_stale_confirmation(self):
        db = app.ROOT / f"test-{uuid4().hex}.sqlite3"
        self.addCleanup(db.unlink, missing_ok=True)
        calls = []
        refunds = {"items": []}

        class FakeMCP:
            def __init__(self, _token):
                pass

            def prepare(self, _name, _args):
                pass

            def call(self, name, args):
                calls.append(name)
                if name == "get_payment":
                    return {"id": args["id"], "status": "succeeded", "amount": app.money(100000)}
                if name == "get_refunds":
                    if refunds.get("timeout"):
                        raise TimeoutError()
                    return refunds
                raise AssertionError(name)

        with app.ThreadingHTTPServer(("127.0.0.1", 0), app.Handler) as server, patch.multiple(
                app, DB=str(db), PORT=server.server_port, MODE="live", MCPClient=FakeMCP, AI_KEY="",
                PROFILE={**app.PROFILE, "receipt": {"enabled": False}}):
            app.init()
            worker = Thread(target=server.serve_forever)
            worker.start()
            self.port = server.server_port
            send = LocalFlow.send.__get__(self)
            try:
                case_id = send("/api/c", {**app.PROFILE["demo"], "deposit_id": "test-diagnostic"})["id"]
                path = "/api/c/" + case_id
                draft = send(path + "/message", {"text": "Разъём меняйте."})["draft"]
                consent = {"draft_id": draft["id"]}

                for incomplete in ({"timeout": True}, {"items": [{}]}, {"items": [], "next_cursor": "more"}):
                    with self.subTest(incomplete=incomplete):
                        refunds.clear()
                        refunds.update(incomplete)
                        with self.assertRaises(HTTPError) as response:
                            send(path + "/confirm", consent)
                        self.assertEqual(response.exception.code, 409)
                        error = app.json.load(response.exception)["error"]
                        self.assertIn("Не удалось проверить диагностику", error)
                        self.assertEqual(send(path)["draft"]["id"], draft["id"])
                        self.assertEqual(send("/api/workshop")[0]["create_calls"], 0)

                refunds.clear()
                refunds["items"] = [{"id": "test-refund", "payment_id": "test-diagnostic"}]
                with self.assertRaises(HTTPError) as response:
                    send(path + "/confirm", consent)
                self.assertEqual(response.exception.code, 409)
                reason = app.json.load(response.exception)["error"]
                self.assertIn("найден возврат", reason)
                reloaded = send(path)
                self.assertEqual(reloaded["state"], "REVIEW")
                self.assertNotIn("draft", reloaded)
                self.assertNotIn("attempt", reloaded)
                listing = send("/api/workshop")[0]
                self.assertEqual(listing["state"], "REVIEW")
                self.assertEqual(listing["review_reason"], reason)
                self.assertEqual(listing["create_calls"], 0)
                self.assertEqual(send(path + "/confirm", consent)["state"], "REVIEW")
                self.assertNotIn("create_payment", calls)
            finally:
                server.shutdown()
                worker.join()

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

    def test_mcp_tool_rejection_keeps_draft_and_yoomoney_url_is_accepted(self):
        self.assertEqual(
            app.checkout_url({"confirmation_url": "https://yoomoney.ru/checkout/payments/v2/contract?orderId=1"}),
            "https://yoomoney.ru/checkout/payments/v2/contract?orderId=1",
        )
        self.assertIsNone(app.checkout_url({"confirmation_url": "https://evil.example/pay"}))

        class RejectingMCP:
            def __init__(self, _token):
                pass

            def prepare(self, _name, _args):
                pass

            def call(self, _name, _args):
                raise app.MCPToolError("invalid_request")

        db = app.ROOT / f"test-{uuid4().hex}.sqlite3"
        self.addCleanup(db.unlink, missing_ok=True)
        with patch.multiple(app, DB=str(db), MODE="live", MCPClient=RejectingMCP, AI_KEY=""):
            app.init()
            case_id = app.create({**app.PROFILE["demo"], "deposit": 0})
            rev, case = app.read(case_id)
            app.message(case_id, case, rev, {"text": "Разъём меняйте."})
            rev, case = app.read(case_id)
            consent = {"draft_id": case["draft"]["id"], "contact": "sample@example.com"}
            with self.assertRaises(app.Problem):
                app.confirm(case_id, case, rev, consent)
            _, reloaded = app.read(case_id)
            self.assertEqual(reloaded["state"], "DRAFT")
            self.assertNotIn("attempt", reloaded)

    def test_finance_summary_and_issue_refund_with_mock_mcp(self):
        pid = "32a64a47-000f-5001-9000-1a22f9cf760e"
        refund_calls = []

        class FinanceMCP:
            def __init__(self, _token):
                pass

            def prepare(self, _name, _args):
                pass

            def call(self, name, args):
                if name == "get_payments":
                    return {"items": [{"id": pid, "status": "succeeded", "amount": {"value": "1000.00", "currency": "RUB"}, "description": "Диагностика"}]}
                if name == "get_payment":
                    return {"id": pid, "status": "succeeded", "amount": {"value": "1000.00", "currency": "RUB"}}
                if name == "get_refunds":
                    return {"items": [{"id": "ref-1", "payment_id": pid, "status": "succeeded", "amount": {"value": "300.00", "currency": "RUB"}}]}
                if name == "get_receipts":
                    return {"items": [{"id": "rec-1", "payment_id": pid, "status": "succeeded"}]}
                if name == "create_refund":
                    refund_calls.append(args)
                    return {"id": "ref-2", "payment_id": pid, "status": "succeeded", "amount": args["amount"]}
                raise AssertionError(name)

        with patch.multiple(app, MODE="live", TOKEN="tok", MCPClient=FinanceMCP):
            summary = app.finance_summary()
            self.assertEqual(summary["payments_cents"], 100000)
            self.assertEqual(summary["refunds_cents"], 30000)
            self.assertEqual(summary["net_cents"], 70000)
            self.assertEqual(summary["payments"][0]["receipt_status"], "succeeded")
            with self.assertRaises(app.Problem):
                app.issue_refund({"payment_id": pid, "cents": 80000, "reason": "Лишнее", "contact": "a@b.ru"})
            res = app.issue_refund({"payment_id": pid, "cents": 70000, "reason": "Возврат остатка", "contact": "a@b.ru"})
            self.assertEqual(res["id"], "ref-2")
            self.assertEqual(refund_calls[0]["amount"], {"value": "700.00", "currency": "RUB"})

    def test_finance_summary_includes_saved_client_contact_and_refund_validation(self):
        pid = "32a64a47-000f-5001-9000-1a22f9cf760e"

        class LiveFlowMCP:
            def __init__(self, _token):
                pass

            def prepare(self, _name, _args):
                pass

            def call(self, name, args):
                if name == "create_payment":
                    return {"id": pid, "status": "pending", "confirmation_url": "https://yoomoney.ru/checkout/1"}
                if name == "get_payment":
                    return {"id": pid, "status": "succeeded", "amount": {"value": "3500.00", "currency": "RUB"}}
                if name == "get_payments":
                    return {"items": [{"id": pid, "status": "succeeded", "amount": {"value": "3500.00", "currency": "RUB"}}]}
                if name in ("get_refunds", "get_receipts"):
                    return {"items": []}
                raise AssertionError(name)

        db = app.ROOT / f"test-{uuid4().hex}.sqlite3"
        self.addCleanup(db.unlink, missing_ok=True)
        with patch.multiple(app, DB=str(db), MODE="live", TOKEN="tok", MCPClient=LiveFlowMCP, AI_KEY=""):
            app.init()
            case_id = app.create({**app.PROFILE["demo"], "deposit": 0})
            rev, case = app.read(case_id)
            app.message(case_id, case, rev, {"text": "Разъём меняйте."})
            rev, case = app.read(case_id)
            app.confirm(case_id, case, rev, {"draft_id": case["draft"]["id"], "contact": "ivan@example.com"})
            rev, case = app.read(case_id)
            app.check(case_id, case, rev)

            summary = app.finance_summary()
            self.assertEqual(summary["payments"][0]["client_contact"], "ivan@example.com")
            with self.assertRaises(app.Problem):
                app.issue_refund({"payment_id": "", "cents": 10000})
            with self.assertRaises(app.Problem):
                app.issue_refund({"payment_id": pid, "cents": 0})


if __name__ == "__main__":
    unittest.main()
