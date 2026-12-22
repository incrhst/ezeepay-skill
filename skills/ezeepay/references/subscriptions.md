# Subscriptions (recurring billing)

EzeePay can charge a card again on a schedule. You create a subscription, the buyer pays the
first time through the normal checkout, and EzeePay makes the later charges.

**Where this comes from.** EzeePay's API document of July 2025. The December 2026 document is a
"One-Time Payments Edition" and leaves subscriptions out. The three endpoints still answered in
the sandbox on 22 December 2026, but no subscription has been run end to end with this code.
EzeePay's 2026 introduction lists recurring billing as a Pro plan feature. Before building:

- [ ] Ask EzeePay to confirm that subscriptions are supported and switched on for the account.
- [ ] Run a `daily` subscription in the sandbox for three days and answer the questions at the end.

## Endpoints

All are `POST`, form-encoded, with the `licence_key` and `site` headers, under
`https://api-test.ezeepayments.com/v1.1/` (live: `https://api.ezeepayments.com/v1.1/`).

| Path | Send | Success (`result.status` is 1) |
|---|---|---|
| `subscription/create/` | See below | `subscription_id` |
| `subscription/status/` | `TransactionNumber` | `message`: `Active`, `Cancelled by user` or `Ended` |
| `subscription/cancel/` | `TransactionNumber` | `message`: `Cancel subscription was successful.` |

On failure `status` is 0 and `message` is text, or an object of field and problem.

**Status and cancel take a `TransactionNumber`, not the `subscription_id`.** Without the first
payment's number you cannot cancel a customer's subscription from code. Store it.

| Field of `create` | | Value |
|---|---|---|
| `amount`, `currency` | Required | As in a token request |
| `frequency` | Required | `daily`, `weekly`, `monthly`, `quarterly` or `annually` |
| `end_date` | Optional | A future date as `d/m/Y`: `31/12/2027` |
| `description` | Optional | Shown to the buyer at checkout |
| `post_back_url` | Optional, always send it | HTTPS. Use a private URL with purpose `subscription` |
| `cancellation_notification_url` | Optional, always send it | HTTPS. Use purpose `cancellation` |

## Start one

1. **Create your own subscription row**, `pending`, with a random `ref`.
2. **Create the EzeePay subscription,** one per subscriber. The document would allow one shared by
   everyone on a plan, but then renewals could not have a private URL per customer. Save
   `subscription_id` before going on. If the buyer gives up and returns, use it again.
3. **Request a token** for the same amount and currency, as for any payment.
4. **Post the checkout form** with two more fields: `recurring` = `true` and `subscription_id`.
5. **The first payment's postback** marks the subscription active. Save its `TransactionNumber`.

```python
made = create_subscription(
    **account, amount=5000, currency="JMD", frequency="monthly", description="Gold membership",
    post_back_url=postback_url(f"{base}/ezeepay/subscription", sub.ref, secret, "subscription"),
    cancellation_notification_url=postback_url(f"{base}/ezeepay/cancellation", sub.ref, secret, "cancellation"),
)
granted = request_token(**account, amount=5000, currency="JMD", order_id=payment.id, post_back_url=..., ...)
page = checkout_form_html(..., subscription_id=made["subscription_id"])
```

TypeScript has the same functions: `createSubscription`, `postbackUrl(..., "subscription")`,
`checkoutFormHtml({ ..., subscriptionId })`.

**Get consent.** Show the amount, how often, when it ends and how to cancel, next to the button,
and keep a record of what was shown and when.

## Tables

```sql
create table subscriptions (
  id uuid primary key,
  ref text not null unique,              -- in the private URLs
  customer_id uuid not null,
  env text not null,                     -- sandbox | live
  merchant_account text not null,        -- whose key was used
  amount text not null, currency text not null, frequency text not null,
  ezeepay_subscription_id text,
  first_transaction_number text,         -- needed for status and cancel
  status text not null default 'pending',-- pending | active | past_due | cancelling | cancelled | ended
  paid_through timestamptz,              -- access is decided by this, not by status
  cancel_requested_at timestamptz
);
create table subscription_charges (
  subscription_id uuid not null references subscriptions(id),
  env text not null,
  transaction_number text not null,
  amount text not null, currency text not null,
  received_at timestamptz not null default now(),
  unique (env, transaction_number)       -- one charge counts once
);
```

