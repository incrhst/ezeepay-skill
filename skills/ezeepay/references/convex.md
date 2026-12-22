# EzeePay on Convex

For a Convex backend, with any front end (a static site, Next.js, a chat-driven order flow).
Read `SKILL.md` first: this page only shows where the pieces go.

`references/ezeepay.ts` runs in Convex's default runtime: `fetch`, `crypto.subtle` and
`AbortSignal.timeout` are all available, so no `"use node"` is needed. Copy it to
`convex/ezeepay.ts`. It exports plain helpers, not Convex functions.

## Environment

```bash
npx convex env set EZEEPAY_ENV sandbox            # or live
npx convex env set EZEEPAY_LICENCE_KEY_SANDBOX ...
npx convex env set EZEEPAY_LICENCE_KEY_LIVE ...
npx convex env set EZEEPAY_SITE https://shop.example   # the address registered with EzeePay
npx convex env set EZEEPAY_POSTBACK_SECRET "$(openssl rand -hex 32)"
npx convex env set EZEEPAY_HMAC_SECRET ...             # optional: the Secret Key from the EzeePay admin panel
npx convex env set SITE_URL https://shop.example       # where buyers are sent back to
```

The postback goes to the deployment's own HTTP address, `process.env.CONVEX_SITE_URL` (the
`.convex.site` one). It is HTTPS, public and has no login in front of it. If the site proxies a
path on its own domain to Convex, a redirect on the way will lose the postback, so use
`CONVEX_SITE_URL` directly.

## Table

```ts
// convex/schema.ts
payments: defineTable({
  ref: v.string(),                 // random UUID: the order_id sent to EzeePay and the ref in the postback URL
  orderId: v.id("orders"),
  env: v.union(v.literal("sandbox"), v.literal("live")),
  amount: v.string(),              // exactly the string sent to EzeePay
  currency: v.string(),
  status: v.union(v.literal("started"), v.literal("paid"), v.literal("declined"), v.literal("cancelled")),
  token: v.optional(v.string()),   // for the status and replay calls; never log it
  transactionNumber: v.optional(v.string()),
  responseDescription: v.optional(v.string()),
  paidAt: v.optional(v.number()),
}).index("by_ref", ["ref"]).index("by_order", ["orderId"]),
```

## Mutations

A Convex mutation is a transaction, so claiming the payment and marking the order paid in one
mutation is what makes fulfilment happen once, however many times the postback arrives.

```ts
// convex/payments.ts
export const start = internalMutation({
  args: { orderId: v.id("orders"), env: v.union(v.literal("sandbox"), v.literal("live")), amount: v.string(), currency: v.string() },
  handler: async (ctx, args) => {
    const ref = crypto.randomUUID();
    await ctx.db.insert("payments", { ...args, ref, status: "started" });
    return ref;
  },
});

export const saveToken = internalMutation({
  args: { ref: v.string(), token: v.string() },
  handler: async (ctx, { ref, token }) => {
    const payment = await ctx.db.query("payments").withIndex("by_ref", (q) => q.eq("ref", ref)).unique();
    if (payment) await ctx.db.patch(payment._id, { token });
  },
});

export const recordPostback = internalMutation({
  args: { ref: v.string(), paid: v.boolean(), transactionNumber: v.string(), description: v.string() },
  handler: async (ctx, args) => {
    const payment = await ctx.db.query("payments").withIndex("by_ref", (q) => q.eq("ref", args.ref)).unique();
    if (!payment) return "unknown";
    if (!args.paid) {
      // Only a payment still in progress can become declined.
      if (payment.status === "started") {
        await ctx.db.patch(payment._id, { status: "declined", responseDescription: args.description });
      }
      return "received";
    }
    if (payment.status === "paid") return "already_processed";
    await ctx.db.patch(payment._id, {
      status: "paid",
      paidAt: Date.now(),
      transactionNumber: args.transactionNumber || undefined,
    });
    const order = await ctx.db.get(payment.orderId);
    if (order && !order.paidAt) {
      await ctx.db.patch(order._id, { paidAt: Date.now(), paidAmount: payment.amount, paidCurrency: payment.currency });
      // Emails and other side effects run after the transaction commits.
      await ctx.scheduler.runAfter(0, internal.orders.afterPayment, { orderId: order._id });
    }
    return "success";
  },
});
```

If two attempts for one order are both paid, the second leaves the order as it is. List payments
that are `paid` on an order paid by another payment: each is a double payment to refund.

## HTTP routes

