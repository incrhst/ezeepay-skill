// Checks references/ezeepay.ts against the shared vectors and a stubbed fetch.
// Run from the repository root (Node 22.18 or later):  node --test test/ezeepay.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import * as ezeepay from "../skills/ezeepay/references/ezeepay.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../skills/ezeepay/references/test-vectors.json", import.meta.url), "utf8"),
);
const SECRET: string = vectors.postback_secret;
const HASH_SECRET: string = vectors.hash_secret;

const isEzeePayError = (kind: string) => (err: unknown) =>
  err instanceof ezeepay.EzeePayError && err.kind === kind;

test("signatures and postback URLs match the vectors", async () => {
  for (const c of vectors.signatures) {
    assert.equal(await ezeepay.postbackSignature(SECRET, c.ref), c.signature);
    assert.equal(await ezeepay.postbackUrl("https://shop.example/ezeepay/postback/", c.ref, SECRET), c.url);
    assert.equal(await ezeepay.verifyPostbackSignature(SECRET, c.ref, c.signature), true);
  }
});

test("order tags match the vectors", async () => {
  for (const c of vectors.tags) {
    assert.equal(await ezeepay.taggedOrderId(HASH_SECRET, c.order_id), c.tagged);
    assert.equal(await ezeepay.verifyTaggedOrderId(HASH_SECRET, c.tagged), c.order_id);
    assert.equal(await ezeepay.verifyTaggedOrderId(HASH_SECRET, c.order_id), null);
    assert.equal(await ezeepay.verifyTaggedOrderId(HASH_SECRET, `${c.order_id}:000000000000`), null);
  }
  await assert.rejects(ezeepay.taggedOrderId(HASH_SECRET, "x".repeat(38)), isEzeePayError("invalid"));
});

test("amounts match the vectors", () => {
  for (const c of vectors.amounts) {
    if (c.error) assert.throws(() => ezeepay.formatAmount(c.amount, c.currency), isEzeePayError("invalid"), JSON.stringify(c));
    else assert.equal(ezeepay.formatAmount(c.amount, c.currency), c.sends, JSON.stringify(c));
  }
});

test("postbacks parse as the vectors say", () => {
  for (const c of vectors.postbacks) {
    const p = ezeepay.parsePostback(c.body);
    assert.deepEqual(
      {
        order_id: p.orderId,
        paid: p.paid,
        response_code: p.responseCode,
        transaction_number: p.transactionNumber,
        description: p.description,
      },
      c.parsed,
    );
  }
});

test("postbacks are judged as the vectors say", async () => {
  for (const c of vectors.judgements) {
    const verdict = await ezeepay.judgePostback(SECRET, c.ref, c.signature, c.body);
    assert.equal(verdict.action, c.action, c.case);
  }
});

test("nothing verifies without a secret", async () => {
  const { ref, signature } = vectors.signatures[0];
  assert.equal(await ezeepay.verifyPostbackSignature("", ref, signature), false);
  assert.equal(await ezeepay.verifyPostbackSignature(SECRET, ref, ""), false);
  assert.equal(await ezeepay.verifyPostbackSignature(SECRET, ref, null), false);
  await assert.rejects(ezeepay.postbackSignature("", ref), isEzeePayError("invalid"));
});

test("postback URL refuses http and unsafe refs", async () => {
  await assert.rejects(ezeepay.postbackUrl("http://shop.example/ezeepay/postback", "ORD-1", SECRET));
  for (const ref of ["", "a/b", "a b", "a?b", "x".repeat(51)]) {
    await assert.rejects(ezeepay.postbackUrl("https://shop.example/ezeepay/postback", ref, SECRET));
  }
});

test("checkout form escapes every value", () => {
  const form = ezeepay.checkoutFormHtml({
    checkoutUrl: ezeepay.URLS.sandbox.checkout,
    token: "tok",
    amount: "1500",
    currency: "JMD",
    orderId: "ORD-1",
    customerName: 'Ann "<script>alert(1)</script>',
    emailAddress: "ann@example.com",
  });
  assert.ok(!form.includes("<script>alert(1)</script>"));
  assert.ok(form.includes("&lt;script&gt;"));
  assert.ok(form.includes('action="https://secure-test.ezeepayments.com"'));
  for (const name of ["token", "amount", "currency", "order_id", "customer_name", "email_address", "platform"]) {
    assert.ok(form.includes(`name="${name}"`), name);
  }
  const manual = ezeepay.checkoutFormHtml({
    checkoutUrl: ezeepay.URLS.live.checkout, token: "t", amount: "20.57", currency: "USD",
    orderId: "ORD-1", customerName: "Ann", emailAddress: "ann@example.com", autoSubmit: false,
  });
  assert.ok(!manual.includes("<script>") && manual.includes("<button"));
});

// ── Token request, with fetch stubbed ──────────────────────────────────────

type Seen = { url: string; headers: Record<string, string>; form: Record<string, string> };
let seen: Seen | null = null;

