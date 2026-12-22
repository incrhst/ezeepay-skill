// EzeePay reference implementation in TypeScript.
//
// Uses only fetch and WebCrypto, so it runs unchanged on Node 20+, Deno, Bun,
// Cloudflare Workers, Vercel Functions and Convex (default runtime). Copy it
// into a project. It matches scripts/ezeepay.py function for function, and
// both are checked against references/test-vectors.json.

export const URLS = {
  sandbox: {
    token: "https://api-test.ezeepayments.com/v1/custom_token/",
    api: "https://api-test.ezeepayments.com/v1.1/",
    checkout: "https://secure-test.ezeepayments.com",
  },
  live: {
    token: "https://api.ezeepayments.com/v1/custom_token/",
    api: "https://api.ezeepayments.com/v1.1/",
    checkout: "https://secure.ezeepayments.com",
  },
} as const;

export type Env = keyof typeof URLS;
export type Currency = "JMD" | "USD";

export const SANDBOX_SITE = "https://test.com"; // the sandbox refuses any other `site` header
export const ORDER_ID_MAX = 50; // EzeePay's limit on order_id
export const JMD_MINIMUM = 1000; // EzeePay's documented minimum for JMD
export const FREQUENCIES = ["daily", "weekly", "monthly", "quarterly", "annually"] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const HMAC_FIELD = "EZPMNTS-Signature"; // where EzeePay puts its own signature, when HMAC is on
const REF_PATTERN = /^[A-Za-z0-9._:-]{1,50}$/;

/**
 * A request to EzeePay that cannot be made or was not granted.
 * kind: "invalid" (your input; EzeePay was not called), "refused" (EzeePay
 * answered no) or "unavailable" (no usable answer: treat the gateway as down,
 * offer another payment method and alert someone). After "unavailable" on a
 * create or cancel, EzeePay may still have done it: the outcome is unknown.
 */
export class EzeePayError extends Error {
  kind: "invalid" | "refused" | "unavailable";
  status?: number;
  constructor(message: string, kind: "invalid" | "refused" | "unavailable" = "invalid", status?: number) {
    super(message);
    this.name = "EzeePayError";
    this.kind = kind;
    this.status = status;
  }
}

// ── Amounts ────────────────────────────────────────────────────────────────

/**
 * The `amount` string EzeePay expects, for the token request and the form.
 * JMD is whole dollars ("1500"). USD keeps its cents ("20.57"); a whole USD
 * amount goes without decimals ("20"). Never cents as an integer.
 *
 * A JMD amount with cents is refused instead of being cut: round the order
 * total to whole dollars when you price it.
 */
export function formatAmount(amount: number | string, currency: string): string {
  const cur = (currency ?? "").trim().toUpperCase();
  if (cur !== "JMD" && cur !== "USD") {
    throw new EzeePayError(`EzeePay is only known to take JMD and USD, not "${currency}"`);
  }
  const text = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new EzeePayError(`"${amount}" is not an amount`);
  // Decimal arithmetic on the digits, so 20.57 never becomes 20.569999.
  const [wholeDigits, fraction = ""] = text.split(".");
  const padded = (fraction + "000").slice(0, 3);
  let cents = BigInt(wholeDigits) * 100n + BigInt(padded.slice(0, 2));
  if (padded[2] >= "5") cents += 1n; // round half up, as the Python version does
  if (cents <= 0n) throw new EzeePayError("The amount must be more than zero");
  const dollars = cents / 100n;
  const rest = cents % 100n;
  if (cur === "JMD") {
    if (rest !== 0n) {
      throw new EzeePayError(`JMD amounts are whole dollars; got ${text}. Round the order total when pricing it`);
    }
    if (dollars < BigInt(JMD_MINIMUM)) {
      throw new EzeePayError(`EzeePay's minimum is J$${JMD_MINIMUM}; got J$${dollars}`);
    }
  }
  return rest === 0n ? dollars.toString() : `${dollars}.${rest.toString().padStart(2, "0")}`;
}

// ── The private postback URL ───────────────────────────────────────────────

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

