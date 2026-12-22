# EzeePay in a Next.js app (App Router, Postgres)

For a Next.js 15 or 16 site with a SQL database (the examples use Drizzle). Read `SKILL.md`
first: this page only shows where the pieces go.

If the project's own instructions say its Next.js version differs from what you know, read the
route handler guide in `node_modules/next/dist/docs/` before copying the signatures below.

## Files

| File | What it does |
|---|---|
| `src/lib/ezeepay.ts` | A copy of `references/ezeepay.ts`, with `import "server-only";` as its first line. |
| `src/app/pay/[link]/page.tsx` | The page a pay link opens. Shows the order and a **Pay** button. Changes nothing. |
| `src/app/pay/[link]/start/route.ts` | `POST`: starts a payment and returns the page that posts to EzeePay. |
| `src/app/api/webhooks/ezeepay/[ref]/[sig]/route.ts` | `POST`: the postback. |
| `src/app/pay/[link]/done/page.tsx` | Return and cancel page. Reads the database and re-checks while waiting. |

`link` is an unguessable token for the order (a random UUID stored on it), not the order's
primary key and not the payment's `ref`.

**If the app has a `proxy.ts` or `middleware.ts` that requires a session,** the postback path
must be outside its matcher. Putting it under a path the matcher already excludes, such as
`api/webhooks`, is the simplest way.

## Environment

```
EZEEPAY_ENV=sandbox                 # or live
EZEEPAY_LICENCE_KEY_SANDBOX=...
EZEEPAY_LICENCE_KEY_LIVE=...
EZEEPAY_SITE=https://shop.example   # the address registered with EzeePay; unused in the sandbox
EZEEPAY_POSTBACK_SECRET=...         # openssl rand -hex 32
EZEEPAY_HMAC_SECRET=...             # optional: the Secret Key from the EzeePay admin panel
EZEEPAY_HMAC_REQUIRED=              # set to 1 only after real postbacks have verified
APP_URL=https://shop.example        # base for callback URLs; never taken from the request
```

On a preview deployment the postback still has to reach a public HTTPS URL, so point `APP_URL`
at that deployment and keep `EZEEPAY_ENV=sandbox` there.

## Table

One row per payment attempt. Its `id` is the `order_id` sent to EzeePay and the `ref` in the
postback URL.

```ts
export const payments = pgTable("payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id").notNull(),
  env: text("env").notNull(),                 // "sandbox" | "live", fixed when the payment starts
  amount: text("amount").notNull(),           // exactly the string sent to EzeePay
  currency: text("currency").notNull(),
  status: text("status").notNull().default("started"), // started | paid | declined | cancelled
  token: text("token"),                       // for the status and replay calls; never log it
  transactionNumber: text("transaction_number"),
  responseDescription: text("response_description"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  paidAt: timestamp("paid_at", { withTimezone: true }),
});
```

## Start a payment

The snippets leave out the imports of `db`, the tables and Drizzle's `and`, `eq`, `ne` and `isNull`.

```ts
// src/app/pay/[link]/start/route.ts
import { checkoutFormHtml, EzeePayError, postbackUrl, requestToken } from "@/lib/ezeepay";

export async function POST(_req: Request, { params }: { params: Promise<{ link: string }> }) {
  const { link } = await params;
  const order = await db.query.orders.findFirst({ where: eq(orders.payLink, link) });
  if (!order) return new Response("Not found", { status: 404 });
  const base = process.env.APP_URL!;
  if (order.paidAt) return Response.redirect(`${base}/pay/${link}/done`, 303);

  const env = process.env.EZEEPAY_ENV === "live" ? "live" : "sandbox";
  const [payment] = await db
    .insert(payments)
    .values({ orderId: order.id, env, amount: String(order.total), currency: order.currency })
    .returning();

  try {
    const granted = await requestToken({
      licenceKey: env === "live" ? process.env.EZEEPAY_LICENCE_KEY_LIVE! : process.env.EZEEPAY_LICENCE_KEY_SANDBOX!,
      env,
      amount: order.total,
      currency: order.currency,
      orderId: payment.id,
      postBackUrl: await postbackUrl(`${base}/api/webhooks/ezeepay`, payment.id, process.env.EZEEPAY_POSTBACK_SECRET!),
      returnUrl: `${base}/pay/${link}/done`,
      cancelUrl: `${base}/pay/${link}/done?cancelled=1`,
      site: process.env.EZEEPAY_SITE,
    });
    await db.update(payments).set({ token: granted.token }).where(eq(payments.id, payment.id));
    const form = checkoutFormHtml({
      checkoutUrl: granted.checkoutUrl,
      token: granted.token,
      amount: granted.amount,
      currency: granted.currency,
      orderId: granted.orderId,
      customerName: order.customerName,
      emailAddress: order.customerEmail,
    });
    return new Response(`<!doctype html><meta charset="utf-8"><title>Going to payment</title><p>Taking you to the secure payment page…</p>${form}`, {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  } catch (err) {
    // Alert a person here (throttled). err.kind === "unavailable" means EzeePay is down.
    console.error("[ezeepay] no token", err instanceof EzeePayError ? `${err.kind}: ${err.message}` : err);
    return Response.redirect(`${base}/pay/${link}?card=unavailable`, 303);
  }
}
```

