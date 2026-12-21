# Comgate: inputs and open questions

> **Update:** the adapter is now implemented (see [COMGATE.md](./COMGATE.md)) from Comgate's published API
> documentation: authentication, creation, status, push notification and its acknowledgment, cancel, expiration
> (30 min minimum), test mode (per payment `test` flag on the same connection) and refund are answered there with
> links. The list below is kept as the record of what must still be **confirmed in writing or in the hosted test**:
> in particular source-IP allow-list behaviour, bank payments in flight when a payment is cancelled, settlement
> and refund funding, rate limits and incident handling. Nothing in COMGATE.md is a substitute for those answers.

Comgate is the selected production provider. Everything below was originally a question to be answered from Comgate's
own technical documentation and from the merchant account, in writing. Where a public page was consulted earlier
(see [SALES_REQUIREMENTS.md](./SALES_REQUIREMENTS.md)), that is a lead to confirm, not a contract.

Each answer feeds a specific rule of the provider-independent contract
([PAYMENT_ADAPTER_CONTRACT.md](./PAYMENT_ADAPTER_CONTRACT.md)).

## Credentials and access

- [ ] Test/sandbox credentials and the production credentials (separate), who holds them, and how
      they are rotated.
- [ ] Whether a test mode exists on the same endpoints, and which test payment methods/outcomes it can produce.
- [ ] IP ranges or other network constraints for calls to Comgate and for its callbacks.
- [ ] Merchant/shop configuration we must set in their portal (callback URLs, allowed return URLs, e-mail settings).

## Creating a payment

- [ ] Request format, required fields, and how our `payment_attempt_id` / order number is passed as a
      merchant reference (needed for reconciliation and accounting).
- [ ] Unit and format of the amount, currency handling, and rounding rules.
- [ ] How the customer is redirected, and the lifetime of a payment before it expires. Our hold is 10
      minutes: can the lifetime be set or the payment cancelled by us? (Stripe needed a separate expiry job.)
- [ ] Which payment methods can be enabled, which of them complete **instantly** and which are
      **delayed** (our reservation lifecycle needs instant methods or a defined handling of delayed ones).
- [ ] Idempotency: what happens if the create request is repeated after a timeout.

## Learning that it was paid (the part that issues tickets)

- [ ] How Comgate notifies us (server callback), what it contains, and **how it is authenticated**.
- [ ] A **server-to-server status query** we can call with our credentials, so a callback only tells us
      *which* payment to look at and the status, amount, currency and reference are taken from Comgate's answer
      (as the Stripe adapter does). If no such query exists, the authentication of the callback must be
      reviewed before it can be trusted.
- [ ] The full list of statuses and which are final; whether a status can move backwards.
- [ ] What our endpoint must answer, and how often and for how long Comgate retries.
- [ ] Whether the same event can be delivered twice or out of order.

## Refunds, money and accounting

- [ ] Refund API: full/partial, time limits, how it is authenticated, how a refund is reported back.
- [ ] Whether refunds started in their portal can be detected.
- [ ] **Settlement:** Comgate indicated that proceeds may be withheld until after the event. Written terms,
      and how refunds are funded in the meantime.
- [ ] The reference that appears in statements/exports for accounting.
- [ ] Fees and who bears them (also tracked in PRODUCTION_CHECKLIST.md).

## Operational

- [ ] Rate limits, timeouts, maintenance windows, status page and support contact.
- [ ] Their uptime/incident handling relevant to a sale that opens at a fixed time.

## What does **not** change when the answers arrive

The database (`finalize_payment`, attempts, refunds table, audit), the e-mail outbox, expiry,
reconciliation, the cleanup scripts and the frontend are provider-independent. Only a new adapter,
its Edge Functions and secrets, and its tests are added. The adapter is accepted when the same
scenario list that Stripe passes (`tests/database/stripe-flow.test.ts`) passes against a fake
Comgate with real Postgres, followed by Comgate's own test mode.