function sameText(a: string, b: string): boolean {
  // Constant time for equal lengths; the length of a signature is not a secret.
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

async function hmacHex(secret: string, message: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, message));
}

/** One payment, a subscription's renewals, or its cancellation notice. */
export type Purpose = "postback" | "subscription" | "cancellation";

/**
 * 32 hex characters that prove a postback came to a URL you issued.
 * HMAC-SHA256 keyed with your postback secret over "ezeepay-<purpose>:" + ref,
 * so a URL issued for one purpose is no use for another.
 */
export async function postbackSignature(secret: string, ref: string, purpose: Purpose = "postback"): Promise<string> {
  if (!secret) throw new EzeePayError("The postback secret is not set");
  if (!ref) throw new EzeePayError("The postback reference is empty");
  return (await hmacHex(secret, encoder.encode(`ezeepay-${purpose}:${ref}`))).slice(0, 32);
}

/** Constant-time check. False when anything is missing, the secret included. */
export async function verifyPostbackSignature(
  secret: string,
  ref: string | null | undefined,
  signature: string | null | undefined,
  purpose: Purpose = "postback",
): Promise<boolean> {
  if (!secret || !ref || !signature) return false;
  return sameText(await postbackSignature(secret, ref, purpose), String(signature));
}

/**
 * `<handlerUrl>/<ref>/<signature>`: the post_back_url for one order or attempt.
 * Treat the result as a secret. Send it only to EzeePay in the token request;
 * never put it in a page, a redirect or a log line.
 */
export async function postbackUrl(
  handlerUrl: string,
  ref: string,
  secret: string,
  purpose: Purpose = "postback",
): Promise<string> {
  if (!handlerUrl.toLowerCase().startsWith("https://")) {
    throw new EzeePayError("The postback URL must be https: a redirect from http drops the POST body");
  }
  if (!REF_PATTERN.test(ref ?? "")) {
    throw new EzeePayError("The postback reference must be 1-50 of: letters, digits, . _ : -");
  }
  return `${handlerUrl.replace(/\/+$/, "")}/${ref}/${await postbackSignature(secret, ref, purpose)}`;
}

// ── Optional: a check code inside the order ID (as QRTick sends it) ────────

/** 12 hex characters: sha256(orderId + hashSecret). Kept for QRTick compatibility. */
export async function orderTag(hashSecret: string, orderId: string): Promise<string> {
  if (!hashSecret) throw new EzeePayError("The hash secret is not set");
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(`${orderId}${hashSecret}`))).slice(0, 12);
}

/** `<orderId>:<tag>`. A 36-character UUID gives 49 characters, inside the limit of 50. */
export async function taggedOrderId(hashSecret: string, orderId: string): Promise<string> {
  const tagged = `${orderId}:${await orderTag(hashSecret, orderId)}`;
  if (tagged.length > ORDER_ID_MAX) {
    throw new EzeePayError(`Order ID too long: ${orderId.length} characters, at most ${ORDER_ID_MAX - 13} with a tag`);
  }
  return tagged;
}

/** The bare order ID when the tag is present and right, else null. */
export async function verifyTaggedOrderId(hashSecret: string, tagged: string | null | undefined): Promise<string | null> {
  if (!hashSecret || !tagged) return null;
  const at = tagged.indexOf(":");
  if (at < 1) return null;
  const orderId = tagged.slice(0, at);
  return sameText(await orderTag(hashSecret, orderId), tagged.slice(at + 1)) ? orderId : null;
}

// ── Requests ───────────────────────────────────────────────────────────────

/**
 * The `site` header: the merchant's stored site, else test.com in the sandbox.
 * Live has no fallback on purpose. Deriving it from the request's host breaks
 * checkout the day the buyer-facing domain changes.
 */
export function siteHeader(env: Env, registeredSite?: string | null): string {
  if (registeredSite) return registeredSite.trim().replace(/\/+$/, "");
  if (env === "sandbox") return SANDBOX_SITE;
  throw new EzeePayError("Live needs the site address registered with EzeePay for this merchant account");
}

/** Which account to call EzeePay as. */
export type Account = { licenceKey: string; env: Env; site?: string | null; timeoutMs?: number };

