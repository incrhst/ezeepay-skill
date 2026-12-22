"""Checks scripts/ezeepay.py against the shared vectors and a local stand-in for EzeePay.

Run from the repository root:  python3 -m unittest discover -s test -v
"""

import json
import sys
import threading
import unittest
import urllib.parse
from datetime import date
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skills" / "ezeepay" / "scripts"))

import ezeepay  # noqa: E402

VECTORS = json.loads((ROOT / "skills" / "ezeepay" / "references" / "test-vectors.json").read_text())
SECRET = VECTORS["postback_secret"]
HASH_SECRET = VECTORS["hash_secret"]


class Vectors(unittest.TestCase):
    def test_signatures_and_urls(self):
        for case in VECTORS["signatures"]:
            self.assertEqual(ezeepay.postback_signature(SECRET, case["ref"]), case["signature"])
            self.assertEqual(ezeepay.postback_url("https://shop.example/ezeepay/postback/", case["ref"], SECRET), case["url"])
            self.assertTrue(ezeepay.verify_postback_signature(SECRET, case["ref"], case["signature"]))

    def test_tags(self):
        for case in VECTORS["tags"]:
            self.assertEqual(ezeepay.tagged_order_id(HASH_SECRET, case["order_id"]), case["tagged"])
            self.assertEqual(ezeepay.verify_tagged_order_id(HASH_SECRET, case["tagged"]), case["order_id"])
            self.assertIsNone(ezeepay.verify_tagged_order_id(HASH_SECRET, case["order_id"]))
            self.assertIsNone(ezeepay.verify_tagged_order_id(HASH_SECRET, case["order_id"] + ":000000000000"))

    def test_amounts(self):
        for case in VECTORS["amounts"]:
            with self.subTest(case=case):
                if case.get("error"):
                    with self.assertRaises(ezeepay.EzeePayError):
                        ezeepay.format_amount(case["amount"], case["currency"])
                else:
                    self.assertEqual(ezeepay.format_amount(case["amount"], case["currency"]), case["sends"])

    def test_postbacks(self):
        for case in VECTORS["postbacks"]:
            self.assertEqual(ezeepay.parse_postback(case["body"]), case["parsed"])

    def test_judgements(self):
        for case in VECTORS["judgements"]:
            with self.subTest(case=case["case"]):
                verdict = ezeepay.judge_postback(SECRET, case["ref"], case["signature"], case["body"])
                self.assertEqual(verdict["action"], case["action"])


    def test_purposes(self):
        for case in VECTORS["purposes"]:
            self.assertEqual(ezeepay.postback_signature(SECRET, case["ref"], case["purpose"]), case["signature"])
            for other in VECTORS["purposes"]:
                self.assertEqual(
                    ezeepay.verify_postback_signature(SECRET, case["ref"], case["signature"], other["purpose"]),
                    case is other)

    def test_hmac(self):
        for case in VECTORS["hmac"]:
            with self.subTest(case=case["case"]):
                headers = {"ezpmnts-signature": case["header"]} if case["header"] else {}
                args = (case["body"].encode(), headers, case["content_type"])
                self.assertEqual(
                    ezeepay.verify_hmac(VECTORS["hmac_secret"], *args),
                    {"valid": case["valid"], "found": case["found"], "signed": case["signed"]})
                self.assertFalse(ezeepay.verify_hmac("", *args)["valid"])
                self.assertFalse(ezeepay.verify_hmac("another secret", *args)["valid"])

    def test_subscription_judgements(self):
        for case in VECTORS["subscription_judgements"]:
            with self.subTest(case=case["case"]):
                verdict = ezeepay.judge_subscription_postback(SECRET, case["ref"], case["signature"], case["body"])
                self.assertEqual(verdict["action"], case["action"])

    def test_end_dates(self):
        for case in VECTORS["end_dates"]:
            with self.subTest(case=case):
                today = date.fromisoformat(case["today"])
                if case.get("error"):
                    with self.assertRaises(ezeepay.EzeePayError):
                        ezeepay.format_end_date(case["end"], today)
                else:
                    self.assertEqual(ezeepay.format_end_date(case["end"], today), case["sends"])

    def test_cancellation_notice(self):
        signature = VECTORS["purposes"][2]["signature"]
        body = {"cancellation_date": "2026-12-22 10:00:00", "transaction_number": "T1", "order_id": "EZ-1"}
        notice = ezeepay.judge_cancellation(SECRET, "SUB-1", signature, body)
        self.assertEqual((notice["action"], notice["transaction_number"]), ("cancelled", "T1"))
        self.assertEqual(ezeepay.judge_cancellation(SECRET, "SUB-1", "x", body)["action"], "ignore")


