# Payment finalization contract and e-mail outbox

Everything here is provider-independent. A GoPay, Stripe, Comgate or bank-transfer
adapter only has to (1) create a hosted payment and (2) turn a **verified**
provider fact into one call to `finalize_payment()`. Money, seats, tickets and the
confirmation-email job are then handled in a single database transaction.

Status of each piece is tracked in [PRODUCTION_CHECKLIST.md](./PRODUCTION_CHECKLIST.md).

## Provider decision

| Provider | Role | State |
| --- | --- | --- |
| **Comgate** | **Production provider** (agreement reached) | Adapter **implemented and tested locally** against a fake Comgate and real PostgreSQL; not yet deployed or exercised against the real API. Test and live attempts use the slugs `comgate_test` / `comgate`. See [COMGATE.md](./COMGATE.md) for the verified API contract, secrets, URLs and the acceptance checklist; open questions remain in [COMGATE_INTEGRATION_INPUTS.md](./COMGATE_INTEGRATION_INPUTS.md). |
| Stripe Hosted Checkout | Fallback and test provider | Implemented and verified as described in [STRIPE.md](./STRIPE.md). Kept unchanged. |
| GoPay, bank transfer | Not planned | No code. `payment_attempts.provider` accepts any lowercase slug, so adding Comgate needs **no** migration. |

The database objects (`create_payment_attempt`, `attach_provider_session`,
`mark_payment_attempt_failed`, `finalize_payment`, the outbox) contain no provider-specific logic.
A provider is added by writing an adapter that obeys the rules in the next section; the Stripe
adapter is the reference implementation of those rules, not part of the contract.

## Adapter responsibilities

| Step | Who | Database function / module |
| --- | --- | --- |
| Create or reuse a payment attempt (amount and currency come from the order) | Edge Function | `create_payment_attempt(order, token_hash, provider)` |
| Create the provider session, store its reference and redirect URL | adapter | `attach_provider_session(...)` |
| Authenticate the callback, then confirm the payment with the provider's API | adapter | provider-specific |
| Convert the amount to the order's minor units | adapter | provider-specific |
| Report a verified payment | adapter | `finalize_payment(...)` via `_shared/payment-finalization.ts` |
| Report a failed/cancelled payment | adapter | `mark_payment_attempt_failed(...)` |

`provider` is a lowercase slug (`^[a-z][a-z0-9_]{1,31}$`). Adding a provider needs no migration.

### `finalize_payment()` inputs

All must come from the verified provider response, never from the browser:
`payment_attempt_id`, `provider`, `provider_ref` (transaction id; bank transfer: bank
transaction id), `provider_event_id`, `verified_amount_minor`, `verified_currency`,
`payload_hash`, optional `paid_at` and a small `metadata` object.

`provider_event_id` must be **deterministic per provider fact**: the Stripe event id,
or for providers without one `"<payment id>:<state>"`. A redelivery then deduplicates;
a different fact for the same attempt does not collide.

### Outcomes (returned, never raised)

| `outcome` | Meaning | Side effects | `needs_attention` |
| --- | --- | --- | --- |
| `FINALIZED` | Paid and honoured | seats SOLD, one ticket per seat, one outbox job | only if flagged inconsistent |
| `ALREADY_FINALIZED` | Same attempt, new event id | none | true only if amount/ref disagree with the recorded payment |
| `DUPLICATE_EVENT` | Same provider event id seen before | none | as originally |
| `DUPLICATE_PAYMENT` | Order already paid by another attempt: a **second charge** | attempt `RECONCILIATION_REQUIRED`, refund request row, audit entry | **true** |
| `RECONCILIATION_REQUIRED` | Money received but not honourable | see below | **true** |