type Result = Record<string, unknown>;

/** EzeePay's message is text, or an object of field: problem. */
function messageOf(result: Result): string {
  const m = result.message;
  if (m && typeof m === "object") return Object.entries(m).map(([k, v]) => `${k}: ${v}`).join("; ");
  return String(m ?? "");
}

/** POST a form to EzeePay and return the `result` object. Throws EzeePayError. */
async function post(url: string, fields: Record<string, string>, a: Account): Promise<Result> {
  if (!a.licenceKey) throw new EzeePayError("The licence key is not set");
  const site = siteHeader(a.env, a.site);
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        licence_key: a.licenceKey,
        site,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "ezeepay-client/1.0",
      },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(a.timeoutMs ?? 12_000),
    });
    text = await res.text();
  } catch (err) {
    throw new EzeePayError(`EzeePay did not answer: ${err}`, "unavailable");
  }
  if (res.status >= 500) throw new EzeePayError(`EzeePay is down: HTTP ${res.status}`, "unavailable", res.status);
  let result: Result | null = null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && parsed.result && typeof parsed.result === "object") result = parsed.result;
  } catch {
    result = null;
  }
  if (res.status !== 200 || !result) {
    const detail = result ? messageOf(result) : text.slice(0, 200);
    throw new EzeePayError(`EzeePay refused: HTTP ${res.status} ${detail}`.trim(), "refused", res.status);
  }
  return result;
}

/** Call a v1.1 endpoint. Throws unless EzeePay answers status 1. */
async function api(path: string, fields: Record<string, string>, a: Account): Promise<Result> {
  if (!(a.env in URLS)) throw new EzeePayError('env must be "sandbox" or "live"');
  const result = await post(URLS[a.env].api + path, fields, a);
  if (String(result.status) !== "1") {
    throw new EzeePayError(`EzeePay refused: ${messageOf(result) || "no reason given"}`, "refused", 200);
  }
  return result;
}

export type TokenRequest = Account & {
  amount: number | string;
  currency: string;
  orderId: string;
  postBackUrl: string;
  returnUrl: string;
  cancelUrl: string;
};

export type GrantedToken = {
  token: string;
  amount: string;
  currency: Currency;
  orderId: string;
  checkoutUrl: string;
};

/** Ask EzeePay for a one-time checkout token. Throws EzeePayError. */
export async function requestToken(p: TokenRequest): Promise<GrantedToken> {
  if (!(p.env in URLS)) throw new EzeePayError('env must be "sandbox" or "live"');
  if (!p.licenceKey) throw new EzeePayError("The licence key is not set");
  if (!p.orderId || p.orderId.length > ORDER_ID_MAX) {
    throw new EzeePayError(`orderId must be 1-${ORDER_ID_MAX} characters`);
  }
  for (const [name, url] of [["postBackUrl", p.postBackUrl], ["returnUrl", p.returnUrl], ["cancelUrl", p.cancelUrl]]) {
    if (!String(url).toLowerCase().startsWith("https://")) throw new EzeePayError(`${name} must be https`);
  }
  const currency = p.currency.trim().toUpperCase() as Currency;
  const amount = formatAmount(p.amount, currency);
  const result = await post(
    URLS[p.env].token,
    {
      amount,
      currency,
      order_id: p.orderId,
      post_back_url: p.postBackUrl,
      return_url: p.returnUrl,
      cancel_url: p.cancelUrl,
    },
    p,
  );
  const token = result.token;
  if (!token) throw new EzeePayError(`EzeePay gave no token: ${messageOf(result)}`, "refused", 200);
  return { token: String(token), amount, currency, orderId: p.orderId, checkoutUrl: URLS[p.env].checkout };
}

/**
 * Ask EzeePay how the payment made with a token ended. A refusal throws and is
 * not a decline: the buyer may simply not have paid yet.
 */
export async function transactionStatus(
  p: Account & { token: string },
): Promise<{ state: "approved" | "failed" | "unknown"; message: string }> {
  if (!p.token) throw new EzeePayError("The token is empty");
  const result = await api("transaction/status/", { token: p.token }, p);
  const text = String(result.transaction_status ?? "").trim().toLowerCase();
  return {
    state: text === "approved" || text === "failed" ? text : "unknown",
    message: String(result.response_message ?? ""),
  };
}