## Record a charge

Judge a postback to the subscription URL with `judge_subscription_postback` /
`judgeSubscriptionPostback`. It does not compare the order ID, because EzeePay may send one of its
own. The first payment may reach the payment's URL, the subscription's URL, or both, so **both
handlers must use the same function**, in one transaction:

1. Insert into `subscription_charges`. If the transaction number is already there, stop.
2. Lock the subscription row and move `paid_through` on by one period, from the later of its
   current value and now.
3. Set `status` to `active`, unless it is `cancelling` or `cancelled`. Set
   `first_transaction_number` if it is empty.

- Add months from the original start day, not from the last date: 31 January, 28 February,
  31 March. Adding a month to 28 February each time loses three days for good.
- `review` means approved with no transaction number. Don't extend anything; alert a person.
- A charge that arrives after a cancellation is real money. Record it, alert, and refund it.
- `declined` sets `past_due` and tells the customer. It does not end access early.
- The amount is not in the postback. Record the subscription's amount, and check it against the
  merchant portal.

## Don't wait for a postback that may not come

Whether EzeePay reports a failed renewal, or retries it, is not documented. Decide access from
`paid_through` plus a few days' grace, and run a daily job over subscriptions past that date:

| `subscription_status` | Do |
|---|---|
| `active` | A charge may be late or its postback lost. Alert, and check the portal. Not proof of payment. |
| `cancelled`, `ended` | Set the same status. Access stops at `paid_through`. |
| `unknown`, or an error | Change nothing. Try again tomorrow. |

## Cancel

1. Save `cancel_requested_at` and set `cancelling`, so a crash cannot lose the request.
2. Call `cancel_subscription` with `first_transaction_number`.
3. On success set `cancelled`. Leave access until `paid_through`.
4. On `unavailable` the outcome is unknown: call `subscription_status` before trying again.
5. On `refused`, keep `cancelling` and alert a person. **Never tell a customer they are cancelled
   until EzeePay has agreed:** their card would still be charged.

A cancellation does not refund anything. Refunds are by email, as in `SKILL.md`.

**Cancelled at EzeePay's end.** EzeePay posts JSON to `cancellation_notification_url` with
`cancellation_date`, `transaction_number` and `order_id` (a number EzeePay made, not yours). Find
the subscription by the `ref` in the URL with `judge_cancellation` / `judgeCancellation`, then
confirm with `subscription_status` before setting `cancelled`.

## Changing a price or plan

There is no update call. Cancel the old subscription, then start a new one through checkout: the
customer has to enter their card again. Start the new one first and cancel the old once it is
paid, and handle the overlap (a credit or a refund).

## Is this the right tool?

It fits a fixed amount on a fixed schedule. For amounts that vary, trials, proration, or
customers who pay when reminded, send a normal pay link each period instead. That uses only the
one-time flow, which is proven in production.

## Find out in the sandbox

`python3 scripts/ezeepay.py probe --env sandbox --frequency daily --callbacks https://<your tunnel>/ezeepay`
creates a subscription and writes the page that starts it. Set `EZEEPAY_POSTBACK_SECRET` to your
app's so its handlers accept the postbacks. Then write down:

- [ ] Does the first payment post to the token's URL, the subscription's URL, or both?
- [ ] Does each renewal post, and to which URL?
- [ ] Does a renewal have its own `TransactionNumber`? If it repeats the first one, the unique
      key above would drop renewals: key on the number and the date instead.
- [ ] Which order ID does a renewal carry?
- [ ] Does status and cancel want the first `TransactionNumber`, or does the latest work too?
- [ ] Is a failed renewal posted, and is it retried?
- [ ] At what time are renewals charged, and what happens on the 31st?
- [ ] Are renewals and cancellation notices signed when HMAC is on?
- [ ] Does cancelling by API also send a cancellation notice?