`RECONCILIATION_REQUIRED` reasons (`reason`, also in `payment_attempts.failure_code`):
`AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `PROVIDER_REF_MISMATCH`, `SEAT_CONFLICT`
(a seat belongs to another order), `SEAT_NOT_SELLABLE`, `TICKET_CONFLICT`,
`ORDER_IN_RECONCILIATION`, `ORDER_HAS_NO_SEATS`.
For seat-related reasons the order becomes `RECONCILIATION_REQUIRED` and only that
order's own stale holds are released; other orders' allocations are never touched.
For amount/currency/reference problems the order and its hold are left as they were,
so the customer can still pay correctly.

Every `RECONCILIATION_REQUIRED` / `DUPLICATE_PAYMENT` creates exactly one
`refunds` row (`status = REQUESTED`, `reason = AUTO_<reason>`, no `requested_by`) and
an `admin_audit_log` row. **Nothing refunds automatically**: an operator or a future
refund worker must act on the `REQUESTED` rows.

It raises only for contract violations: `VALIDATION_ERROR`, `PAYMENT_ATTEMPT_NOT_FOUND`,
`PROVIDER_MISMATCH`, `PROVIDER_EVENT_ID_REUSED`, `DEMO_PAYMENTS_DISABLED`. Nothing is
recorded in that case. `finalizeVerifiedPayment()` maps them to `PaymentContractError`
(answer 4xx, do not retry) and everything else to `PaymentTransientError` (answer 5xx so
the provider redelivers). Any *recorded* outcome, including reconciliation, is a 200.

### Late payments

An order that is `PENDING` or `EXPIRED` is honoured when **every ordered
seat is either still this order's own hold or free** (seats whose foreign hold already
lapsed count as free, exactly as in `reserve_seats()`), the seats are still active and no
active ticket exists for them. Otherwise it goes to reconciliation. A seat held or sold
by another order is never taken.

`EXPIRED` means the customer simply did not pay in time: the seats were only released,
so a payment that arrives later may still be honoured. `CANCELLED` is a deliberate
decision (the customer or staff cancelled), so a payment for it is **never** honoured:
the outcome is `RECONCILIATION_REQUIRED` with reason `ORDER_CANCELLED`, the order stays
`CANCELLED`, no tickets are issued, and an `AUTO_ORDER_CANCELLED` refund row is requested.

## Lock ordering

Any transaction that takes several of these locks takes them in this order:

1. `orders` (one row) 2. `payment_attempts` (one row) 3. `seats` (ascending `id`)
4. `seat_allocations` (ascending `seat_id`) 5. everything else.

`reserve_seats` (new order: 3→4; replacing a cancelled order: 1→3→4),
`cancel_pending_order` (1→4), `finalize_payment` (1→2→3→4) and `expire_stale_orders`
(1→4, `SKIP LOCKED` so it never waits behind a payment) all follow it.
`tests/database/payment-finalization.test.ts` runs a mixed concurrent workload against
this and asserts there is no deadlock (`40P01`) and the inventory invariants hold.
Note: that test passed with the pre-change `expire`/`cancel` as well, so the changes to
those two functions are precautionary, not a fix for an observed deadlock.

## Ticket credentials

Generated inside `finalize_payment()` with pgcrypto `gen_random_bytes`:
QR token = `tumbao_ticket_` + 256 random bits (base64url); manual code =
`TMB-XXXXX-XXXXX`, 10 symbols of a 32-symbol alphabet without I/L/O/U (50 bits, no
modulo bias). Both are unique in the database. The generator functions are not
executable by any API role. Tickets created by the earlier demo (8 hex digit codes)
keep their codes.

## E-mail outbox worker

`finalize_payment()` inserts one `email_outbox` job in the same transaction
(`dedupe_key = order-confirmation:<order id>`). The job holds no ticket credentials; the
worker reads the order and its tickets when it sends, mails only tickets that are
`VALID`/`CHECKED_IN`, and cancels the job if the order is no longer paid.

```
PENDING/FAILED --claim--> PROCESSING --complete--> SENT
                              |--fail(retryable)--> FAILED (30 s, 60 s ... max 1 h + jitter)
                              |--fail(permanent or 8 attempts)--> DEAD
                              |--cancel--> CANCELLED
PROCESSING with an expired lease (5 min) is claimed again by the next run.
A job whose lease expires on its LAST attempt becomes DEAD, not re-sent.
```

* **Safe claiming:** `claim_email_outbox()` uses `FOR UPDATE SKIP LOCKED`; concurrent
  workers get disjoint jobs. A `claim_token` fences `complete`/`fail`/`cancel`: a worker
  whose lease was taken over gets `CLAIM_LOST`/`false` and cannot overwrite the result.
* **Duplicate-send protection:** every send carries `Idempotency-Key:
  outbox-<job id>-<send_generation>`. Resend de-duplicates a repeated key with the same
  body for 24 hours. The generation only increases after a *definitive* rejection
  (HTTP 429/401/403/4xx), never after a timeout, network error, 5xx or 409, so an
  unknown outcome is always retried with the same key.
  Residual risk: an outcome that stays unknown for more than 24 hours could be sent twice.
* **Operations:** `select public.email_outbox_health()` returns `dead`, `overdue`,
  `stuck_processing` and the age of the oldest unsent job. Alert on any non-zero
  `dead`/`stuck_processing` or `overdue` > 0.
* **Deployment (not done by migrations):** deploy `process-email-outbox`, set secrets
  `OUTBOX_WORKER_SECRET` (>= 32 random chars), `RESEND_API_KEY`, `MAIL_FROM` (verified
  sender), and schedule a `POST` every minute with header `x-outbox-worker-secret`
  (Supabase scheduled invocation, or `pg_cron` + `pg_net` with the secret in Vault).

## Demo isolation

Demo payments are refused by the database unless `public.app_flags.demo_payments` is
true. The flag ships `false`; only `supabase/demo/enable-demo-payments.sql`, run by hand
on a demo project, turns it on. `demo_fake_pay`, `create_payment_attempt('demo')` and
`finalize_payment('demo')` all check it. The `DEMO_FAKE_PAYMENT` Edge Function secret
remains as a second gate. Both must be off in production; see
[DEMO_DEPLOYMENT.md](./DEMO_DEPLOYMENT.md).

## Running the database tests without Docker

```
npm install --no-save embedded-postgres
npm run test:db:embedded
```

This starts a real, throw-away PostgreSQL (so row locks and deadlocks are genuine),
applies `supabase/migrations` and the seed, and runs `tests/database`. It emulates the
Supabase roles, `auth.users` and a no-op `cron.schedule`; `pg_cron` itself and
the hosted project's exact build (PostgreSQL 17.12) are **not** covered; the harness has been run
on 15.20, 17.12 and 19. CI runs the suite on the Supabase local stack, which follows
`major_version = 17` in `supabase/config.toml`.