/** Ask EzeePay to send a payment's postback again, to the same private URL. */
export async function replayPostback(p: Account & { token: string }): Promise<void> {
  if (!p.token) throw new EzeePayError("The token is empty");
  await api("replay_postback/", { token: p.token }, p);
}

// ── Subscriptions ──────────────────────────────────────────────────────────

/** "YYYY-MM-DD" as EzeePay's d/m/Y. It must be in the future, Jamaica time (UTC-5 all year). */
export function formatEndDate(end: string, today?: string): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(end) ? new Date(`${end}T00:00:00Z`) : new Date(NaN);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== end) {
    throw new EzeePayError(`"${end}" is not a date; use YYYY-MM-DD`);
  }
  if (end <= (today ?? new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10))) {
    throw new EzeePayError("The end date must be in the future");
  }
  return end.split("-").reverse().join("/");
}

/**
 * Create a subscription. No card is charged: the buyer still has to check out.
 * Request a token for the same amount and currency, and pass subscriptionId to
 * checkoutFormHtml.
 */
export async function createSubscription(
  p: Account & {
    amount: number | string;
    currency: string;
    frequency: Frequency;
    postBackUrl?: string;
    cancellationNotificationUrl?: string;
    endDate?: string;
    description?: string;
  },
): Promise<{ subscriptionId: string; amount: string; currency: Currency; frequency: Frequency }> {
  if (!FREQUENCIES.includes(p.frequency)) throw new EzeePayError(`frequency must be one of ${FREQUENCIES.join(", ")}`);
  const currency = p.currency.trim().toUpperCase() as Currency;
  const amount = formatAmount(p.amount, currency);
  const fields: Record<string, string> = { amount, currency, frequency: p.frequency };
  if (p.endDate) fields.end_date = formatEndDate(p.endDate);
  if (p.description) fields.description = p.description;
  for (const [name, url] of [
    ["post_back_url", p.postBackUrl],
    ["cancellation_notification_url", p.cancellationNotificationUrl],
  ] as const) {
    if (!url) continue;
    if (!url.toLowerCase().startsWith("https://")) throw new EzeePayError(`${name} must be https`);
    fields[name] = url;
  }
  const result = await api("subscription/create/", fields, p);
  if (!result.subscription_id) throw new EzeePayError("EzeePay gave no subscription_id", "refused", 200);
  return { subscriptionId: String(result.subscription_id), amount, currency, frequency: p.frequency };
}

/** Takes a TransactionNumber, not the subscription ID. */
export async function subscriptionStatus(
  p: Account & { transactionNumber: string },
): Promise<{ state: "active" | "cancelled" | "ended" | "unknown"; message: string }> {
  if (!p.transactionNumber) throw new EzeePayError("The transaction number is empty");
  const message = messageOf(await api("subscription/status/", { TransactionNumber: p.transactionNumber }, p));
  const text = message.trim().toLowerCase();
  const state = (["active", "cancelled", "ended"] as const).find((s) => text.startsWith(s)) ?? "unknown";
  return { state, message };
}

/**
 * Stop future charges. Returns EzeePay's message; throws if it did not agree.
 * After an "unavailable" error, call subscriptionStatus before trying again.
 */
export async function cancelSubscription(p: Account & { transactionNumber: string }): Promise<string> {
  if (!p.transactionNumber) throw new EzeePayError("The transaction number is empty");
  return messageOf(await api("subscription/cancel/", { TransactionNumber: p.transactionNumber }, p));
}

// ── Checkout form ──────────────────────────────────────────────────────────

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c]!);

/**
 * The form that sends the buyer to EzeePay. Every value is HTML-escaped.
 * amount, currency and orderId must be exactly what the token request sent.
 * With autoSubmit it posts on load and shows a button only when scripts are off.
 * subscriptionId makes this payment start that subscription.
 */