function stubFetch(status: number, body: unknown) {
  seen = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen = {
      url: String(url),
      headers: Object.fromEntries(Object.entries(init?.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      form: Object.fromEntries(init?.body as URLSearchParams),
    };
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

async function ask(overrides: Partial<ezeepay.TokenRequest> = {}) {
  return ezeepay.requestToken({
    licenceKey: "key-abc",
    env: "sandbox",
    amount: "1500",
    currency: "jmd",
    orderId: "ORD-1",
    postBackUrl: await ezeepay.postbackUrl("https://shop.example/ezeepay/postback", "ORD-1", SECRET),
    returnUrl: "https://shop.example/pay/done",
    cancelUrl: "https://shop.example/pay/done?cancelled=1",
    ...overrides,
  });
}

test("token granted", async () => {
  stubFetch(200, { result: { status: 1, message: "Success", token: "tok-123" } });
  assert.deepEqual(await ask(), {
    token: "tok-123", amount: "1500", currency: "JMD", orderId: "ORD-1",
    checkoutUrl: "https://secure-test.ezeepayments.com",
  });
  assert.equal(seen!.url, "https://api-test.ezeepayments.com/v1/custom_token/");
  assert.equal(seen!.headers.licence_key, "key-abc");
  assert.equal(seen!.headers.site, "https://test.com");
  assert.equal(seen!.form.amount, "1500");
  assert.equal(seen!.form.currency, "JMD");
  assert.equal(seen!.form.order_id, "ORD-1");
  assert.ok(seen!.form.post_back_url.startsWith("https://shop.example/ezeepay/postback/ORD-1/"));
});

test("USD keeps its cents, live uses the stored site", async () => {
  stubFetch(200, { result: { status: 1, token: "tok-usd" } });
  const granted = await ask({ env: "live", amount: 525.67, currency: "USD", site: "https://shop.example/" });
  assert.equal(granted.amount, "525.67");
  assert.equal(granted.checkoutUrl, "https://secure.ezeepayments.com");
  assert.equal(seen!.url, "https://api.ezeepayments.com/v1/custom_token/");
  assert.equal(seen!.headers.site, "https://shop.example");
});

test("token refused, gateway down, and not JSON", async () => {
  stubFetch(200, { result: { status: 0, message: "invalid site address" } });
  await assert.rejects(ask(), (err: unknown) =>
    isEzeePayError("refused")(err) && /invalid site address/.test(String(err)) && !/key-abc/.test(String(err)));
  for (const status of [502, 503, 504]) {
    stubFetch(status, "<html>Bad gateway</html>");
    await assert.rejects(ask(), isEzeePayError("unavailable"));
  }
  stubFetch(200, "<html>maintenance</html>");
  await assert.rejects(ask(), isEzeePayError("refused"));
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(ask(), isEzeePayError("unavailable"));
});

test("bad input never reaches EzeePay", async () => {
  stubFetch(200, { result: { status: 1, token: "tok" } });
  const bad: Partial<ezeepay.TokenRequest>[] = [
    { amount: "999" }, { amount: "1500.50" }, { orderId: "x".repeat(51) }, { licenceKey: "" },
    { returnUrl: "http://shop.example/done" }, { currency: "EUR" }, { env: "live" },
  ];
  for (const overrides of bad) {
    await assert.rejects(ask(overrides), isEzeePayError("invalid"), JSON.stringify(overrides));
  }
  assert.equal(seen, null);
});

test("readPostbackBody takes JSON and form bodies", async () => {
  const json = new Request("https://shop.example/p", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ OrderID: "ORD-1", ResponseCode: 1 }),
  });
  assert.deepEqual(await ezeepay.readPostbackBody(json), { OrderID: "ORD-1", ResponseCode: 1 });
  const form = new Request("https://shop.example/p", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "OrderID=ORD-1&ResponseCode=1&ResponseDescription=Approved+OK",
  });
  assert.deepEqual(await ezeepay.readPostbackBody(form), {
    OrderID: "ORD-1", ResponseCode: "1", ResponseDescription: "Approved OK",
  });
});

// ── HMAC, status and subscriptions ─────────────────────────────────────────

test("purposes keep postback URLs apart", async () => {
  for (const c of vectors.purposes) {
    assert.equal(await ezeepay.postbackSignature(SECRET, c.ref, c.purpose), c.signature);
    for (const other of vectors.purposes) {
      assert.equal(await ezeepay.verifyPostbackSignature(SECRET, c.ref, c.signature, other.purpose), c === other);
    }
  }
});

test("EzeePay signatures verify as the vectors say", async () => {
  for (const c of vectors.hmac) {
    const headers = new Headers({ "Content-Type": c.content_type });
    if (c.header) headers.set("ezpmnts-signature", c.header);
    assert.deepEqual(await ezeepay.verifyHmac(vectors.hmac_secret, c.body, headers),
      { valid: c.valid, found: c.found, signed: c.signed }, c.case);
    assert.equal((await ezeepay.verifyHmac("", c.body, headers)).valid, false);
    assert.equal((await ezeepay.verifyHmac("another secret", c.body, headers)).valid, false);
  }
});