class Signatures(unittest.TestCase):
    def test_nothing_verifies_without_a_secret(self):
        ref = VECTORS["signatures"][0]["ref"]
        self.assertFalse(ezeepay.verify_postback_signature("", ref, VECTORS["signatures"][0]["signature"]))
        self.assertFalse(ezeepay.verify_postback_signature(SECRET, ref, ""))
        self.assertFalse(ezeepay.verify_postback_signature(SECRET, ref, "é" * 32))
        with self.assertRaises(ezeepay.EzeePayError):
            ezeepay.postback_signature("", ref)

    def test_postback_url_refuses_http_and_unsafe_refs(self):
        with self.assertRaises(ezeepay.EzeePayError):
            ezeepay.postback_url("http://shop.example/ezeepay/postback", "ORD-1", SECRET)
        for ref in ("", "a/b", "a b", "a?b", "x" * 51):
            with self.assertRaises(ezeepay.EzeePayError):
                ezeepay.postback_url("https://shop.example/ezeepay/postback", ref, SECRET)

    def test_tagged_order_id_respects_the_limit(self):
        self.assertEqual(len(ezeepay.tagged_order_id(HASH_SECRET, "0b5c6f1e-3a7d-4b8e-9c2f-1d2e3f4a5b6c")), 49)
        with self.assertRaises(ezeepay.EzeePayError):
            ezeepay.tagged_order_id(HASH_SECRET, "x" * 38)


class Form(unittest.TestCase):
    def test_values_are_escaped(self):
        form = ezeepay.checkout_form_html(
            checkout_url=ezeepay.URLS["sandbox"]["checkout"], token="tok", amount="1500", currency="JMD",
            order_id="ORD-1", customer_name='Ann "<script>alert(1)</script>', email_address="ann@example.com",
        )
        self.assertNotIn("<script>alert(1)</script>", form)
        self.assertIn("&lt;script&gt;", form)
        self.assertIn('action="https://secure-test.ezeepayments.com"', form)
        for name in ("token", "amount", "currency", "order_id", "customer_name", "email_address", "platform"):
            self.assertIn(f'name="{name}"', form)
        self.assertIn('.submit()', form)

    def test_no_auto_submit(self):
        form = ezeepay.checkout_form_html(
            checkout_url="https://secure.ezeepayments.com", token="t", amount="20.57", currency="USD",
            order_id="ORD-1", customer_name="Ann", email_address="ann@example.com", auto_submit=False,
        )
        self.assertNotIn("<script>", form)
        self.assertIn("<button", form)
        self.assertNotIn("recurring", form)

    def test_subscription_fields(self):
        form = ezeepay.checkout_form_html(
            checkout_url="https://secure.ezeepayments.com", token="t", amount="5000", currency="JMD",
            order_id="ORD-1", customer_name="Ann", email_address="ann@example.com", subscription_id="39",
        )
        self.assertIn('name="recurring" value="true"', form)
        self.assertIn('name="subscription_id" value="39"', form)


class FakeEzeePay(BaseHTTPRequestHandler):
    reply: tuple = (200, {"result": {"status": 1, "message": "Success", "token": "tok-123"}})
    seen: dict = {}

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length", 0))
        FakeEzeePay.seen = {
            "path": self.path,
            "headers": {k.lower(): v for k, v in self.headers.items()},
            "form": dict(urllib.parse.parse_qsl(self.rfile.read(length).decode())),
        }
        status, body = FakeEzeePay.reply
        payload = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):  # noqa: N802
        self.send_response(FakeEzeePay.reply[0])
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, format, *args):  # noqa: A002
        pass


