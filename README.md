# ezeepay-skill

An [agent skill](https://skills.sh) for taking card payments with
[EzeePay](https://ezeepayments.com), the hosted checkout used by Jamaican merchants, in JMD and
USD. It teaches a coding agent how the gateway behaves in practice and how to build an
integration that is safe to run.

Unofficial. Not affiliated with or endorsed by EzeePay. It is written from a production
integration and from checks against EzeePay's sandbox; where something could not be confirmed,
the skill says so.

## Install

```bash
npx skills add incrhst/ezeepay-skill
```

Works with Claude Code, Cursor, Codex and other agents the [skills.sh](https://skills.sh) CLI
supports.

## What it covers

- The token request, the checkout form and the three callback URLs.
- **Postbacks you can trust.** Postbacks carry no amount and are unsigned by default, so
  the skill shows how to give each payment a private, signed postback URL and fulfil an order
  exactly once.
- **HMAC.** Checking EzeePay's optional `EZPMNTS-Signature`, and rolling it out without rejecting
  real payments.
- **Lost postbacks.** Asking EzeePay for a payment's status, or for the postback again.
- **Subscriptions.** Creating, renewing, checking and cancelling recurring payments. Built from
  EzeePay's documents and not yet run end to end; the guide lists what to test first.
- Amount formats for JMD and USD, fees, and per-account caps.
- Return, cancel and "confirming your payment" pages that cannot be tricked into marking an
  order paid.
- Refunds (by email: there is no API), reconciliation, and the records to keep.
- Sandbox orders on a live site, and several merchants on one backend.
- What to do when the gateway is down.
- A checklist to run before going live, and a list of what is still not confirmed.

## What's in it

| File | Use |
|---|---|
| [`skills/ezeepay/SKILL.md`](skills/ezeepay/SKILL.md) | The guide. |
| [`scripts/ezeepay.py`](skills/ezeepay/scripts/ezeepay.py) | Python reference (standard library only), plus `probe`, `hmac` and `health` commands. |
| [`references/ezeepay.ts`](skills/ezeepay/references/ezeepay.ts) | TypeScript reference on `fetch` and WebCrypto: Node 20+, Next.js, Convex, Workers, Deno, Bun. |
| [`references/hmac.md`](skills/ezeepay/references/hmac.md) | EzeePay's own signature: setup, checking, rollout. |
| [`references/subscriptions.md`](skills/ezeepay/references/subscriptions.md) | Recurring billing. |
| [`references/nextjs.md`](skills/ezeepay/references/nextjs.md) | Where the pieces go in a Next.js App Router app with Postgres. |
| [`references/convex.md`](skills/ezeepay/references/convex.md) | Where the pieces go on Convex. |
| [`references/test-vectors.json`](skills/ezeepay/references/test-vectors.json) | Expected outputs, for checking a port in another language. |
| [`references/evidence.md`](skills/ezeepay/references/evidence.md) | What was checked against EzeePay, and when. |

## Check an account

```bash
cd skills/ezeepay
python3 scripts/ezeepay.py health --env sandbox
EZEEPAY_LICENCE_KEY=your-sandbox-key python3 scripts/ezeepay.py probe --env sandbox --amount 1500 --currency JMD
```

`probe` requests a token and writes `ezeepay-probe.html`. Open it in a browser and press the
button to see what the checkout page shows for that account, currency and amount. Nothing is
charged unless someone enters a card. The licence key is read from the environment and never
printed.

## Tests

```bash
python3 -m unittest discover -s test -v
node --test test/ezeepay.test.ts        # Node 22.18 or later
```

Both implementations are checked against the same vectors and against a stand-in for EzeePay,
so no key or network is needed.

## Licence

MIT. See [LICENSE](LICENSE).
