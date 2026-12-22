---
name: ezeepay
description: Integration guide for EzeePay (ezeepayments.com), the hosted card checkout used by Jamaican merchants, in JMD and USD. Covers the token request, checkout form, postbacks and how to trust them (private URLs, and EzeePay's optional HMAC EZPMNTS-Signature), transaction status and postback replay, subscriptions and recurring billing (create, renew, status, cancel), return pages, amounts, fees and caps, refunds (by email, no API), reconciliation, sandbox testing, outages, and several merchants on one backend, with tested code for Python, TypeScript, Next.js and Convex. Use whenever the user mentions EzeePay, Ezee Pay, ezeepayments, "the Jamaican card gateway", or is adding, debugging or reviewing an EzeePay payment, pay link, postback, webhook signature, subscription or refund, or sees errors such as "invalid site address", "licence not found" or "Invalid Currency", in any language or framework. Read it before writing or changing EzeePay code.
---

# EzeePay

EzeePay is a hosted card checkout for Jamaican merchants. The card is entered only on EzeePay's
site. Your server asks for a one-time token, sends the buyer to EzeePay with it, and is told the
result by a postback.

This guide is built from a production integration (QRTick, more than 500 paid orders by December
2026). Facts checked against the live or sandbox gateway carry the month they were checked.
HMAC, status, replay and subscriptions come from EzeePay's documents and have not been run end to
end; they are marked **documented**. Anything else is in "Not confirmed" at the end. Dated notes
are in `references/evidence.md`.

## What EzeePay gives you, and what you must build

| EzeePay has | EzeePay does not have (December 2026) | So you |
|---|---|---|
| A token endpoint and a hosted checkout page | Signed postbacks, unless the merchant switches HMAC on | Give every payment its own private postback URL, and add HMAC |
| A postback when a payment ends | An amount in the postback | Store the amount you sent, and treat that as the amount paid |
| Status and replay by token (documented) | A lookup by order ID, or a list of payments | Store the token and the `TransactionNumber`; reconcile from the merchant portal |
| Subscriptions (documented) | A way to change one, or documented renewal postbacks | Read `references/subscriptions.md` first |
| A merchant portal (my.ezeepayments.com) | A refund API | Ask for refunds by email, and track them as pending |
| A sandbox | Fee or settlement data per payment | Work fees out from the agreed rate |

Most EzeePay bugs come from the middle column. Read "Postback" before writing any code.

## Flow

1. **Create the order** in your database, unpaid, with its total fixed.
2. **The buyer presses Pay** on your page. Start a payment on a `POST`, never a `GET`: chat apps
   and browsers open `GET` links to build previews, and each one would start a payment.
3. **Request a token** from your server for the amount, the order ID and three callback URLs.
4. **Return a page that posts a form** to EzeePay with the token. A redirect is not enough:
   EzeePay's checkout takes a `POST`. For a link sent by WhatsApp, SMS or email, link to *your*
   page and let it post the form.
5. **The buyer pays** on EzeePay.
6. **EzeePay posts to your postback URL.** This is what marks an order paid. (An "approved" from
   the status call, made by your server, may do so too.)
7. **The buyer's browser comes back** to your return or cancel URL. Show what your database says.

## Endpoints

| | Sandbox | Live |
|---|---|---|
| Token (`POST`) | `https://api-test.ezeepayments.com/v1/custom_token/` | `https://api.ezeepayments.com/v1/custom_token/` |
| Checkout (form `action`) | `https://secure-test.ezeepayments.com` | `https://secure.ezeepayments.com` |
| Everything else (`POST`) | `https://api-test.ezeepayments.com/v1.1/` | `https://api.ezeepayments.com/v1.1/` |

Under `v1.1/`: `transaction/status/`, `replay_postback/`, `subscription/create/`,
`subscription/status/` and `subscription/cancel/`. EzeePay's current document also puts
`custom_token/` there. The reference code keeps `/v1/custom_token/`, which production uses.

Keep the trailing slashes. Old notes that mention `/v1/token/`, `/v2/...` or
`checkout-test.ezeepayments.com` are wrong.

## Credentials and secrets

| Name | Where it comes from | Notes |
|---|---|---|
| Licence key | EzeePay, one for the sandbox and one for live | Sent as the `licence_key` header. A secret: keep it encrypted and out of logs. |
| Site | The address the merchant registered with EzeePay | Sent as the `site` header. In the sandbox it is always `https://test.com`. |
| Postback secret | You make it: random, 32 bytes or more | Signs your postback URLs. One for the whole app is enough. Without it, switch EzeePay off. |
| HMAC secret | You make it, and the merchant enters it in the EzeePay admin panel | Optional. EzeePay signs postbacks with it. One per merchant account and environment. |

**Keep the site in configuration, per merchant account. Don't work it out from the request's
host.** When a shop moved its buyer pages to a new domain, every token request failed with
`invalid site address`, because EzeePay only knew the old one (December 2026). Callback URLs can
be on any domain; only the `site` header has to match the registered one.

## Token request

`POST` to the token URL as `application/x-www-form-urlencoded`, with the `licence_key` and `site`
headers.

| Field | Value |
|---|---|
| `amount` | JMD in whole dollars: `1500`. USD with its cents: `20.57`, or `20` when whole. Never cents as an integer. |
| `currency` | `JMD` or `USD`. USD has to be switched on for the account (see "Currencies"). |
| `order_id` | Yours, 50 characters or fewer. Letters, digits and hyphens are safe. |
| `post_back_url` | The private HTTPS postback URL for this payment (see "Postback"). |
| `return_url` | Where the buyer's browser goes after paying or being declined. |
| `cancel_url` | Where the buyer's browser goes after cancelling. |

Success is HTTP 200 with `{"result": {"status": 1, "message": "...", "token": "..."}}`. Read
`result.token`. Anything else is a failure, and `result.message` says why. Use a timeout of
about 12 seconds.

- **Never log `post_back_url`, the licence key or the token.** Log the other fields.
- **Store the token on the payment.** The status and replay calls need it.
- **Any failure leaves a buyer unable to pay.** Send them to another payment method if you have
  one, and alert a person (throttle the alerts). 502, 503, 504 or no answer means EzeePay is down.
- **Refuse to start a payment for an order that is already paid.** A buyer with a slow postback
  may press Pay again.

### Order IDs across attempts

QRTick sends the same `order_id` every time a buyer retries an unpaid order, with a fresh token
each time, and EzeePay accepts it. EzeePay's own notes list "duplicate order ID" as error 34,
which QRTick has not seen for unpaid orders. Either approach works:

- **One ID per order.** Simplest. Fix the order's total before the first token, because the
  postback cannot tell you which attempt was paid.
- **One ID per payment attempt.** Keep a `payments` row per attempt with the order, amount,
  currency and environment, and use its ID as `order_id`. Do this when an order's total can
  change, or when one order can have several pay links.

## Amounts, fees and caps

- **EzeePay charges the card exactly the amount you send** and keeps its fee from the merchant's
  settlement (checked live and in the sandbox, November 2026). Older integrations sent the total
  less J$135, believing EzeePay added it on top. Don't: that undercharges every order.
- **Published rate at that time:** 4.75% + J$135 for JMD, 4.75% + US$0.99 for USD. Rates are per
  merchant agreement, so keep them in configuration. To have the buyer cover the fee, charge
  `(price + fixed fee) / (1 - 0.0475)`, rounded up to a whole dollar for JMD.
- **JMD minimum:** J$1,000. Check it before calling EzeePay.
- **Maximum per payment is set per merchant account.** One account was capped at J$1,000,000 and
  US$7,500 (November 2026); EzeePay's older notes say J$200,000. Ask EzeePay for each account's
  cap, store it with the key, and when an order is over it, withdraw the card option and offer
  bank transfer or another method instead of letting the checkout fail.
- **Keep JMD totals in whole dollars when you price the order,** so the amount shown, stored and
  charged are the same. The reference code refuses a JMD amount with cents instead of cutting it.

### Currencies

USD works only once EzeePay switches it on for that merchant account, and the sandbox account is
switched on separately. **A token is not proof.** An account without USD still hands out a USD
token; the checkout page then says "USD Currency is not allowed by client" or "Invalid
Currency!". Check with `scripts/ezeepay.py probe --currency USD` and a real browser (a scripted
POST to the live checkout gets a 403).