test("subscription postbacks and cancellations are judged", async () => {
  for (const c of vectors.subscription_judgements) {
    const verdict = await ezeepay.judgeSubscriptionPostback(SECRET, c.ref, c.signature, c.body);
    assert.equal(verdict.action, c.action, c.case);
  }
  const body = { cancellation_date: "2026-12-22 10:00:00", transaction_number: "T1", order_id: "EZ-1" };
  const notice = await ezeepay.judgeCancellation(SECRET, "SUB-1", vectors.purposes[2].signature, body);
  assert.deepEqual([notice.action, notice.transactionNumber], ["cancelled", "T1"]);
  assert.equal((await ezeepay.judgeCancellation(SECRET, "SUB-1", "x", body)).action, "ignore");
});

test("end dates match the vectors", () => {
  for (const c of vectors.end_dates) {
    if (c.error) assert.throws(() => ezeepay.formatEndDate(c.end, c.today), isEzeePayError("invalid"), c.end);
    else assert.equal(ezeepay.formatEndDate(c.end, c.today), c.sends);
  }
});

const ACCOUNT = { licenceKey: "key-abc", env: "sandbox" as const };

test("transaction status and replay", async () => {
  for (const [text, state] of [["Approved", "approved"], ["Failed", "failed"], ["Pending", "unknown"]]) {
    stubFetch(200, { result: { status: 1, transaction_status: text, response_message: "m" } });
    assert.deepEqual(await ezeepay.transactionStatus({ ...ACCOUNT, token: "tok" }), { state, message: "m" });
  }
  assert.equal(seen!.url, "https://api-test.ezeepayments.com/v1.1/transaction/status/");
  assert.deepEqual(seen!.form, { token: "tok" });
  stubFetch(200, { result: { status: 0, message: "not found" } });
  await assert.rejects(ezeepay.transactionStatus({ ...ACCOUNT, token: "tok" }), isEzeePayError("refused"));
  stubFetch(200, { result: { status: 1, message: "replay postback successful" } });
  await ezeepay.replayPostback({ ...ACCOUNT, token: "tok" });
  assert.equal(seen!.url, "https://api-test.ezeepayments.com/v1.1/replay_postback/");
});

test("create, check and cancel a subscription", async () => {
  stubFetch(200, { result: { status: 1, subscription_id: "39" } });
  const wanted = { ...ACCOUNT, amount: 5000, currency: "jmd", frequency: "monthly" as const };
  assert.deepEqual(
    await ezeepay.createSubscription({ ...wanted, endDate: "2099-12-31", postBackUrl: "https://shop.example/s" }),
    { subscriptionId: "39", amount: "5000", currency: "JMD", frequency: "monthly" },
  );
  assert.equal(seen!.url, "https://api-test.ezeepayments.com/v1.1/subscription/create/");
  assert.deepEqual(seen!.form, {
    amount: "5000", currency: "JMD", frequency: "monthly", end_date: "31/12/2099", post_back_url: "https://shop.example/s",
  });
  stubFetch(200, { result: { status: 0, message: { frequency: "not allowed" } } });
  await assert.rejects(ezeepay.createSubscription(wanted), /frequency: not allowed/);
  stubFetch(200, {});
  await assert.rejects(ezeepay.createSubscription({ ...wanted, frequency: "month" as never }), isEzeePayError("invalid"));
  await assert.rejects(ezeepay.createSubscription({ ...wanted, postBackUrl: "http://shop.example/s" }), isEzeePayError("invalid"));
  assert.equal(seen, null);

  for (const [text, state] of [["Active", "active"], ["Cancelled by user", "cancelled"], ["Ended", "ended"], ["?", "unknown"]]) {
    stubFetch(200, { result: { status: 1, message: text } });
    assert.equal((await ezeepay.subscriptionStatus({ ...ACCOUNT, transactionNumber: "T1" })).state, state);
  }
  assert.deepEqual(seen!.form, { TransactionNumber: "T1" });
  stubFetch(200, { result: { status: 1, message: "Cancel subscription was successful." } });
  assert.match(await ezeepay.cancelSubscription({ ...ACCOUNT, transactionNumber: "T1" }), /successful/);
  assert.equal(seen!.url, "https://api-test.ezeepayments.com/v1.1/subscription/cancel/");
  stubFetch(503, "");
  await assert.rejects(ezeepay.cancelSubscription({ ...ACCOUNT, transactionNumber: "T1" }), isEzeePayError("unavailable"));
});

test("the checkout form can start a subscription", () => {
  const base = {
    checkoutUrl: ezeepay.URLS.sandbox.checkout, token: "t", amount: "5000", currency: "JMD",
    orderId: "ORD-1", customerName: "Ann", emailAddress: "ann@example.com",
  };
  assert.ok(!ezeepay.checkoutFormHtml(base).includes("recurring"));
  const form = ezeepay.checkoutFormHtml({ ...base, subscriptionId: "39" });
  assert.ok(form.includes('name="recurring" value="true"') && form.includes('name="subscription_id" value="39"'));
});