```ts
// convex/http.ts
import { checkoutFormHtml, judgePostback, parsePostbackBody, postbackUrl, requestToken, verifyHmac } from "./ezeepay";

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// The buyer pressed Pay on the site: POST <CONVEX_SITE_URL>/pay/start/<pay link token>
http.route({
  pathPrefix: "/pay/start/",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const link = decodeURIComponent(new URL(req.url).pathname.split("/").pop() ?? "");
    const order = await ctx.runQuery(internal.orders.byPayLink, { link });
    const site = process.env.SITE_URL!;
    if (!order) return html("Not found", 404);
    const done = `${site}/order?link=${encodeURIComponent(link)}`;
    if (order.paidAt) return new Response(null, { status: 303, headers: { Location: done } });

    const env = process.env.EZEEPAY_ENV === "live" ? "live" : "sandbox";
    const ref = await ctx.runMutation(internal.payments.start, {
      orderId: order._id, env, amount: String(order.total), currency: order.currency,
    });
    try {
      const granted = await requestToken({
        licenceKey: env === "live" ? process.env.EZEEPAY_LICENCE_KEY_LIVE! : process.env.EZEEPAY_LICENCE_KEY_SANDBOX!,
        env,
        amount: order.total,
        currency: order.currency,
        orderId: ref,
        postBackUrl: await postbackUrl(`${process.env.CONVEX_SITE_URL}/ezeepay/postback`, ref, process.env.EZEEPAY_POSTBACK_SECRET!),
        returnUrl: done,
        cancelUrl: `${done}&cancelled=1`,
        site: process.env.EZEEPAY_SITE,
      });
      await ctx.runMutation(internal.payments.saveToken, { ref, token: granted.token });
      return html(
        `<!doctype html><meta charset="utf-8"><title>Going to payment</title><p>Taking you to the secure payment page…</p>` +
          checkoutFormHtml({
            checkoutUrl: granted.checkoutUrl, token: granted.token, amount: granted.amount, currency: granted.currency,
            orderId: granted.orderId, customerName: order.customerName, emailAddress: order.customerEmail,
          }),
      );
    } catch (e) {
      // Alert a person here (throttled).
      console.error("[ezeepay] no token", e instanceof Error ? e.message : e);
      return new Response(null, { status: 303, headers: { Location: `${done}&card=unavailable` } });
    }
  }),
});

// EzeePay → POST <CONVEX_SITE_URL>/ezeepay/postback/<ref>/<signature>
http.route({
  pathPrefix: "/ezeepay/postback/",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const [ref, sig] = new URL(req.url).pathname.split("/").slice(-2).map(decodeURIComponent);
    const raw = await req.text(); // the HMAC is over the raw body, so read it before parsing
    const body = parsePostbackBody(raw, req.headers.get("content-type") ?? "");
    const verdict = await judgePostback(process.env.EZEEPAY_POSTBACK_SECRET ?? "", ref, sig, body);
    if (verdict.action === "ignore") {
      console.warn("[ezeepay] postback ignored:", verdict.reason);
      return json({ status: "ignored" });
    }
    if (process.env.EZEEPAY_HMAC_SECRET) {
      const hmac = await verifyHmac(process.env.EZEEPAY_HMAC_SECRET, raw, req.headers);
      console.info("[ezeepay] HMAC", { ref, valid: hmac.valid, found: hmac.found, signed: hmac.signed });
      // Once real postbacks have verified (references/hmac.md), alert and return "ignored" when !hmac.valid.
    }
    const status = await ctx.runMutation(internal.payments.recordPostback, {
      ref,
      paid: verdict.action === "paid",
      transactionNumber: verdict.transactionNumber,
      description: verdict.description,
    });
    return json({ status }, status === "unknown" ? 404 : 200);
  }),
});
```

Notes:

- The Pay button is a plain form on the site: `<form method="post" action="https://<deployment>.convex.site/pay/start/<link>">`.
  A form post navigates the browser there, so no CORS setup is needed. Don't start a payment
  from a `GET`: chat apps open links to build previews.
- A pay link sent by WhatsApp or SMS should open a page on the site that shows the order and the
  Pay button. Unlike a gateway that returns a hosted page URL, EzeePay cannot be reached by
  redirecting to a stored URL: every visit needs a fresh token and a posted form.
- If a postback doesn't arrive, a scheduled action can call `replayPostback` with the stored
  token. It comes back through the same route.
- For subscriptions add `/ezeepay/subscription/` and `/ezeepay/cancellation/` routes the same way,
  with `judgeSubscriptionPostback` and `judgeCancellation`. Convex has no unique constraint: look
  the transaction number up by index and insert it in the same mutation, which is a transaction.
  See `references/subscriptions.md`.
- The return page lives on the site and reads the order by its link with a query. Convex queries
  are live, so "Confirming your payment…" turns into the confirmation by itself when the postback
  lands. After two minutes of waiting, show the Pay button again.
- `String(order.total)` assumes totals are whole numbers or have at most two decimals. Keep JMD
  totals in whole dollars.