## Checkout form

Return a page that posts this form to the checkout URL when it loads. HTML-escape every value:
the buyer's name comes from user input.

```html
<form id="ezeepay-checkout" method="POST" action="https://secure-test.ezeepayments.com">
  <input type="hidden" name="token" value="{token}">
  <input type="hidden" name="amount" value="{exactly the amount in the token request}">
  <input type="hidden" name="currency" value="{exactly the currency in the token request}">
  <input type="hidden" name="order_id" value="{exactly the order_id in the token request}">
  <input type="hidden" name="customer_name" value="{name}">
  <input type="hidden" name="email_address" value="{email}">
  <input type="hidden" name="platform" value="custom">
  <noscript><button type="submit">Continue to payment</button></noscript>
</form>
<script>document.getElementById("ezeepay-checkout").submit()</script>
```

QRTick always sends a name and an email. If you only have a phone number, collect an email or
use an address the merchant controls.

## Postback

### Make it trustworthy

EzeePay does not sign postbacks unless HMAC is switched on, and the order ID is in the checkout
form where the buyer can read it. Without a defence, anyone can post `ResponseCode=1` for their own unpaid order.

**Give each payment a private postback URL with a signature in its path:**

```
signature     = first 32 hex characters of HMAC-SHA256(key: postback secret, message: "ezeepay-postback:" + ref)
post_back_url = https://your-site/ezeepay/postback/<ref>/<signature>
```

