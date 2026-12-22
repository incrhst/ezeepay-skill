#!/usr/bin/env python3
"""EzeePay reference implementation and probe. Python 3.9+, standard library only.

Copy the functions you need into a project, or run it from this skill's folder:

    python3 scripts/ezeepay.py health --env sandbox
    EZEEPAY_LICENCE_KEY=... python3 scripts/ezeepay.py probe --env sandbox --amount 1500 --currency JMD
    EZEEPAY_LICENCE_KEY=... python3 scripts/ezeepay.py probe --env sandbox --frequency monthly
    EZEEPAY_HMAC_SECRET=... python3 scripts/ezeepay.py hmac --body postback.json --signature <EZPMNTS-Signature>

`probe` asks EzeePay for a token and writes a small HTML page. Open that page in a
real browser and press the button: the checkout page is the only place that shows
whether the currency is switched on for the account and what the cardholder will
be charged. Nothing is charged unless someone enters a card and pays. With
--frequency it also creates a subscription first, and the form starts it.

`hmac` tells you which form of a captured postback body EzeePay signed.

Keys and secrets are read from environment variables and are never printed.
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
from datetime import date, datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any, Dict, Mapping, Optional, Union

URLS = {
    "sandbox": {
        "token": "https://api-test.ezeepayments.com/v1/custom_token/",
        "api": "https://api-test.ezeepayments.com/v1.1/",
        "checkout": "https://secure-test.ezeepayments.com",
    },
    "live": {
        "token": "https://api.ezeepayments.com/v1/custom_token/",
        "api": "https://api.ezeepayments.com/v1.1/",
        "checkout": "https://secure.ezeepayments.com",
    },
}
SANDBOX_SITE = "https://test.com"   # the sandbox refuses any other `site` header
ORDER_ID_MAX = 50                   # EzeePay's limit on order_id
JMD_MINIMUM = 1000                  # EzeePay's documented minimum for JMD
CURRENCIES = ("JMD", "USD")
FREQUENCIES = ("daily", "weekly", "monthly", "quarterly", "annually")
HMAC_FIELD = "EZPMNTS-Signature"    # where EzeePay puts its own signature, when HMAC is on
JAMAICA = timezone(timedelta(hours=-5))  # no daylight saving
REF_PATTERN = re.compile(r"[A-Za-z0-9._:-]{1,50}")


class EzeePayError(Exception):
    """A request to EzeePay that cannot be made or was not granted.

    kind is "invalid" (your input; EzeePay was not called), "refused" (EzeePay
    answered no) or "unavailable" (no usable answer: treat the gateway as down,
    offer another payment method and alert someone). After "unavailable" on a
    create or cancel, EzeePay may still have done it: the outcome is unknown.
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


def postback_signature(secret: str, ref: str, purpose: str = "postback") -> str:
    """32 hex characters that prove a postback came to a URL you issued.

    HMAC-SHA256 keyed with your postback secret over "ezeepay-<purpose>:" + ref.
    purpose is "postback" (one payment), "subscription" (its renewals) or
    "cancellation", so a URL issued for one is no use for another.
    """
    if not secret:
        raise EzeePayError("The postback secret is not set")
    if not ref:
        raise EzeePayError("The postback reference is empty")
    if purpose not in ("postback", "subscription", "cancellation"):
        raise EzeePayError(f"Unknown postback purpose {purpose!r}")
    mac = hmac.new(secret.encode(), f"ezeepay-{purpose}:{ref}".encode(), hashlib.sha256)
    return mac.hexdigest()[:32]


def verify_postback_signature(secret: str, ref: Optional[str], signature: Optional[str],
                              purpose: str = "postback") -> bool:
    """Constant-time check. False when anything is missing, the secret included."""
    if not secret or not ref or not signature:
        return False
    try:
        return hmac.compare_digest(postback_signature(secret, ref, purpose), str(signature))
    except (TypeError, EzeePayError):
        return False


def postback_url(handler_url: str, ref: str, secret: str, purpose: str = "postback") -> str:
    """`<handler_url>/<ref>/<signature>`: the post_back_url for one order or attempt.

    Treat the result as a secret. Send it only to EzeePay in the token request;
    never put it in a page, a redirect or a log line.
    """
    if not handler_url.lower().startswith("https://"):
        raise EzeePayError("The postback URL must be https: a redirect from http drops the POST body")
    if not REF_PATTERN.fullmatch(ref or ""):
        raise EzeePayError("The postback reference must be 1-50 of: letters, digits, . _ : -")
    return f"{handler_url.rstrip('/')}/{ref}/{postback_signature(secret, ref, purpose)}"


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


