// EzeePay reference implementation in TypeScript.
//
// Uses only fetch and WebCrypto, so it runs unchanged on Node 20+, Deno, Bun,
// Cloudflare Workers, Vercel Functions and Convex (default runtime). Copy it
// into a project. It matches scripts/ezeepay.py function for function, and
// both are checked against references/test-vectors.json.

export const URLS = {
  sandbox: {
    token: "https://api-test.ezeepayments.com/v1/custom_token/",
    checkout: "https://secure-test.ezeepayments.com",
  },
  live: {
    token: "https://api.ezeepayments.com/v1/custom_token/",
    checkout: "https://secure.ezeepayments.com",
  },
} as const;

export type Env = keyof typeof URLS;
export type Currency = "JMD" | "USD";

export const SANDBOX_SITE = "https://test.com"; // the sandbox refuses any other `site` header
export const ORDER_ID_MAX = 50; // EzeePay's limit on order_id
export const JMD_MINIMUM = 1000; // EzeePay's documented minimum for JMD
const REF_PATTERN = /^[A-Za-z0-9._:-]{1,50}$/;

/**
 * A token request that cannot be made or was not granted.
 * kind: "invalid" (your input; EzeePay was not called), "refused" (EzeePay
 * answered without a token) or "unavailable" (no usable answer: treat the
 * gateway as down, offer another payment method and alert someone).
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

/**
 * 32 hex characters that prove a postback came to a URL you issued.
 * HMAC-SHA256 keyed with your postback secret over "ezeepay-postback:" + ref.
 */
export async function postbackSignature(secret: string, ref: string): Promise<string> {
  if (!secret) throw new EzeePayError("The postback secret is not set");
  if (!ref) throw new EzeePayError("The postback reference is empty");
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`ezeepay-postback:${ref}`));
  return hex(mac).slice(0, 32);
}

/** Constant-time check. False when anything is missing, the secret included. */
export async function verifyPostbackSignature(
  secret: string,
  ref: string | null | undefined,
  signature: string | null | undefined,
): Promise<boolean> {
  if (!secret || !ref || !signature) return false;
  return sameText(await postbackSignature(secret, ref), String(signature));
}

/**
 * `<handlerUrl>/<ref>/<signature>`: the post_back_url for one order or attempt.
 * Treat the result as a secret. Send it only to EzeePay in the token request;
 * never put it in a page, a redirect or a log line.
 */
export async function postbackUrl(handlerUrl: string, ref: string, secret: string): Promise<string> {
  if (!handlerUrl.toLowerCase().startsWith("https://")) {
    throw new EzeePayError("The postback URL must be https: a redirect from http drops the POST body");
  }
  if (!REF_PATTERN.test(ref ?? "")) {
    throw new EzeePayError("The postback reference must be 1-50 of: letters, digits, . _ : -");
  }
  return `${handlerUrl.replace(/\/+$/, "")}/${ref}/${await postbackSignature(secret, ref)}`;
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

// ── Token request ──────────────────────────────────────────────────────────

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

export type TokenRequest = {
  licenceKey: string;
  env: Env;
  amount: number | string;
  currency: string;
  orderId: string;
  postBackUrl: string;
  returnUrl: string;
  cancelUrl: string;
  site?: string | null;
  timeoutMs?: number;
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
  let res: Response;
  let text: string;
  try {
    res = await fetch(URLS[p.env].token, {
      method: "POST",
      headers: {
        licence_key: p.licenceKey,
        site: siteHeader(p.env, p.site),
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "ezeepay-client/1.0",
      },
      body: new URLSearchParams({
        amount,
        currency,
        order_id: p.orderId,
        post_back_url: p.postBackUrl,
        return_url: p.returnUrl,
        cancel_url: p.cancelUrl,
      }),
      signal: AbortSignal.timeout(p.timeoutMs ?? 12_000),
    });
    text = await res.text();
  } catch (err) {
    if (err instanceof EzeePayError) throw err;
    throw new EzeePayError(`EzeePay did not answer: ${err}`, "unavailable");
  }
  if (res.status >= 500) throw new EzeePayError(`EzeePay is down: HTTP ${res.status}`, "unavailable", res.status);
  let result: { token?: unknown; message?: unknown } | null = null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.result === "object") result = parsed.result;
  } catch {
    result = null;
  }
  const token = result?.token;
  if (res.status !== 200 || !token) {
    const message = result?.message ? String(result.message) : text.slice(0, 200);
    throw new EzeePayError(`EzeePay gave no token: HTTP ${res.status} ${message}`.trim(), "refused", res.status);
  }
  return { token: String(token), amount, currency, orderId: p.orderId, checkoutUrl: URLS[p.env].checkout };
}

// ── Checkout form ──────────────────────────────────────────────────────────

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c]!);

/**
 * The form that sends the buyer to EzeePay. Every value is HTML-escaped.
 * amount, currency and orderId must be exactly what the token request sent.
 * With autoSubmit it posts on load and shows a button only when scripts are off.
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

/** Read a postback request body, whichever of JSON or form encoding EzeePay used. */
export async function readPostbackBody(req: Request): Promise<Record<string, unknown>> {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = await req.json().catch(() => null);
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  }
  return Object.fromEntries(new URLSearchParams(await req.text()));
}