`ref` is the `order_id` you sent for that payment. EzeePay posts to the URL exactly as you sent
it, for approvals and for declines (checked in the sandbox, November 2026). The URL goes to
EzeePay in the token request and nowhere else: not to the browser, not into logs. A postback
counts only if its signature is right for its `ref`.

`references/test-vectors.json` has signatures to check a port in another language against.

### Add EzeePay's own signature (HMAC, documented)

The merchant can switch on **HMAC for API** under **Integrations** in the EzeePay admin panel.
Postbacks then carry an `EZPMNTS-Signature`: HMAC-SHA256 with a secret key you choose (64
characters or more; upper case, lower case and numbers). It proves the body came from EzeePay
unchanged, which the private URL cannot. **Use it as well as the private URL, not instead:** it
has no timestamp, covers no amount, and does not say which payment a decline belongs to.

Check it with `verify_hmac` / `verifyHmac` on the **raw** body, before any JSON or form parsing.
EzeePay's guide does not say exactly which bytes are signed, so log the result first and require
it only after real postbacks have passed. `references/hmac.md` has the setup and the rollout.

### Handler rules

1. **Accept JSON and form-encoded bodies.** Both have been seen.
2. **Read fields by any of their names.** Order ID: `OrderID`, `CustomOrderId` or `order_id`.
   Result: `ResponseCode`, where `1` (text or number) is paid and anything else is not.
   Also `TransactionNumber` (EzeePay's reference) and `ResponseDescription` (why it failed).
3. **Check the signature first, in constant time.** If it is wrong, or the body names a
   different order from the URL, log it, answer 200 and change nothing.
4. **Take the order from the URL, not the body.** A declined postback often has no order ID in
   its body, so the URL is the only way to tell the buyer promptly that their card was declined.
5. **Paid:** save the `TransactionNumber` (keep the first one, never overwrite), then fulfil.
6. **Fulfil once.** Postbacks repeat, sometimes within the same second. A status check is not
   enough. Claim the payment with one conditional update (`... WHERE id = ? AND fulfilled_at IS
   NULL`, or a single transaction) and fulfil only if the claim changed a row.
7. **Declined:** mark the order failed only if it is not already paid. A late or repeated
   decline must never undo a paid order.
8. **Answer 200 for everything you handled,** declines and ignored postbacks included. Answer
   4xx or 5xx only when fulfilment failed, and alert a person: whether EzeePay retries is not
   known. You can ask for the postback again (see "When a postback doesn't arrive").
9. **The handler must be reachable without a session.** Exempt its path from login, CSRF checks
   and bot protection, and serve it over HTTPS with no redirect. A redirect from `http` to
   `https` turns the POST into a GET and the postback is lost. Behind a proxy, build callback
   URLs from a configured base URL.

`judge_postback` / `judgePostback` in the reference code does rules 2 to 4 and returns `ignore`,
`paid` or `declined`.

### Optional: a check code inside the order ID

QRTick also sends `order_id` as `<id>:<12 hex characters of sha256(id + hash secret)>`, which is
49 characters for a UUID. It predates the private URL and is kept as a second check, and because
the merchant portal lists the order ID. It cannot replace the private URL, because the buyer can
read it. A new integration can leave it out. `tagged_order_id` / `taggedOrderId` implements it.

## When a postback doesn't arrive (documented)

Two v1.1 calls take the payment's `token`:

- **`transaction/status/`** answers `transaction_status`: `Approved` or `Failed`
  (`transaction_status` / `transactionStatus`).
- **`replay_postback/`** makes EzeePay send the postback again (`replay_postback` / `replayPostback`).

Run a job over payments still `started` a few minutes after the buyer came back, and again after
an hour. Prefer the replay: it goes through the normal handler and brings the `TransactionNumber`,
which the status call does not. If the status is `Approved` and the replay brings nothing, fulfil
through the same claim-once path and flag the missing number.

- **A refusal is not a decline.** `status: 0` can mean the buyer has not paid yet. Only `Failed`
  means failed, and it must never undo a paid order.
- Call these from your server only, for a token you stored. Never take a token from the browser.

## Subscriptions (documented)

EzeePay can charge a card daily, weekly, monthly, quarterly or annually. Create a subscription,
then send the buyer through the normal checkout with two extra form fields: `recurring` = `true`
and `subscription_id`. **Read `references/subscriptions.md` before writing any of it.** The parts
that go wrong:

- Status and cancel take the first payment's `TransactionNumber`, not the `subscription_id`.
- Create one per subscriber, with its own private `post_back_url` and
  `cancellation_notification_url`.
- Count each charge once, by `TransactionNumber`, and decide access from a `paid_through` date.
- How renewals are reported is not documented. Test a `daily` one in the sandbox first.
- Never tell a customer they are cancelled until EzeePay has confirmed it.

## Return, cancel and waiting pages

- **Never mark an order paid from the return URL.** It may carry `ResponseCode` and
  `ResponseDescription` as query parameters, and anyone can type `?ResponseCode=1`.
- A failure code on the return URL may be shown to the buyer ("your card was declined, you
  haven't been charged") and may mark the order failed if it is not already paid.
- Otherwise show what the database says: paid, declined, or "confirming your payment" with a
  page that re-checks every few seconds.
- **Start the waiting clock when the buyer comes back, not when checkout started.** Half of
  buyers take more than 2.7 minutes on EzeePay's page, and one in twenty takes more than 10.7
  (336 payments). After a couple of minutes of waiting, offer to try again, and still honour a
  postback that arrives late.
- A cancel may mark the order cancelled and release held stock, unless it is already paid.
- Hold stock or seats for at least 15 minutes from the start of checkout, preferably 20.

## Refunds

There is no refund API. Email `info@ezeepayments.com` from the merchant, and record the refund
as pending until someone confirms it in the portal. QRTick sends:

```
Please refund <cardholder name> (<email>)
for JMD$5,000.00
Transaction Number: <TransactionNumber from the postback>
Transaction Date: <YYYY/MM/DD, Jamaica time>

Partial refund: JMD$5,000.00 of the JMD$9,000.00 paid.     (or: Full refund: the whole JMD$9,000.00 paid.)
Our order: <order_id>
```

- Send it from production only, and never for a sandbox order.
- The money is in the account whose key took the payment. Record that on the order when it is
  paid, so a refund months later goes to the right account even if the keys have changed.
- This is the reason to store `TransactionNumber`: without it EzeePay has to search by name.

## Records to keep on every payment

Amount and currency sent, environment (sandbox or live), which merchant account's key was used,
the token, `TransactionNumber`, the response description for a decline, and the times it started, was paid
and was fulfilled. Refunds, reconciliation and support all need them, and EzeePay can supply few
of them later.

**Reconciliation.** The merchant portal lists each payment with its date, customer name and
email, amount, transaction number and status. Match on the transaction number. An order that is
paid in the portal but unpaid in your database means a postback was lost: ask for a replay, or
fulfil it through the same claim-once path and record who did it.

## Sandbox orders on a live site, and several merchants

- **Decide sandbox or live per order, and store it.** A test order on a live site uses the
  sandbox URLs, the sandbox key and `https://test.com`. The start of the payment and everything
  after it must read the same stored value.
- **Several merchants:** store each merchant's licence key, site and caps, separately for
  sandbox and live. Don't fall back to the platform's own key for a merchant who should be paid
  directly: the money would land in the wrong account.
- The page that offers EzeePay and the request that charges through it must look up keys the
  same way, or one will offer a method the other cannot use.

## Testing

- **Sandbox:** sandbox URLs, a sandbox licence key and `site: https://test.com`.
- **Test card:** `4242 4242 4242 4242`, any future expiry, any three-digit CVV.
- **Probe an account:** from this skill's folder,
  `EZEEPAY_LICENCE_KEY=... python3 scripts/ezeepay.py probe --env sandbox --amount 1500 --currency JMD`
  requests a token and writes a page to open in a browser. Use it for a new account, a new
  currency or a changed site address. Look at the amount the checkout page shows: it should be
  the amount you sent. `--key-env NAME` reads the key from another variable.
- **Probe a subscription:** add `--frequency daily`. `--callbacks https://<tunnel>/ezeepay` sends
  the postbacks to you.
- **Check a captured signature:** `EZEEPAY_HMAC_SECRET=... python3 scripts/ezeepay.py hmac --body postback.json --signature <value>`.
- **Is the gateway up?** `python3 scripts/ezeepay.py health --env live`. Any answer other than
  502, 503 or 504 means the token endpoint is up.
- **The postback must reach you from the internet.** Locally, use a tunnel.
- **Unit tests:** stub the token request, and post to your handler at a URL built with the
  postback secret. Test a paid postback, a decline with no order ID in the body, a wrong
  signature, the same paid postback twice at once, and a decline after payment.
- **Look inside the checkout form:** press Esc while the page loads to stop it posting.

## Errors

| You see | Meaning |
|---|---|
| `invalid site address` | The `site` header is not the address registered for that key. In the sandbox it must be `https://test.com`. |
| `licence not found`, or error 40 | The licence key is wrong, or it is the other environment's key. |
| `EzeePay refused: frequency: ...` | A subscription field is wrong. Here `message` is an object, not text. |
| `Oops ... an error occurred` with HTTP 200 and no JSON | The path is wrong. Check the version and the trailing slash. |
| HMAC `found` but never `valid` | The key differs, or the body was parsed before it was checked (`references/hmac.md`). |
| Error 32 | Amount outside the allowed range. |
| Error 33 | Order ID in a bad format or too long. |
| Error 34 | Duplicate order ID (see "Order IDs across attempts"). |
| "USD Currency is not allowed by client", "Invalid Currency!" on the checkout page | The currency is not switched on for the account. |
| A token, but the buyer waits and nothing arrives | The postback URL redirects, sits behind a login or CSRF check, or is not public. |
| HTTP 502, 503, 504, or a timeout | EzeePay is down. |

Error numbers come from EzeePay's notes; the quoted messages were seen in production or the
sandbox. A refused token request still answers HTTP 200: look for the token, not the status.

## Reference code

| File | Use |
|---|---|
| `scripts/ezeepay.py` | Python, standard library only. Import it or copy from it. Also the `probe`, `hmac` and `health` commands. |
| `references/hmac.md` | EzeePay's signature: switching it on, checking it, rolling it out safely. |
| `references/subscriptions.md` | Recurring billing: endpoints, tables, renewals, cancelling, what to test. |
| `references/ezeepay.ts` | TypeScript on `fetch` and WebCrypto: Node 20+, Next.js, Convex, Workers, Deno, Bun. |
| `references/nextjs.md` | Next.js App Router with Postgres: files, routes and the claim-once update. |
| `references/convex.md` | Convex: HTTP actions, the payments table and the mutation that fulfils once. |
| `references/test-vectors.json` | Expected outputs for signatures, HMAC, amounts, dates and postbacks. |
| `references/evidence.md` | What was checked against EzeePay, and when. |

Both implementations have the same functions: format an amount, build and verify the postback
URL, request a token, build the checkout form, parse and judge a postback, verify an HMAC, check
or replay a payment, and create, check and cancel a subscription.

## Before going live

- [ ] Live licence key and the registered site are stored per merchant account, not in code.
- [ ] The postback secret is set in production; EzeePay is off when it is missing.
- [ ] One real payment made on the live account, and the amount on the card statement equals the amount sent.
- [ ] Each currency you sell in was opened in the live checkout page.
- [ ] The cap for the account is stored, and an order over it is offered another method.
- [ ] A forged postback (right order, no signature) changes nothing.
- [ ] The same paid postback sent twice at once fulfils once.
- [ ] A decline, a cancel and a return visit leave a paid order paid.
- [ ] `TransactionNumber`, environment and merchant account are stored on a paid order.
- [ ] A failed token request alerts someone and shows the buyer another way to pay.
- [ ] If HMAC is on: an approved and a declined postback have verified on this account, and the
      check is required, not only logged.
- [ ] A payment whose postback is lost is found by a job, not by the customer.
- [ ] If you sell subscriptions: the sandbox questions in `references/subscriptions.md` are
      answered, and a cancel has been seen to stop the charges.
- [ ] Someone knows how refunds are requested and how lost postbacks are found.

## Not confirmed

Ask EzeePay, or test in the sandbox, before relying on any of these:

- Whether EzeePay retries a postback after a non-200 answer.
- How long a token lasts, and whether it can be used twice. Request a new one for every attempt.
  EzeePay's document calls it single-use and short-lived, without a time.
- Whether an `order_id` can be reused after a successful payment. EzeePay's document says it need
  not be unique, but its older notes list error 34.
- Exactly which bytes `EZPMNTS-Signature` covers, and whether it is a header or a body field.
- Whether status and replay accept a token issued by `/v1/custom_token/`, how long after a payment
  they work, and what status says before the buyer has paid.
- How subscription renewals and failed renewals are reported (`references/subscriptions.md`).
- Whether `post_back_url` may carry a query string. Path segments are known to work.
- Whether there is a minimum for USD.
- Whether a refund or settlement API is planned.