# ── Requests ───────────────────────────────────────────────────────────────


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


def _message(result: Mapping[str, Any]) -> str:
    """EzeePay's message is text, or an object of field: problem."""
    message = result.get("message")
    if isinstance(message, dict):
        return "; ".join(f"{name}: {problem}" for name, problem in message.items())
    return str(message or "")


def _post(url: str, fields: Mapping[str, str], *, licence_key: str, env: str,
          site: Optional[str], timeout: float) -> Dict[str, Any]:
    """POST a form to EzeePay and return the `result` object. Raises EzeePayError."""
    if not licence_key:
        raise EzeePayError("The licence key is not set")
    request = urllib.request.Request(
        url,
        data=urllib.parse.urlencode(fields).encode(),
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
    if status != 200 or not isinstance(result, dict):
        detail = _message(result) if isinstance(result, dict) else text[:200]
        raise EzeePayError(f"EzeePay refused: HTTP {status} {detail}".strip(), "refused", status)
    return result


def _api(env: str, path: str, fields: Mapping[str, str], **kwargs: Any) -> Dict[str, Any]:
    """Call a v1.1 endpoint. Raises unless EzeePay answers status 1."""
    if env not in URLS:
        raise EzeePayError('env must be "sandbox" or "live"')
    result = _post(URLS[env]["api"] + path, fields, env=env, **kwargs)
    if str(result.get("status")) != "1":
        raise EzeePayError(f"EzeePay refused: {_message(result) or 'no reason given'}", "refused", 200)
    return result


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
    result = _post(URLS[env]["token"], {
        "amount": sent_amount,
        "currency": cur,
        "order_id": order_id,
        "post_back_url": post_back_url,
        "return_url": return_url,
        "cancel_url": cancel_url,
    }, licence_key=licence_key, env=env, site=site, timeout=timeout)
    token = result.get("token")
    if not token:
        raise EzeePayError(f"EzeePay gave no token: {_message(result)}", "refused", 200)
    return {
        "token": str(token),
        "amount": sent_amount,
        "currency": cur,
        "order_id": order_id,
        "checkout_url": URLS[env]["checkout"],
    }


def transaction_status(*, licence_key: str, env: str, token: str, site: Optional[str] = None,
                       timeout: float = 12) -> Dict[str, str]:
    """Ask EzeePay how the payment made with a token ended.

    state is "approved", "failed" or "unknown". A refusal raises EzeePayError
    and is not a decline: the buyer may simply not have paid yet.
    """
    if not token:
        raise EzeePayError("The token is empty")
    result = _api(env, "transaction/status/", {"token": token},
                  licence_key=licence_key, site=site, timeout=timeout)
    text = str(result.get("transaction_status") or "").strip().lower()
    return {
        "state": text if text in ("approved", "failed") else "unknown",
        "message": str(result.get("response_message") or ""),
    }


def replay_postback(*, licence_key: str, env: str, token: str, site: Optional[str] = None,
                    timeout: float = 12) -> None:
    """Ask EzeePay to send a payment's postback again, to the same private URL."""
    if not token:
        raise EzeePayError("The token is empty")
    _api(env, "replay_postback/", {"token": token}, licence_key=licence_key, site=site, timeout=timeout)


# ── Subscriptions ──────────────────────────────────────────────────────────


def format_end_date(end: Union[date, str], today: Optional[date] = None) -> str:
    """A date (or "YYYY-MM-DD") as EzeePay's d/m/Y. It must be in the future, Jamaica time."""
    try:
        day = date.fromisoformat(end) if isinstance(end, str) else date(end.year, end.month, end.day)
    except (ValueError, AttributeError):
        raise EzeePayError(f"{end!r} is not a date; use YYYY-MM-DD") from None
    if day <= (today or datetime.now(JAMAICA).date()):
        raise EzeePayError("The end date must be in the future")
    return f"{day.day:02d}/{day.month:02d}/{day.year:04d}"


def create_subscription(
    *,
    licence_key: str,
    env: str,
    amount: Any,
    currency: str,
    frequency: str,
    post_back_url: Optional[str] = None,
    cancellation_notification_url: Optional[str] = None,
    end_date: Union[date, str, None] = None,
    description: Optional[str] = None,
    site: Optional[str] = None,
    timeout: float = 12,
) -> Dict[str, str]:
    """Create a subscription. No card is charged: the buyer still has to check out.

    Returns {"subscription_id", "amount", "currency", "frequency"}. Request a
    token for the same amount and currency, and pass subscription_id to
    checkout_form_html.
    """
    if frequency not in FREQUENCIES:
        raise EzeePayError(f"frequency must be one of {', '.join(FREQUENCIES)}")
    cur = currency.strip().upper()
    fields = {"amount": format_amount(amount, cur), "currency": cur, "frequency": frequency}
    if end_date:
        fields["end_date"] = format_end_date(end_date)
    if description:
        fields["description"] = description
    for name, url in (("post_back_url", post_back_url),
                      ("cancellation_notification_url", cancellation_notification_url)):
        if url:
            if not url.lower().startswith("https://"):
                raise EzeePayError(f"{name} must be https")
            fields[name] = url
    result = _api(env, "subscription/create/", fields, licence_key=licence_key, site=site, timeout=timeout)
    subscription_id = str(result.get("subscription_id") or "")
    if not subscription_id:
        raise EzeePayError("EzeePay gave no subscription_id", "refused", 200)
    return {"subscription_id": subscription_id, "amount": fields["amount"], "currency": cur, "frequency": frequency}


def subscription_status(*, licence_key: str, env: str, transaction_number: str,
                        site: Optional[str] = None, timeout: float = 12) -> Dict[str, str]:
    """state is "active", "cancelled", "ended" or "unknown". Takes a TransactionNumber,
    not the subscription_id."""
    if not transaction_number:
        raise EzeePayError("The transaction number is empty")
    result = _api(env, "subscription/status/", {"TransactionNumber": transaction_number},
                  licence_key=licence_key, site=site, timeout=timeout)
    message = _message(result)
    state = next((s for s in ("active", "cancelled", "ended") if message.strip().lower().startswith(s)), "unknown")
    return {"state": state, "message": message}


def cancel_subscription(*, licence_key: str, env: str, transaction_number: str,
                        site: Optional[str] = None, timeout: float = 12) -> str:
    """Stop future charges. Returns EzeePay's message; raises if it did not agree.

    After an "unavailable" error, call subscription_status before trying again.
    """
    if not transaction_number:
        raise EzeePayError("The transaction number is empty")
    return _message(_api(env, "subscription/cancel/", {"TransactionNumber": transaction_number},
                         licence_key=licence_key, site=site, timeout=timeout))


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
    subscription_id: Optional[str] = None,
) -> str:
    """The form that sends the buyer to EzeePay. Every value is HTML-escaped.

    amount, currency and order_id must be exactly what the token request sent.
    Put the result inside your own page; with auto_submit it posts on load and
    shows a button only when scripts are off. subscription_id makes this payment
    start that subscription.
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
    if subscription_id:
        fields.update(recurring="true", subscription_id=subscription_id)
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


def parse_postback_body(raw: bytes, content_type: str = "") -> Dict[str, Any]:
    """The fields of a raw postback body, JSON or form-encoded. {} when unreadable."""
    text = raw.decode("utf-8", "replace")
    if "json" in content_type.lower() or text.lstrip().startswith("{"):
        try:
            data = json.loads(text)
        except ValueError:
            return {}
        return data if isinstance(data, dict) else {}
    return dict(urllib.parse.parse_qsl(text, keep_blank_values=True))


def _hmac_candidates(raw: bytes, data: Mapping[str, Any]) -> Dict[str, bytes]:
    fields = {k: v for k, v in data.items() if k.lower() != HMAC_FIELD.lower()}
    candidates = {"raw": raw}
    if fields:
        compact = (",", ":")
        candidates["json-php"] = json.dumps(fields, separators=compact).replace("/", "\\/").encode()
        candidates["json"] = json.dumps(fields, separators=compact, ensure_ascii=False).encode("utf-8", "replace")
        if all(isinstance(v, (str, int)) and not isinstance(v, bool) for v in fields.values()):
            candidates["form"] = urllib.parse.urlencode(fields).replace("~", "%7E").encode()
    return candidates


def verify_hmac(secret: str, raw: bytes, headers: Mapping[str, str], content_type: str = "") -> Dict[str, Any]:
    """Check EzeePay's own signature (EZPMNTS-Signature) on a postback.

    raw is the body exactly as received, before any parsing. EzeePay's guide
    does not say which bytes it signs, so this tries the body as received and
    then the fields without the signature, as PHP JSON, plain JSON and a form.
    Each needs the secret to match, so trying several weakens nothing.

    Returns {"valid", "found", "signed"}: found is whether a signature was sent,
    signed names the form that matched ("raw", "json-php", "json" or "form").
    """
    data = parse_postback_body(raw, content_type)
    sent = ""
    for source in (headers, data):
        for name, value in source.items():
            if not sent and str(name).lower() == HMAC_FIELD.lower():
                sent = str(value).strip().lower()
    outcome = {"valid": False, "found": bool(sent), "signed": ""}
    if not secret or not sent:
        return outcome
    for name, message in _hmac_candidates(raw, data).items():
        expected = hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()
        if hmac.compare_digest(expected.encode(), sent.encode("utf-8", "replace")):
            return {"valid": True, "found": True, "signed": name}
    return outcome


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


def judge_subscription_postback(secret: str, url_ref: Optional[str], url_signature: Optional[str],
                                data: Mapping[str, Any]) -> Dict[str, Any]:
    """Decide what a postback to a subscription's own URL means. Pure.

    url_ref is your reference for the subscription. The order ID in the body is
    returned but not compared: which one EzeePay sends for a renewal is not known.

    action is "ignore", "declined", "paid" (record it once, keyed on
    transaction_number) or "review": approved but with no transaction number, so
    a repeat could not be told from a new charge. Alert a person.
    """
    parsed = parse_postback(data)
    verdict = {**parsed, "ref": url_ref or "", "action": "ignore", "reason": ""}
    if not verify_postback_signature(secret, url_ref, url_signature, "subscription"):
        verdict["reason"] = "not sent to a subscription URL we issued"
    elif not parsed["paid"]:
        verdict["action"] = "declined"
    elif not parsed["transaction_number"]:
        verdict["action"], verdict["reason"] = "review", "approved without a transaction number"
    else:
        verdict["action"] = "paid"
    return verdict


def judge_cancellation(secret: str, url_ref: Optional[str], url_signature: Optional[str],
                       data: Mapping[str, Any]) -> Dict[str, str]:
    """Read a cancellation notice. action is "cancelled" or "ignore". Pure."""
    genuine = verify_postback_signature(secret, url_ref, url_signature, "cancellation")
    return {
        "ref": url_ref or "",
        "action": "cancelled" if genuine else "ignore",
        "reason": "" if genuine else "not sent to a cancellation URL we issued",
        "transaction_number": _first(data, "transaction_number", "TransactionNumber"),
        "order_id": _first(data, "order_id", "OrderID", "CustomOrderId"),
        "cancellation_date": _first(data, "cancellation_date"),
    }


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
    callbacks = args.callbacks.rstrip("/")
    secret = os.environ.get("EZEEPAY_POSTBACK_SECRET") or os.urandom(32).hex()
    subscription_id = None
    try:
        if args.frequency:
            subscription_id = create_subscription(
                licence_key=key, env=args.env, amount=args.amount, currency=args.currency, frequency=args.frequency,
                post_back_url=postback_url(f"{callbacks}/subscription", order_id, secret, "subscription"),
                cancellation_notification_url=postback_url(
                    f"{callbacks}/cancellation", order_id, secret, "cancellation"),
                description="Probe", site=args.site,
            )["subscription_id"]
            print(f"Subscription {subscription_id} created ({args.frequency}).")
        granted = request_token(
            licence_key=key, env=args.env, amount=args.amount, currency=args.currency, order_id=order_id,
            post_back_url=postback_url(f"{callbacks}/postback", order_id, secret),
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
        subscription_id=subscription_id,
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
    if subscription_id:
        print("Paying starts repeat charges. Cancel with the TransactionNumber when you have finished.")
    return 0


def _hmac(args: argparse.Namespace) -> int:
    secret = os.environ.get("EZEEPAY_HMAC_SECRET", "")
    if not secret:
        print("Set EZEEPAY_HMAC_SECRET to the Secret Key from the EzeePay admin panel first.", file=sys.stderr)
        return 2
    with open(args.body, "rb") as handle:
        raw = handle.read()
    outcome = verify_hmac(secret, raw, {HMAC_FIELD: args.signature} if args.signature else {}, args.content_type)
    print(json.dumps(outcome))
    return 0 if outcome["valid"] else 1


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
    probe.add_argument("--frequency", choices=FREQUENCIES, help="create a subscription and start it with this payment")
    probe.add_argument("--callbacks", default="https://example.com/ezeepay",
                       help="https base for the callback URLs; point it at a tunnel to see the postbacks")
    probe.set_defaults(run=_probe)
    signed = commands.add_parser("hmac", help="check a captured postback body against its EZPMNTS-Signature")
    signed.add_argument("--body", required=True, help="file holding the body exactly as received")
    signed.add_argument("--signature", help="the EZPMNTS-Signature header; leave out if it is in the body")
    signed.add_argument("--content-type", default="")
    signed.set_defaults(run=_hmac)
    health = commands.add_parser("health", help="check that the token endpoint answers")
    health.add_argument("--env", choices=sorted(URLS), default="sandbox")
    health.set_defaults(run=_health)
    args = parser.parse_args(argv)
    return args.run(args)


if __name__ == "__main__":
    sys.exit(main())