class TokenRequest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), FakeEzeePay)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.real = dict(ezeepay.URLS["sandbox"])
        ezeepay.URLS["sandbox"]["token"] = f"http://127.0.0.1:{cls.server.server_port}/v1/custom_token/"
        ezeepay.URLS["sandbox"]["api"] = f"http://127.0.0.1:{cls.server.server_port}/v1.1/"

    @classmethod
    def tearDownClass(cls):
        ezeepay.URLS["sandbox"].update(cls.real)
        cls.server.shutdown()
        cls.server.server_close()

    def ask(self, **overrides):
        args = dict(
            licence_key="key-abc", env="sandbox", amount="1500", currency="jmd", order_id="ORD-1",
            post_back_url=ezeepay.postback_url("https://shop.example/ezeepay/postback", "ORD-1", SECRET),
            return_url="https://shop.example/pay/done", cancel_url="https://shop.example/pay/done?cancelled=1",
        )
        args.update(overrides)
        return ezeepay.request_token(**args)

    def test_granted(self):
        FakeEzeePay.reply = (200, {"result": {"status": 1, "message": "Success", "token": "tok-123"}})
        granted = self.ask()
        self.assertEqual(granted, {
            "token": "tok-123", "amount": "1500", "currency": "JMD", "order_id": "ORD-1",
            "checkout_url": "https://secure-test.ezeepayments.com",
        })
        seen = FakeEzeePay.seen
        self.assertEqual(seen["headers"]["licence_key"], "key-abc")
        self.assertEqual(seen["headers"]["site"], "https://test.com")
        self.assertEqual(seen["headers"]["content-type"], "application/x-www-form-urlencoded")
        self.assertEqual(seen["form"]["amount"], "1500")
        self.assertEqual(seen["form"]["currency"], "JMD")
        self.assertEqual(seen["form"]["order_id"], "ORD-1")
        self.assertTrue(seen["form"]["post_back_url"].startswith("https://shop.example/ezeepay/postback/ORD-1/"))

    def test_usd_keeps_its_cents_and_a_stored_site_wins(self):
        FakeEzeePay.reply = (200, {"result": {"status": 1, "token": "tok-usd"}})
        granted = self.ask(amount="525.67", currency="USD", site="https://shop.example/")
        self.assertEqual(granted["amount"], "525.67")
        self.assertEqual(FakeEzeePay.seen["form"]["amount"], "525.67")
        self.assertEqual(FakeEzeePay.seen["headers"]["site"], "https://shop.example")

    def test_refused(self):
        FakeEzeePay.reply = (200, {"result": {"status": 0, "message": "invalid site address"}})
        with self.assertRaises(ezeepay.EzeePayError) as caught:
            self.ask()
        self.assertEqual(caught.exception.kind, "refused")
        self.assertIn("invalid site address", str(caught.exception))
        self.assertNotIn("key-abc", str(caught.exception))

    def test_down(self):
        for status in (502, 503, 504):
            FakeEzeePay.reply = (status, b"<html>Bad gateway</html>")
            with self.assertRaises(ezeepay.EzeePayError) as caught:
                self.ask()
            self.assertEqual(caught.exception.kind, "unavailable")

    def test_not_json(self):
        FakeEzeePay.reply = (200, b"<html>maintenance</html>")
        with self.assertRaises(ezeepay.EzeePayError) as caught:
            self.ask()
        self.assertEqual(caught.exception.kind, "refused")

    def test_bad_input_never_reaches_ezeepay(self):
        FakeEzeePay.seen = {}
        for overrides in (
            {"amount": "999"}, {"amount": "1500.50"}, {"order_id": "x" * 51}, {"licence_key": ""},
            {"return_url": "http://shop.example/done"}, {"currency": "EUR"}, {"env": "production"},
        ):
            with self.subTest(overrides=overrides):
                with self.assertRaises(ezeepay.EzeePayError) as caught:
                    self.ask(**overrides)
                self.assertEqual(caught.exception.kind, "invalid")
        self.assertEqual(FakeEzeePay.seen, {})

    def test_live_needs_a_registered_site(self):
        with self.assertRaises(ezeepay.EzeePayError):
            ezeepay.site_header("live")
        self.assertEqual(ezeepay.site_header("live", "https://shop.example/"), "https://shop.example")
        self.assertEqual(ezeepay.site_header("sandbox"), "https://test.com")

    ACCOUNT = dict(licence_key="key-abc", env="sandbox")

    def test_transaction_status(self):
        for text, state in (("Approved", "approved"), ("Failed", "failed"), ("Pending", "unknown")):
            FakeEzeePay.reply = (200, {"result": {"status": 1, "transaction_status": text, "response_message": "m"}})
            self.assertEqual(ezeepay.transaction_status(**self.ACCOUNT, token="tok"), {"state": state, "message": "m"})
        self.assertEqual(FakeEzeePay.seen["path"], "/v1.1/transaction/status/")
        self.assertEqual(FakeEzeePay.seen["form"], {"token": "tok"})
        FakeEzeePay.reply = (200, {"result": {"status": 0, "message": "not found"}})
        with self.assertRaises(ezeepay.EzeePayError) as caught:
            ezeepay.transaction_status(**self.ACCOUNT, token="tok")
        self.assertEqual(caught.exception.kind, "refused")

    def test_replay(self):
        FakeEzeePay.reply = (200, {"result": {"status": 1, "message": "replay postback successful"}})
        ezeepay.replay_postback(**self.ACCOUNT, token="tok")
        self.assertEqual(FakeEzeePay.seen["path"], "/v1.1/replay_postback/")

    def test_create_subscription(self):
        FakeEzeePay.reply = (200, {"result": {"status": 1, "subscription_id": "39"}})
        made = ezeepay.create_subscription(
            **self.ACCOUNT, amount=5000, currency="jmd", frequency="monthly", end_date="2099-12-31",
            post_back_url="https://shop.example/s", cancellation_notification_url="https://shop.example/c")
        self.assertEqual(made, {"subscription_id": "39", "amount": "5000", "currency": "JMD", "frequency": "monthly"})
        self.assertEqual(FakeEzeePay.seen["path"], "/v1.1/subscription/create/")
        self.assertEqual(FakeEzeePay.seen["form"], {
            "amount": "5000", "currency": "JMD", "frequency": "monthly", "end_date": "31/12/2099",
            "post_back_url": "https://shop.example/s", "cancellation_notification_url": "https://shop.example/c"})
        FakeEzeePay.seen = {}
        for bad in ({"frequency": "month"}, {"post_back_url": "http://shop.example/s"}, {"end_date": "2020-01-01"}):
            with self.assertRaises(ezeepay.EzeePayError):
                ezeepay.create_subscription(**{**self.ACCOUNT, "amount": 5000, "currency": "JMD",
                                               "frequency": "monthly", **bad})
        self.assertEqual(FakeEzeePay.seen, {})

    def test_a_message_can_be_an_object(self):
        FakeEzeePay.reply = (200, {"result": {"status": 0, "message": {"frequency": "not allowed"}}})
        with self.assertRaisesRegex(ezeepay.EzeePayError, "frequency: not allowed"):
            ezeepay.create_subscription(**self.ACCOUNT, amount=5000, currency="JMD", frequency="daily")

    def test_subscription_status_and_cancel(self):
        for text, state in (("Active", "active"), ("Cancelled by user", "cancelled"), ("Ended", "ended"), ("?", "unknown")):
            FakeEzeePay.reply = (200, {"result": {"status": 1, "message": text}})
            self.assertEqual(ezeepay.subscription_status(**self.ACCOUNT, transaction_number="T1")["state"], state)
        self.assertEqual(FakeEzeePay.seen["form"], {"TransactionNumber": "T1"})
        FakeEzeePay.reply = (200, {"result": {"status": 1, "message": "Cancel subscription was successful."}})
        self.assertIn("successful", ezeepay.cancel_subscription(**self.ACCOUNT, transaction_number="T1"))
        self.assertEqual(FakeEzeePay.seen["path"], "/v1.1/subscription/cancel/")
        FakeEzeePay.reply = (503, b"")
        with self.assertRaises(ezeepay.EzeePayError) as caught:
            ezeepay.cancel_subscription(**self.ACCOUNT, transaction_number="T1")
        self.assertEqual(caught.exception.kind, "unavailable")

    def test_health(self):
        FakeEzeePay.reply = (200, {})
        self.assertTrue(ezeepay.gateway_health("sandbox")["available"])
        FakeEzeePay.reply = (405, {})
        self.assertTrue(ezeepay.gateway_health("sandbox")["available"])
        FakeEzeePay.reply = (503, {})
        self.assertFalse(ezeepay.gateway_health("sandbox")["available"])


if __name__ == "__main__":
    unittest.main()