export function checkoutFormHtml(p: {
  checkoutUrl: string;
  token: string;
  amount: string;
  currency: string;
  orderId: string;
  customerName: string;
  emailAddress: string;
  autoSubmit?: boolean;
  subscriptionId?: string;
}): string {
  const fields: Record<string, string> = {
    token: p.token,
    amount: p.amount,
    currency: p.currency,
    order_id: p.orderId,
    customer_name: p.customerName,
    email_address: p.emailAddress,
    platform: "custom",
  };
  if (p.subscriptionId) Object.assign(fields, { recurring: "true", subscription_id: p.subscriptionId });
  const inputs = Object.entries(fields)
    .map(([name, value]) => `  <input type="hidden" name="${name}" value="${escapeHtml(String(value))}">`)
    .join("\n");
  const button = '<button type="submit">Continue to payment</button>';
  const tail =
    p.autoSubmit === false
      ? `  ${button}\n</form>`
      : `  <noscript>${button}</noscript>\n</form>\n<script>document.getElementById("ezeepay-checkout").submit()</script>`;
  return `<form id="ezeepay-checkout" method="POST" action="${escapeHtml(p.checkoutUrl)}">\n${inputs}\n${tail}\n`;
}

// ── Postback ───────────────────────────────────────────────────────────────

export type Postback = {
  orderId: string;
  paid: boolean;
  responseCode: string;
  transactionNumber: string;
  description: string;
};

function first(data: Record<string, unknown>, ...names: string[]): string {
  for (const name of names) {
    const value = data[name];
    if (value !== null && value !== undefined && String(value) !== "") return String(value);
  }
  return "";
}

/**
 * Read a postback body (JSON object or form fields) whatever its field names.
 * paid is true only when ResponseCode is 1. A decline can arrive with no order ID.
 */
export function parsePostback(data: Record<string, unknown>): Postback {
  const responseCode = first(data, "ResponseCode", "response_code");
  return {
    orderId: first(data, "OrderID", "CustomOrderId", "order_id"),
    paid: /^\s*[+-]?\d+\s*$/.test(responseCode) && parseInt(responseCode, 10) === 1,
    responseCode,
    transactionNumber: first(data, "TransactionNumber", "transaction_number"),
    description: first(data, "ResponseDescription", "response_description"),
  };
}

export type Verdict = Postback & { ref: string; action: "ignore" | "paid" | "declined"; reason: string };

/**
 * Decide what a postback means. Pure: it reads no database and changes nothing.
 * urlRef and urlSignature are the two path segments of the private postback
 * URL, and urlRef is the order_id you sent EzeePay for that payment.
 *
 *   "ignore"    not believable. Log it and answer 200. Change nothing.
 *   "paid"      record the transaction number, then fulfil the order once.
 *   "declined"  mark the order failed unless it is already paid.
 */
export async function judgePostback(
  secret: string,
  urlRef: string | null | undefined,
  urlSignature: string | null | undefined,
  data: Record<string, unknown>,
): Promise<Verdict> {
  const parsed = parsePostback(data);
  const verdict: Verdict = { ...parsed, ref: urlRef ?? "", action: "ignore", reason: "" };
  if (!(await verifyPostbackSignature(secret, urlRef, urlSignature))) {
    verdict.reason = "not sent to a postback URL we issued";
    return verdict;
  }
  if (parsed.orderId && parsed.orderId !== urlRef) {
    verdict.reason = "the body names a different order from the URL";
    return verdict;
  }
  verdict.action = parsed.paid ? "paid" : "declined";
  return verdict;
}

/**
 * Decide what a postback to a subscription's own URL means. Pure.
 * The order ID in the body is returned but not compared: which one EzeePay
 * sends for a renewal is not known.
 *
 *   "paid"    record it once, keyed on transactionNumber.
 *   "review"  approved but with no transaction number, so a repeat could not be
 *             told from a new charge. Alert a person.
 */