`String(order.total)` assumes the total is stored as a decimal or integer, not a float. If the
form on `page.tsx` is a plain `<form method="post" action="start">`, it works without scripts.

## Postback

```ts
// src/app/api/webhooks/ezeepay/[ref]/[sig]/route.ts
import { judgePostback, parsePostbackBody, verifyHmac } from "@/lib/ezeepay";

export async function POST(req: Request, { params }: { params: Promise<{ ref: string; sig: string }> }) {
  const { ref, sig } = await params;
  const raw = await req.text(); // the HMAC is over the raw body, so read it before parsing
  const body = parsePostbackBody(raw, req.headers.get("content-type") ?? "");
  const verdict = await judgePostback(process.env.EZEEPAY_POSTBACK_SECRET ?? "", ref, sig, body);

  if (verdict.action === "ignore") {
    console.warn("[ezeepay] postback ignored:", verdict.reason);
    return Response.json({ status: "ignored" });
  }

  if (process.env.EZEEPAY_HMAC_SECRET) {
    const hmac = await verifyHmac(process.env.EZEEPAY_HMAC_SECRET, raw, req.headers);
    if (!hmac.valid) console.error("[ezeepay] HMAC did not verify", { ref, found: hmac.found }); // alert a person
    else console.info("[ezeepay] HMAC ok", { ref, signed: hmac.signed });
    if (!hmac.valid && process.env.EZEEPAY_HMAC_REQUIRED === "1") return Response.json({ status: "ignored" });
  }

  if (verdict.action === "declined") {
    // Only a payment still in progress can become declined.
    await db
      .update(payments)
      .set({ status: "declined", responseDescription: verdict.description })
      .where(and(eq(payments.id, ref), eq(payments.status, "started")));
    return Response.json({ status: "received" });
  }

  // Paid. One transaction: claim the payment, then mark the order paid.
  const fulfilled = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(payments)
      .set({ status: "paid", paidAt: new Date(), transactionNumber: verdict.transactionNumber || null })
      .where(and(eq(payments.id, ref), ne(payments.status, "paid")))
      .returning();
    if (!claimed) return null; // already paid, or no such payment
    await tx
      .update(orders)
      .set({ paidAt: new Date(), paidAmount: claimed.amount, paidCurrency: claimed.currency })
      .where(and(eq(orders.id, claimed.orderId), isNull(orders.paidAt)));
    return claimed;
  });
  if (!fulfilled) return Response.json({ status: "already_processed" });

  // Emails, calendar entries and the like go after the transaction, and must be safe to run twice.
  await afterPayment(fulfilled.orderId);
  return Response.json({ status: "success" });
}
```

- A payment that was `declined` or `cancelled` can still become `paid`: a buyer may retry on
  EzeePay's page, and the claim only refuses a second `paid`.
- If two attempts for one order are both paid, the second `orders` update changes nothing. List
  payments that are `paid` on an order whose `paidAmount` is already set: each is a double
  payment to refund.
- If `afterPayment` throws, the response is a 500 but the order is already paid. Make it
  retryable from an admin screen, not dependent on EzeePay sending the postback again.

- Leave `EZEEPAY_HMAC_REQUIRED` unset until `references/hmac.md` steps 1 to 3 are done.
- A cron route that calls `replayPostback` for payments still `started` after a few minutes
  recovers lost postbacks. They come back through this same route.

## Subscriptions

Add two routes beside the postback, `api/webhooks/ezeepay/subscription/[ref]/[sig]` and
`api/webhooks/ezeepay/cancellation/[ref]/[sig]`, using `judgeSubscriptionPostback` and
`judgeCancellation`. Tables, rules and the order of steps are in `references/subscriptions.md`.

## Return page

`done/page.tsx` is a server component that reads the order by `link`:

- order paid → the confirmation.
- latest payment declined → "Your card was declined, so you haven't been charged", with the Pay
  button again.
- `?cancelled=1` and not paid → mark the latest `started` payment `cancelled`, show the Pay button.
- otherwise → "Confirming your payment…" and re-check every few seconds (a small client component
  calling `router.refresh()`), counting from when this page first loaded. After two minutes,
  offer the Pay button again.

Never read `ResponseCode` from `searchParams` as proof of payment.
