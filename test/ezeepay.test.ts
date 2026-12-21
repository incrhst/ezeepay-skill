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
