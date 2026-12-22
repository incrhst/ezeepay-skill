# What was checked against EzeePay, and when

`SKILL.md` states these as facts. This page says how each is known, so a reader can judge its
age and check it again. EzeePay changes things without notice: check anything that matters to
you with `scripts/ezeepay.py probe` before relying on it.

"Production" means QRTick's integration (a Python app that sells event tickets), with more than
500 paid EzeePay orders by December 2026.

## Checked in the sandbox, 22 December 2026, without a licence key

- `POST` with a made-up key to `v1.1/custom_token/`, `v1.1/transaction/status/`,
  `v1.1/replay_postback/`, `v1.1/subscription/create/`, `v1.1/subscription/status/` and
  `v1.1/subscription/cancel/` answers `licence not found`, so each one exists. A path that does
  not exist answers HTTP 200 with the text `Oops ... an error occurred`, not JSON.
- This shows the endpoints are there and nothing more. No status, replay, subscription or signed
  postback has been seen working.
- A plain `GET` answers 200 on live even for a path that does not exist, so it says the host is
  up, not that an endpoint is there.

## From EzeePay's documents, not run end to end

- **HMAC:** "Enabling HMAC Authentication for API Access" (undated, received December 2026).
- **Status and replay:** "API Documentation, version 1.1, One-Time Payments Edition", December
  2026. It says a token is at most 10 characters, but its own example has 40: don't size a column
  by it. It shows `site: https://www.test.com`; the sandbox account checked here takes
  `https://test.com`.
- **Subscriptions:** "eZeePayments API Documentation", July 2025. The December 2026 edition does
  not mention them. EzeePay's 2026 introduction lists recurring billing under its Pro plan.

## Checked in the sandbox, 21 December 2026

Run with `scripts/ezeepay.py` from this skill.

- `POST https://api-test.ezeepayments.com/v1/custom_token/` with `site: https://test.com` grants
  a token for `JMD 1500` and for `USD 20.57`.
- The same request with another `site` value answers HTTP 200 with no token and the message
  `invalid site address`.
- A wrong licence key answers HTTP 200 with no token and the message `licence not found`.
- A plain `GET` on either token URL (sandbox and live) answers 200.
- Posting the checkout form to `https://secure-test.ezeepayments.com` opens the payment page for
  both currencies. It greets the buyer by `customer_name`, shows the `order_id`, and shows the
  amount sent with a processing fee of 0.00 and a total equal to the amount sent.
- The sandbox page shows every amount in both currencies with a switch between them (JMD 1,500
  as USD 10.00; USD 20.57 as JMD 3,085.50). Which currency the card is charged in was not
  tested here.
- The sandbox checkout accepts a scripted POST. The live checkout answered a scripted POST with
  403 in November 2026, so check live in a real browser.

## Checked on live and sandbox accounts, November 2026

- **The card is charged exactly the amount sent.** The live checkout added nothing to a
  J$5,000 payment or to a USD payment. The fee (4.75% + J$135, or 4.75% + US$0.99) comes out of
  the merchant's settlement. Until then the code sent the total less J$135; that was removed.
  For a short time the sandbox added US$0.99 on top of USD payments while live did not.
- **USD is switched on per account.** Before EzeePay enabled it, a live account and the sandbox
  account both gave out a USD token and then showed "USD Currency is not allowed by client" and
  "Invalid Currency!" on the checkout page. After they enabled it, both opened a USD checkout.
- **USD amounts keep their cents.** `20.57` was accepted and shown as such on both.
- **EzeePay posts to `post_back_url` exactly as sent,** path segments included, for approvals
  and for declines.
- **A declined postback can have no order ID in its body.** Before the order ID was put in the
  URL, a buyer whose card was declined waited on a "confirming" page until it timed out.
- **One merchant account was capped** at J$1,000,000 and US$7,500 for a single payment.

## Seen in production

- **Postbacks arrive as JSON and as form posts,** with the order ID under `OrderID`,
  `CustomOrderId` or `order_id`.
- **Postbacks were not signed (HMAC was not switched on) and carry no amount.** In November 2026 the handler was changed to
  believe a postback only when it arrives at the private signed URL issued for that order.
  Before that, a check code inside the order ID was the only defence, and a postback without
  one skipped the check.
- **The same confirmation can arrive twice at the same moment.** This was seen with another
  gateway on the same code path, where two deliveries half a second apart issued two tickets for
  one paid order. Fulfilment is now claimed with one conditional update.
- **The `site` header must be the registered address.** In December 2026 the buyer-facing site
  moved to a new domain, the header followed it, and every live token request failed with
  `invalid site address` until the header was pinned in configuration.
- **A retried payment reuses the order's ID** with a fresh token, and EzeePay accepts it.
- **Time on EzeePay's page,** from checkout start to completion, over 336 payments: median 2.7
  minutes, 95th percentile 10.7 minutes.
- **The return URL was once used to mark orders paid** from its `ResponseCode` parameter. That
  was removed in October 2026: anyone can type the parameter.
- **Transaction numbers look like** `17935ZGTF00003`. None was stored for the first 540 orders,
  which made refunds and reconciliation a search by name and amount. Store it from day one.
- **Refunds** are requested by email to `info@ezeepayments.com`. There is no refund API.
- **The merchant portal** (my.ezeepayments.com) was the only place used to see whether a payment
  went through, apart from the postback. Its transaction list has the date, customer name and email,
  amount, transaction number, status and reconciliation date.

## From EzeePay's integration notes, not independently checked

- Order IDs are limited to 50 characters.
- The JMD minimum is J$1,000 and the general maximum J$200,000.
- Error numbers 32 (amount), 33 (order ID), 34 (duplicate order ID) and 40 (authentication).
- The sandbox test card `4242 4242 4242 4242`.
