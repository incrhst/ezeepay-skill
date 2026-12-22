# EzeePay's own signature (HMAC)

EzeePay can sign its postbacks with HMAC-SHA256. It is optional, off by default, and switched on
by the merchant. Source: EzeePay's guide "Enabling HMAC Authentication for API Access". **No
signed postback has been checked against this code yet:** do the rollout below in order.

HMAC signs what EzeePay sends to you. It does not change how you call EzeePay: requests still
use the `licence_key` and `site` headers.

## Switch it on

The merchant does this in the EzeePay admin panel: **Integrations**, turn on **HMAC for API**,
enter a **Secret Key**, **Save**. You choose the key. It needs at least 64 characters with
upper-case letters, lower-case letters and numbers, so `openssl rand -hex` will not do:

```bash
openssl rand -base64 96 | tr -dc 'A-Za-z0-9' | head -c 64
```

Store it like the licence key: per merchant account, separately for sandbox and live, encrypted,
never logged. It is not the postback secret, which signs your URLs and which EzeePay never sees.

## Check a postback

The signature is called `EZPMNTS-Signature`. EzeePay's guide says it comes in a header, and also
says to remove it from the payload before hashing. It does not say which bytes are signed, or
how the hash is written (hex is assumed here). `verify_hmac` / `verifyHmac` therefore looks in
the headers and then the body, and tries these in turn:

| `signed` | What was signed |
|---|---|
| `raw` | The body exactly as received |
| `json-php` | The fields without the signature, as PHP's `json_encode` writes them (`\/`, `\u00e9`) |
| `json` | The same, as plain compact JSON |
| `form` | The same, form-encoded |

**Read the raw body before anything parses it.** Express's `express.json()`, Django's
`request.POST` and similar throw the original bytes away. In Express use `express.raw()` on this
route; in Next.js, Convex and Workers call `await req.text()` once.

```ts
const raw = await req.text();
const hmac = await verifyHmac(account.hmacSecret, raw, req.headers);
const verdict = await judgePostback(postbackSecret, ref, sig, parsePostbackBody(raw, req.headers.get("content-type") ?? ""));
```

```python
raw = request.get_data()                       # Flask; Django: request.body
check = verify_hmac(account.hmac_secret, raw, request.headers, request.content_type or "")
verdict = judge_postback(postback_secret, ref, sig, parse_postback_body(raw, request.content_type or ""))
```

## Keep the private postback URL too

| | Private URL | HMAC |
|---|---|---|
| Proves the sender knew a secret | Yes | Yes |
| Proves the body was not changed | No | Yes |
| Says which payment a decline is for when the body has no order ID | Yes | No |
| Stops an old postback being sent again | No | No (there is no timestamp) |
| Proves the amount | No | No (the body has none) |

Use both. Neither replaces claiming a payment once, or storing the amount you sent.

## Roll it out

Turning it on affects every integration on that merchant account, and a wrong guess about the
signed bytes would reject real payments. So:

1. **Report.** Deploy the check, log `valid`, `found` and `signed`, and act on the private URL as
   before. Never log the secret, the signature or the postback URL.
2. **Switch HMAC on** in the sandbox. Make an approved and a declined payment. Look for
   `valid: true`, and note `signed`. To test a captured body by hand:
   `EZEEPAY_HMAC_SECRET=... python3 scripts/ezeepay.py hmac --body postback.json --signature <value>`
3. **Repeat on live** with one real payment.
4. **Require.** Only now act on a postback only when `valid` is true.

If `found` is true and `valid` is never true, the key differs or EzeePay signs something else.
Stay on step 1, keep the raw body of one sandbox postback, and ask EzeePay exactly which string
they hash.

Once required, a postback with a good private URL and a bad HMAC deserves an alert, not silence:
the usual cause is a key changed on one side. Ask `transaction_status` whether the payment was
approved before leaving the order unpaid.

**Changing the key:** EzeePay holds one key at a time. Accept the old and the new key for a day:
deploy both, change it in the panel, then remove the old one.
