# Stripe Hosted Checkout

> **Status:** Comgate is the selected production provider
> ([PAYMENT_ADAPTER_CONTRACT.md](./PAYMENT_ADAPTER_CONTRACT.md#provider-decision)). Stripe is kept as
> a fallback and as the test provider that validates the provider-independent flow. Do not
> remove it; do not extend it.

Stripe is the working payment provider for development and staging. It sits behind the
provider-independent contract in [PAYMENT_ADAPTER_CONTRACT.md](./PAYMENT_ADAPTER_CONTRACT.md):
this adapter only talks to Stripe and decides what is verified; tickets, seats, refunds
requests and the e-mail outbox are all in the database (`finalize_payment`).

## Flow

1. Browser calls `create-payment` with the order id and access token.
2. The function calls `create_payment_attempt` (database checks the order is `PENDING`,
   unexpired, has a customer e-mail and live holds), reads amounts and seats with
   `get_payment_checkout_context`, and creates a Checkout Session **on the server**. Nothing
   about price comes from the browser. Stripe `Idempotency-Key` = the attempt's key.
3. The browser is redirected to Stripe. Returning to `/objednavka/<id>` changes nothing: the
   page polls the order until the webhook has finalized it.
4. Stripe calls `stripe-webhook`. The signature is verified against the **raw body**. The
   event only names a session; the session is **re-fetched from Stripe** with our key and
   that response is trusted. Tickets are issued only through `finalize_payment`.

## Time model: 10-minute hold vs. Stripe session lifetime

Stripe does not allow a Checkout Session shorter than 30 minutes, our hold is 10.
So the two are decoupled explicitly:

- `expires_at` is attempt creation + 35 min (fixed per attempt, so retries are identical).
- `custom_text` on the payment page states the reservation deadline in Prague time.
- Starting a payment with less than 120 s of hold left is refused (`HOLD_EXPIRING`).
- `reap-stripe-sessions` (run every 30-60 s) expires open sessions whose order is no longer
  payable, so a customer cannot pay after the hold. Expiring is atomic at Stripe: either
  the session expires, or it was already paid and the reaper finalizes it.
- A payment that still slips through (paid in the seconds before the reaper) is judged by
  `finalize_payment`: honoured if the seats are still free, otherwise `RECONCILIATION_REQUIRED`
  with a requested refund. Seats are never taken from someone else. Cancelled orders are
  never revived (`ORDER_CANCELLED`).

## Payment methods

Only `card` (`allowed_payment_method_types`). Cards confirm instantly, so a successful
payment cannot arrive long after the hold. Delayed methods (SEPA debit, bank transfers,
vouchers) are deliberately off. If the Stripe Dashboard ever lets such a method through,
the adapter still handles it correctly (`checkout.session.completed` with `unpaid` waits
for `async_payment_succeeded`), but it would not match the reservation lifecycle.

## Webhook

Endpoint: `https://<project-ref>.supabase.co/functions/v1/stripe-webhook`

Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`.

| Answer | Meaning |
| --- | --- |
| 400 | Signature missing/invalid/older than 5 min, or malformed body |
| 200 | Handled or recorded, including reconciliation, ignored and anomalies |
| 500/503 | Nothing recorded; Stripe redelivers |

Duplicate deliveries are harmless: the finalization event id is `<session id>:paid`, so
`completed`, `async_payment_succeeded`, redelivery and the reaper all describe one fact.
A paid session that cannot be tied to one of our attempts is never turned into tickets;
it is stored as an audit row `PAYMENT_ANOMALY` for an operator.

## Supabase secrets (set by a person, never from `.env.local`)

| Secret | Value |
| --- | --- |
| `STRIPE_SECRET_KEY` | `sk_test_...` (or restricted `rk_test_...` with Checkout Sessions read+write) |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...` of the endpoint above (comma-separate two during rotation) |
| `APP_BASE_URL` | Storefront origin, `https://...`, no trailing slash (success/cancel URLs) |
| `STRIPE_API_VERSION` | optional, default `2026-11-18.endive` |
| `STRIPE_ALLOW_LIVE_KEYS` | must be `true` before an `sk_live_` key is accepted |
| `OUTBOX_WORKER_SECRET` | 32+ chars; header `x-outbox-worker-secret` for the scheduler (also the reaper) |
| `RESEND_API_KEY`, `MAIL_FROM` | for `process-email-outbox` |
| `DEMO_FAKE_PAYMENT` | **unset**. If set to `true` together with Stripe, `create-payment` answers 503 |

## Local checks

```
npm run test:db:embedded                # fake Stripe, real PostgreSQL (needs embedded-postgres)
npx vite-node scripts/stripe-sandbox-smoke.ts   # real Stripe sandbox API, synthetic data
```

The smoke test refuses to run without an `sk_test_`/`rk_test_` key and never prints it.

## Known limits

- Nothing refunds automatically; `REQUESTED` refund rows need an operator.
- Verified only against a fake Stripe plus the real sandbox API for request shape. A real
  hosted payment and webhook delivery have not been run.
- Stripe may deliver `checkout.session.expired` for sessions the reaper expired; that is
  handled and idempotent.
