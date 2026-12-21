#!/usr/bin/env python3
"""EzeePay reference implementation and probe. Python 3.9+, standard library only.

Copy the functions you need into a project, or run it from this skill's folder:

    python3 scripts/ezeepay.py health --env sandbox
    EZEEPAY_LICENCE_KEY=... python3 scripts/ezeepay.py probe --env sandbox --amount 1500 --currency JMD

`probe` asks EzeePay for a token and writes a small HTML page. Open that page in a
real browser and press the button: the checkout page is the only place that shows
whether the currency is switched on for the account and what the cardholder will
be charged. Nothing is charged unless someone enters a card and pays.

The licence key is read from an environment variable and is never printed.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any, Dict, Mapping, Optional

URLS = {
    "sandbox": {
        "token": "https://api-test.ezeepayments.com/v1/custom_token/",
        "checkout": "https://secure-test.ezeepayments.com",
    },
    "live": {
        "token": "https://api.ezeepayments.com/v1/custom_token/",
        "checkout": "https://secure.ezeepayments.com",
    },
}
SANDBOX_SITE = "https://test.com"   # the sandbox refuses any other `site` header
ORDER_ID_MAX = 50                   # EzeePay's limit on order_id
JMD_MINIMUM = 1000                  # EzeePay's documented minimum for JMD
CURRENCIES = ("JMD", "USD")
REF_PATTERN = re.compile(r"[A-Za-z0-9._:-]{1,50}")


class EzeePayError(Exception):
    """A token request that cannot be made or was not granted.

    kind is "invalid" (your input; EzeePay was not called), "refused" (EzeePay
    answered without a token) or "unavailable" (no usable answer: treat the
    gateway as down, offer another payment method and alert someone).
    """

    def __init__(self, message: str, kind: str = "invalid", status: Optional[int] = None):
        super().__init__(message)
        self.kind = kind
        self.status = status


# ── Amounts ────────────────────────────────────────────────────────────────


def format_amount(amount: Any, currency: str) -> str:
    """The `amount` string EzeePay expects, for the token request and the form.

    JMD is whole dollars ("1500"). USD keeps its cents ("20.57"); a whole USD
    amount goes without decimals ("20"). Never cents as an integer.

    A JMD amount with cents is refused here instead of being cut: round the
    order total to whole dollars when you price it, so the amount shown, the
    amount stored and the amount charged are the same number.
    """
    cur = (currency or "").strip().upper()
    if cur not in CURRENCIES:
        raise EzeePayError(f"EzeePay is only known to take JMD and USD, not {currency!r}")
    try:
        value = Decimal(str(amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    except (InvalidOperation, ValueError):
        raise EzeePayError(f"{amount!r} is not an amount") from None
    if not value.is_finite() or value <= 0:
        raise EzeePayError("The amount must be more than zero")
    whole = value == value.to_integral_value()
    if cur == "JMD":
        if not whole:
            raise EzeePayError(f"JMD amounts are whole dollars; got {value}. Round the order total when pricing it")
        if value < JMD_MINIMUM:
            raise EzeePayError(f"EzeePay's minimum is J${JMD_MINIMUM:,}; got J${int(value):,}")
    return str(int(value)) if whole else format(value, "f")


# ── The private postback URL ───────────────────────────────────────────────


def postback_signature(secret: str, ref: str) -> str:
    """32 hex characters that prove a postback came to a URL you issued.

    HMAC-SHA256 keyed with your postback secret over "ezeepay-postback:" + ref.
    """
    if not secret:
        raise EzeePayError("The postback secret is not set")
    if not ref:
        raise EzeePayError("The postback reference is empty")
    mac = hmac.new(secret.encode(), f"ezeepay-postback:{ref}".encode(), hashlib.sha256)
    return mac.hexdigest()[:32]


def verify_postback_signature(secret: str, ref: Optional[str], signature: Optional[str]) -> bool:
    """Constant-time check. False when anything is missing, the secret included."""
    if not secret or not ref or not signature:
        return False
    try:
        return hmac.compare_digest(postback_signature(secret, ref), str(signature))
    except (TypeError, EzeePayError):
        return False


def postback_url(handler_url: str, ref: str, secret: str) -> str:
    """`<handler_url>/<ref>/<signature>`: the post_back_url for one order or attempt.

    Treat the result as a secret. Send it only to EzeePay in the token request;
    never put it in a page, a redirect or a log line.
    """
    if not handler_url.lower().startswith("https://"):
        raise EzeePayError("The postback URL must be https: a redirect from http drops the POST body")
    if not REF_PATTERN.fullmatch(ref or ""):
        raise EzeePayError("The postback reference must be 1-50 of: letters, digits, . _ : -")
    return f"{handler_url.rstrip('/')}/{ref}/{postback_signature(secret, ref)}"


# ── Optional: a check code inside the order ID (as QRTick sends it) ────────


def order_tag(hash_secret: str, order_id: str) -> str:
    """12 hex characters: sha256(order_id + hash_secret). Kept for QRTick compatibility."""
    if not hash_secret:
        raise EzeePayError("The hash secret is not set")
    return hashlib.sha256(f"{order_id}{hash_secret}".encode()).hexdigest()[:12]


def tagged_order_id(hash_secret: str, order_id: str) -> str:
    """`<order_id>:<tag>`. A 36-character UUID gives 49 characters, inside the limit of 50."""
    tagged = f"{order_id}:{order_tag(hash_secret, order_id)}"
    if len(tagged) > ORDER_ID_MAX:
        raise EzeePayError(f"Order ID too long: {len(order_id)} characters, at most {ORDER_ID_MAX - 13} with a tag")
    return tagged


def verify_tagged_order_id(hash_secret: str, tagged: Optional[str]) -> Optional[str]:
    """The bare order ID when the tag is present and right, else None."""
    if not tagged or ":" not in tagged:
        return None
    order_id, tag = tagged.split(":", 1)
    try:
        ok = bool(order_id) and hmac.compare_digest(order_tag(hash_secret, order_id), tag)
    except (TypeError, EzeePayError):
        return None
    return order_id if ok else None


# ── Token request ──────────────────────────────────────────────────────────


def site_header(env: str, registered_site: Optional[str] = None) -> str:
    """The `site` header: the merchant's stored site, else test.com in the sandbox.

    Live has no fallback on purpose. Deriving it from the request's host breaks
    checkout the day the buyer-facing domain changes.
    """
    if registered_site:
        return registered_site.strip().rstrip("/")
    if env == "sandbox":
        return SANDBOX_SITE
    raise EzeePayError("Live needs the site address registered with EzeePay for this merchant account")


def request_token(
    *,
    licence_key: str,
    env: str,
    amount: Any,
    currency: str,
    order_id: str,
    post_back_url: str,
    return_url: str,
    cancel_url: str,
    site: Optional[str] = None,
    timeout: float = 12,
) -> Dict[str, str]:
    """Ask EzeePay for a one-time checkout token.

    Returns {"token", "amount", "currency", "order_id", "checkout_url"}; pass the
    same amount, currency and order_id to checkout_form_html. Raises EzeePayError.
    """
    if env not in URLS:
        raise EzeePayError('env must be "sandbox" or "live"')
    if not licence_key:
        raise EzeePayError("The licence key is not set")
    if not order_id or len(order_id) > ORDER_ID_MAX:
        raise EzeePayError(f"order_id must be 1-{ORDER_ID_MAX} characters")
    for name, url in (("post_back_url", post_back_url), ("return_url", return_url), ("cancel_url", cancel_url)):
        if not str(url).lower().startswith("https://"):
            raise EzeePayError(f"{name} must be https")
    cur = currency.strip().upper()
    sent_amount = format_amount(amount, cur)
    body = urllib.parse.urlencode({
        "amount": sent_amount,
        "currency": cur,
        "order_id": order_id,
        "post_back_url": post_back_url,
        "return_url": return_url,
        "cancel_url": cancel_url,
    }).encode()
    request = urllib.request.Request(
        URLS[env]["token"],
        data=body,
        method="POST",
        headers={
            "licence_key": licence_key,
            "site": site_header(env, site),
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "ezeepay-client/1.0",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status, text = response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        with err:
            status, text = err.code, err.read().decode("utf-8", "replace")
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        raise EzeePayError(f"EzeePay did not answer: {err}", "unavailable") from None
    if status >= 500:
        raise EzeePayError(f"EzeePay is down: HTTP {status}", "unavailable", status)
    try:
        result = json.loads(text).get("result")
    except (ValueError, AttributeError):
        result = None
    token = result.get("token") if isinstance(result, dict) else None
    if status != 200 or not token:
        message = (result or {}).get("message") if isinstance(result, dict) else None
        raise EzeePayError(f"EzeePay gave no token: HTTP {status} {message or text[:200]}".strip(), "refused", status)
    return {
        "token": str(token),
        "amount": sent_amount,
        "currency": cur,
        "order_id": order_id,
        "checkout_url": URLS[env]["checkout"],
    }


# ── Checkout form ──────────────────────────────────────────────────────────


def checkout_form_html(
    *,
    checkout_url: str,
    token: str,
    amount: str,
    currency: str,
    order_id: str,
    customer_name: str,
    email_address: str,
    auto_submit: bool = True,
) -> str:
    """The form that sends the buyer to EzeePay. Every value is HTML-escaped.

    amount, currency and order_id must be exactly what the token request sent.
    Put the result inside your own page; with auto_submit it posts on load and
    shows a button only when scripts are off.
    """
    fields = {
        "token": token,
        "amount": amount,
        "currency": currency,
        "order_id": order_id,
        "customer_name": customer_name,
        "email_address": email_address,
        "platform": "custom",
    }
    inputs = "\n".join(
        f'  <input type="hidden" name="{name}" value="{html.escape(str(value), quote=True)}">'
        for name, value in fields.items()
    )
    button = '<button type="submit">Continue to payment</button>'
    tail = (
        f"  <noscript>{button}</noscript>\n</form>\n"
        '<script>document.getElementById("ezeepay-checkout").submit()</script>'
        if auto_submit
        else f"  {button}\n</form>"
    )
    action = html.escape(checkout_url, quote=True)
    return f'<form id="ezeepay-checkout" method="POST" action="{action}">\n{inputs}\n{tail}\n'


# ── Postback ───────────────────────────────────────────────────────────────


def _first(data: Mapping[str, Any], *names: str) -> str:
    for name in names:
        value = data.get(name)
        if value is not None and str(value) != "":
            return str(value)
    return ""


def parse_postback(data: Mapping[str, Any]) -> Dict[str, Any]:
    """Read a postback body (JSON object or form fields) whatever its field names.

    paid is True only when ResponseCode is 1. A decline can arrive with no order ID.
    """
    code = _first(data, "ResponseCode", "response_code")
    try:
        paid = int(code) == 1
    except ValueError:
        paid = False
    return {
        "order_id": _first(data, "OrderID", "CustomOrderId", "order_id"),
        "paid": paid,
        "response_code": code,
        "transaction_number": _first(data, "TransactionNumber", "transaction_number"),
        "description": _first(data, "ResponseDescription", "response_description"),
    }


def judge_postback(secret: str, url_ref: Optional[str], url_signature: Optional[str],
                   data: Mapping[str, Any]) -> Dict[str, Any]:
    """Decide what a postback means. Pure: it reads no database and changes nothing.

    url_ref and url_signature are the two path segments of the private postback
    URL, and url_ref is the order_id you sent EzeePay for that payment.

    action is:
      "ignore"    not believable. Log it and answer 200. Change nothing.
      "paid"      record the transaction number, then fulfil the order once.
      "declined"  mark the order failed unless it is already paid.
    """
    parsed = parse_postback(data)
    verdict = {**parsed, "ref": url_ref or "", "action": "ignore", "reason": ""}
    if not verify_postback_signature(secret, url_ref, url_signature):
        verdict["reason"] = "not sent to a postback URL we issued"
        return verdict
    if parsed["order_id"] and parsed["order_id"] != url_ref:
        verdict["reason"] = "the body names a different order from the URL"
        return verdict
    verdict["action"] = "paid" if parsed["paid"] else "declined"
    return verdict


# ── Health ─────────────────────────────────────────────────────────────────


def gateway_health(env: str, timeout: float = 10) -> Dict[str, Any]:
    """A plain GET on the token URL. 502/503/504 or no answer means down."""
    started = time.time()
    request = urllib.request.Request(URLS[env]["token"], headers={"User-Agent": "ezeepay-client/1.0"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = response.status
    except urllib.error.HTTPError as err:
        with err:
            status = err.code
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        return {"available": False, "reason": str(err)}
    return {
        "available": status not in (502, 503, 504),
        "http_status": status,
        "latency_ms": round((time.time() - started) * 1000),
    }


# ── Command line ───────────────────────────────────────────────────────────


def _probe(args: argparse.Namespace) -> int:
    key = os.environ.get(args.key_env, "")
    if not key:
        print(f"Set {args.key_env} to the {args.env} licence key first.", file=sys.stderr)
        return 2
    order_id = f"probe-{int(time.time())}"
    callbacks = "https://example.com/ezeepay"
    try:
        granted = request_token(
            licence_key=key, env=args.env, amount=args.amount, currency=args.currency, order_id=order_id,
            post_back_url=postback_url(f"{callbacks}/postback", order_id, os.urandom(32).hex()),
            return_url=f"{callbacks}/return/{order_id}", cancel_url=f"{callbacks}/cancelled/{order_id}",
            site=args.site,
        )
    except EzeePayError as err:
        print(f"No token ({err.kind}): {err}")
        return 1
    form = checkout_form_html(
        checkout_url=granted["checkout_url"], token=granted["token"], amount=granted["amount"],
        currency=granted["currency"], order_id=order_id, customer_name="Test Buyer",
        email_address="buyer@example.com", auto_submit=False,
    )
    page = (
        '<!doctype html><meta charset="utf-8"><title>EzeePay probe</title>\n'
        f"<p>EzeePay {html.escape(args.env)} probe: {granted['currency']} {granted['amount']}, order {order_id}.</p>\n"
        f"{form}"
    )
    with open(args.out, "w", encoding="utf-8") as handle:
        handle.write(page)
    print(f"Token granted for {granted['currency']} {granted['amount']} on {args.env} (site {site_header(args.env, args.site)}).")
    print(f"Open {args.out} in a browser and press the button.")
    print("A token does not prove the currency is switched on: read what the checkout page says and charges.")
    if args.env == "live":
        print("This is the live gateway. Do not enter a card unless you mean to pay.")
    return 0


def _health(args: argparse.Namespace) -> int:
    result = gateway_health(args.env)
    print(json.dumps(result))
    return 0 if result["available"] else 1


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(description="EzeePay probe and health check")
    commands = parser.add_subparsers(dest="command", required=True)
    probe = commands.add_parser("probe", help="request a token and write a checkout page to open in a browser")
    probe.add_argument("--env", choices=sorted(URLS), default="sandbox")
    probe.add_argument("--amount", default="1500")
    probe.add_argument("--currency", default="JMD")
    probe.add_argument("--site", help="the site registered with EzeePay (live); the sandbox uses https://test.com")
    probe.add_argument("--key-env", default="EZEEPAY_LICENCE_KEY", help="environment variable holding the licence key")
    probe.add_argument("--out", default="ezeepay-probe.html")
    probe.set_defaults(run=_probe)
    health = commands.add_parser("health", help="check that the token endpoint answers")
    health.add_argument("--env", choices=sorted(URLS), default="sandbox")
    health.set_defaults(run=_health)
    args = parser.parse_args(argv)
    return args.run(args)


if __name__ == "__main__":
    sys.exit(main())