export async function judgeSubscriptionPostback(
  secret: string,
  urlRef: string | null | undefined,
  urlSignature: string | null | undefined,
  data: Record<string, unknown>,
): Promise<Postback & { ref: string; action: "ignore" | "paid" | "declined" | "review"; reason: string }> {
  const base = { ...parsePostback(data), ref: urlRef ?? "" };
  if (!(await verifyPostbackSignature(secret, urlRef, urlSignature, "subscription"))) {
    return { ...base, action: "ignore", reason: "not sent to a subscription URL we issued" };
  }
  if (!base.paid) return { ...base, action: "declined", reason: "" };
  if (!base.transactionNumber) return { ...base, action: "review", reason: "approved without a transaction number" };
  return { ...base, action: "paid", reason: "" };
}

/** Read a cancellation notice. Pure. */
export async function judgeCancellation(
  secret: string,
  urlRef: string | null | undefined,
  urlSignature: string | null | undefined,
  data: Record<string, unknown>,
) {
  const genuine = await verifyPostbackSignature(secret, urlRef, urlSignature, "cancellation");
  return {
    ref: urlRef ?? "",
    action: genuine ? ("cancelled" as const) : ("ignore" as const),
    reason: genuine ? "" : "not sent to a cancellation URL we issued",
    transactionNumber: first(data, "transaction_number", "TransactionNumber"),
    orderId: first(data, "order_id", "OrderID", "CustomOrderId"),
    cancellationDate: first(data, "cancellation_date"),
  };
}

/** The fields of a raw postback body, JSON or form-encoded. {} when unreadable. */
export function parsePostbackBody(raw: string, contentType = ""): Record<string, unknown> {
  if (contentType.toLowerCase().includes("json") || raw.trimStart().startsWith("{")) {
    try {
      const body = JSON.parse(raw);
      return body && typeof body === "object" && !Array.isArray(body) ? body : {};
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

/**
 * Read a postback request body, whichever of JSON or form encoding EzeePay used.
 * With HMAC on, read `await req.text()` yourself, and give it to verifyHmac and
 * parsePostbackBody: a request body can be read only once.
 */
export async function readPostbackBody(req: Request): Promise<Record<string, unknown>> {
  return parsePostbackBody(await req.text(), req.headers.get("content-type") ?? "");
}

// ── EzeePay's own signature (HMAC) ─────────────────────────────────────────

function hmacCandidates(raw: string, data: Record<string, unknown>): Record<string, string> {
  const fields = Object.fromEntries(Object.entries(data).filter(([k]) => k.toLowerCase() !== HMAC_FIELD.toLowerCase()));
  const candidates: Record<string, string> = { raw };
  if (Object.keys(fields).length === 0) return candidates;
  const json = JSON.stringify(fields);
  candidates["json-php"] = json
    .replace(/\//g, "\\/")
    .replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  candidates.json = json;
  if (Object.values(fields).every((v) => typeof v === "string" || Number.isInteger(v))) {
    candidates.form = new URLSearchParams(fields as Record<string, string>).toString().replace(/\*/g, "%2A");
  }
  return candidates;
}

/**
 * Check EzeePay's own signature (EZPMNTS-Signature) on a postback.
 *
 * raw is the body exactly as received, before any parsing. EzeePay's guide
 * does not say which bytes it signs, so this tries the body as received and
 * then the fields without the signature, as PHP JSON, plain JSON and a form.
 * Each needs the secret to match, so trying several weakens nothing.
 *
 * found is whether a signature was sent; signed names the form that matched
 * ("raw", "json-php", "json" or "form").
 */
export async function verifyHmac(
  secret: string,
  raw: string,
  headers: Headers,
): Promise<{ valid: boolean; found: boolean; signed: string }> {
  const data = parsePostbackBody(raw, headers.get("content-type") ?? "");
  const inBody = Object.entries(data).find(([k]) => k.toLowerCase() === HMAC_FIELD.toLowerCase())?.[1];
  const sent = String(headers.get(HMAC_FIELD) || inBody || "").trim().toLowerCase();
  const outcome = { valid: false, found: sent !== "", signed: "" };
  if (!secret || !sent) return outcome;
  for (const [name, message] of Object.entries(hmacCandidates(raw, data))) {
    if (sameText(await hmacHex(secret, encoder.encode(message)), sent)) return { valid: true, found: true, signed: name };
  }
  return outcome;
}
