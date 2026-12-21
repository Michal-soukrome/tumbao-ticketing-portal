# Comgate payment gateway

Comgate hosted payment page, REST API v2.0, background creation + redirect. Provider-independent
parts (reservation, `finalize_payment`, refunds table, outbox, expiry) are unchanged; see
[PAYMENT_ADAPTER_CONTRACT.md](./PAYMENT_ADAPTER_CONTRACT.md). **Status: implemented and tested locally against a
fake Comgate. Not deployed, no real or test transaction has been made against the real Comgate API.**

Sources (all read in full before implementing):
[REST API](https://apidoc.comgate.cz/api/rest/) ·
[Push notifikace](https://apidoc.comgate.cz/push-notifikace) ·
[Stavy plateb](https://apidoc.comgate.cz/stavy-plateb) ·
[Průběh platby](https://apidoc.comgate.cz/prubeh-platby) ·
[Zabezpečení](https://apidoc.comgate.cz/zabezpeceni) ·
[FAQ](https://apidoc.comgate.cz/faq) ·
[Expirace plateb](https://help.comgate.eu/docs/expirace-plateb) ·
[Storno platby](https://help.comgate.eu/docs/storno-platby) ·
[Restart platby](https://help.comgate.eu/docs/restart-platby) ·
[Služby → Testovací platby](https://help.comgate.eu/docs/sluzby).

## 1. What the documentation guarantees (and what it does not)

| Question | Answer from the documentation | Used as |
| --- | --- | --- |
| Authentication | REST: `Authorization: Basic base64(merchant:secret)`. Calls come from our server only. | `comgate.ts` |
| Create | `POST https://payments.comgate.cz/v2.0/payment.json`, JSON. Answer `{code, message, transId, redirect}`; `code 0` = OK. The returned `redirect` URL must be used unchanged. | `createPayment` |
| Amount | Integer in haléře. 1 CZK minimum. `curr` ISO 4217. | `price`/`curr` from the database only |
| Our reference | `refId`, **not unique, not searchable**. Echoed by status and push. | `refId` = our `payment_attempt_id` |
| Payment methods | `method=ALL`: the payer chooses among the methods currently enabled for the merchant. | no selector in the frontend |
| Status | `GET /v2.0/payment/transId/{transId}.json` → `PENDING`, `PAID`, `CANCELLED`, `AUTHORIZED`, plus `test`, `price`, `curr`, `refId`. "The only safe way to verify a payment." | authoritative source for everything |
| Push notification | POST to the merchant URL; REST connections get JSON (the classic protocol, form-encoded; both are accepted). Body repeats `merchant` and `secret`; **that is its only authentication** (plus Comgate source IPs). Docs: do not trust it, re-read the status. Acknowledged by **any 2xx**; otherwise retried **up to 1000 times**, then an e-mail goes to the merchant. The browser is redirected to the "paid" URL only after the push was acknowledged. | `comgate-callback` |
| Final states | `PAID`, `CANCELLED` ("Nezaplacená") are final: "this state is final and can no longer change". `PENDING` can lead to several payer attempts. | mapping below |
| Cancel | `DELETE /v2.0/payment/transId/{transId}.json`, **only while `PENDING`**; a payment that is already paid answers `1400` and must be refunded instead. | cancellation gate, reaper |
| Lifetime | Per payment `expirationTime` = `30m`…`7d` (minutes/hours/days, no mixing), `dynamicExpiration` true/false. **Minimum 30 minutes.** | we send `30m`, `false` |
| Test mode | Per payment `test: true|false` on the **same merchant connection**; absent = production. Status/push return `test`. Test payments never move money and produce no settlement. The outcome is simulated in the client portal (*Platby → Seznam plateb → Testovací → "Změnit stav na Zaplacená / Zrušena"*), which then sends the result to the shop. | `comgate_test` slug + `test` flag |
| Refund | `POST /v2.0/refund.json` (full or partial, only for `PAID`); a test payment can only be refunded with `test: true`. | operator action, see §6 |
| Idempotency on create | **None documented.** | see "Ambiguous creation" |
| Lookup by reference | **None documented** (status is by `transId` only). | see "Ambiguous creation" |
| Per-payment return URLs | `url_paid`, `url_cancelled`, `url_pending` (placeholders `${id}`, `${refId}` exist). **The push URL cannot be set per payment**, only in the administration (or `/v2.0/config`). | §4 |

### Separate test connection: not required

The documentation states that `test=true` on a payment makes it a simulation and that test payments are listed under
the *Testovací* filter of the same merchant connection. So **Merchant ID 527784 serves both test and live payments with
the same credentials**; no second connection, Render site or Supabase project is needed. (The FAQ mentions several
connections only for e-shop language variants, migrations or a test copy of the e-shop, as an option.)

Not stated in the documentation, to be confirmed in the first hosted test (§8): which payment methods the simulation
offers while card payments are still awaiting VISA/Mastercard approval; whether the *Tester* user right is needed to
see the test buttons (the FAQ says it is needed for test logs/payments: assign it to your portal user).

## 2. How it fits the existing architecture

| Concern | Implementation |
| --- | --- |
| Hosted payment | `startComgatePayment` (`_shared/comgate-payments.ts`): `create_payment_attempt` → `get_payment_checkout_context` → `POST payment.json` → `attach_provider_session`. Amount, currency, e-mail and name come from the database; the 120 s minimum remaining hold from the Stripe adapter is kept. |
| Provider selection | `PAYMENT_PROVIDER` read by `selectPaymentProvider` (`comgate-config.ts`), used by `create-payment`. Nothing in the request can change it. Unset keeps the previous behaviour (demo / Stripe). |
| Test vs live | Attempts are stored with provider `comgate_test` or `comgate`. Every status is checked against it (`test` flag must agree) and a payment in the other mode is recorded as anomaly `TEST_LIVE_MISMATCH`. A `comgate_test` payment is **never finalized while the server is live** (`TEST_PAYMENT_IN_LIVE_MODE`). A live payment is always honoured, whatever mode is configured later. No migration: the provider column already accepts any slug. |
| Notifications | `comgate-callback` Edge Function (not behind the prelaunch password, `verify_jwt=false`): merchant id + secret compared in constant time, `transId` validated, then the transaction is **re-read from Comgate** and only that answer is used. |
| Finalization | `processComgateStatus` → `finalize_payment` (unchanged). Event id `<transId>:PAID`, so every push, reaper lookup and retry deduplicates. Amount/currency mismatches are passed to the database, which records reconciliation and a refund *request*. |
| Cancellation | `cancel-order` registers the Comgate adapter beside Stripe: status → `DELETE` while `PENDING` → status again. Paid in the meantime = finalized, order not cancelled. Comgate unreachable = gate reopened, seats stay held. |
| Reaper | `reap-stripe-sessions` (name kept, existing schedule) now also cancels Comgate payments of orders that are no longer payable, and settles paid ones late. Runs a provider only if its credentials exist. |
| Refunds | Unchanged: `finalize_payment` writes `refunds` rows (`REQUESTED`) with `provider` and `provider_ref = transId`. **A request is not a refund**; an operator refunds in the Comgate portal (or `refund.json`) and marks it. Test payments need a test refund. |
| E-mail | Unchanged outbox, queued inside `finalize_payment`. |

### Reservation window (10 min) against payment lifetime (30 min minimum)

Same shape as Stripe. A payer can still be on the Comgate page after the hold ended, so:

1. `create-payment` refuses to start with < 120 s of hold left; retries reuse the open payment and the order's
   `expires_at` is never touched (verified by a test).
2. As soon as the order stops being payable (expiry, cancellation) the reaper (every 30 s) or the cancellation gate
   cancels the Comgate payment. Cancelled is final, so it cannot be paid afterwards.
3. A payment that still lands in the gap, or whose cancel lost the race, is judged by `finalize_payment`:
   original seats free → honoured (late); seats taken → `SEAT_CONFLICT`, order `RECONCILIATION_REQUIRED`, tickets
   never issued, refund **requested**; explicitly cancelled order → never revived (`ORDER_CANCELLED`). Another
   customer's seats are never taken.

### Ambiguous creation (no idempotency key, no lookup by reference)

If `payment.json` times out or answers 5xx, the payment may exist at Comgate but we cannot ask for it and cannot
repeat the request safely with a key. What the adapter does, and does not claim:

* The attempt is **retired** (`FAILED`, `COMGATE_CREATE_UNKNOWN_OUTCOME`) and is never used for a second create; the
  customer gets "temporarily unavailable". A later explicit retry creates a *new* attempt and payment.
* The retired attempt's id is the `refId` of whatever Comgate may have created. If that payment is ever paid, the push
  and status carry the id, `finalize_payment` honours it (FINALIZED if the order is still payable) or requests a
  refund; if the other payment already paid, it is flagged `DUPLICATE_PAYMENT`. A cancelled orphan can never cancel the
  customer's live attempt.
* An orphan the customer never saw cannot be cancelled by us. It expires on its own (30 min). Residual risk: Comgate
  e-mails the payer a status link on creation, so a payer could in theory pay an orphan; that case is the refund path above.

## 3. Edge Secrets

Set in Supabase (Dashboard → Edge Functions → Secrets, or `supabase secrets set` typed by you). **Never** in the
repository, a frontend variable, a log, or this conversation. The secret is the *Secret* field of the connection
(*Služby → Platební brány → Propojení obchodu*).

| Secret | Value | Notes |
| --- | --- | --- |
| `PAYMENT_PROVIDER` | `comgate` | explicit selection; stays `stripe` or unset until you switch |
| `COMGATE_MERCHANT_ID` | `527784` | |
| `COMGATE_SECRET` | the connection secret | ≥ 16 chars |
| `COMGATE_TEST_MODE` | `true` | **default when absent.** `false` is refused unless the next one is set |
| `COMGATE_ALLOW_LIVE` | unset | must be `true` *in addition to* `COMGATE_TEST_MODE=false` before any live payment can be created. Do not set during the test phase |
| `APP_BASE_URL` | `https://vstupenky.tumbao.cz` | already set for Stripe |
| `OUTBOX_WORKER_SECRET` | unchanged | the reaper uses it |

`DEMO_FAKE_PAYMENT` must stay unset. Missing or invalid configuration answers `create-payment` with 503
`PAYMENT_NOT_CONFIGURED` and logs only the *reason code* (for example `COMGATE_SECRET_INVALID`), never a value.
Stripe secrets are not needed for Comgate; if they exist they stay active for historical Stripe attempts.

## 4. Values for the Comgate administration (*Propojení obchodu → Návratové URL*)

| Field | Value |
| --- | --- |
| URL zaplacený | `https://vstupenky.tumbao.cz/platba` |
| URL zrušený | `https://vstupenky.tumbao.cz/platba` |
| URL nevyřízený | `https://vstupenky.tumbao.cz/platba` |
| URL pro předání výsledku platby | `https://<project-ref>.supabase.co/functions/v1/comgate-callback` |

Replace `<project-ref>` with the project reference of the hosted Supabase project (the same value you use for the
Stripe webhook). **Why the first three are generic:** every payment created by the adapter carries its own
`url_paid`, `url_pending` and `url_cancelled`, which override these fields:

* paid and pending → `https://vstupenky.tumbao.cz/objednavka/<orderId>` (the order page polls the database and shows
  the *authoritative* status: "waiting" until the notification has been processed, tickets once paid; it never
  assumes success);
* cancelled → `https://vstupenky.tumbao.cz/pokladna/<orderId>?payment=incomplete` (existing "payment not completed"
  state of the checkout page, original deadline unchanged).

The administration values are therefore only the fallback (a link opened from Comgate's e-mail, or the gateway's
"back to shop" button) and need no order id. The pending URL must be filled, otherwise the gateway shows no
"back to shop" button. The push URL is the only one that cannot be set per payment. No access token, secret or
customer data appears in any of these URLs (order ids are already in the existing routes). Comgate appends
`transId`/`refId` query parameters to the return URLs; the SPA ignores them.

## 5. Tests

| File | Covers |
| --- | --- |
| `tests/unit/comgate-config.test.ts` | provider selection, test-mode default, two-part live switch, fail-closed validation, secrets never in errors |
| `tests/unit/comgate-client.test.ts` | request shape and auth, definitive vs ambiguous failures, timeout, request body built from database values only, redirect host check |
| `tests/database/comgate-flow.test.ts` (real PostgreSQL, fake Comgate, 30 scenarios) | creation, verified payment and duplicates, pending/cancelled, out-of-order, forged/unauthenticated/unknown notifications, wrong amount/currency/reference, test↔live mixing, reuse without a second charge and without extending the hold, ambiguous creation and orphans, late payment with seats free / taken / cancelled order, cancellation gate and reaper, transient database and Comgate failures |

Existing shared suites (`payment-finalization`, `order-cancellation`, `stripe-flow`, concurrency) are unchanged and pass.
Run: `npm install --no-save embedded-postgres && npm run test:db:embedded`; `npm test`; `npm run build`;
`deno check supabase/functions/*/index.ts` for the Edge Functions.

## 6. Refunds

The existing workflow is unchanged: rows in `refunds` with status `REQUESTED` are created for duplicate and
unfulfillable payments and nothing refunds automatically. For Comgate the operator refunds the transaction named in
`refunds.provider_ref` (the `transId`) in the portal or with `POST /v2.0/refund.json` (full or partial; **only a
`PAID` payment**; test payments only with `test: true`), then records it as the existing workflow requires. No
refund API call is wired into the application.

## 7. Deployment order (nothing below has been done)

1. Review this change; run the local checks (§5).
2. Supabase **secrets**: `COMGATE_MERCHANT_ID`, `COMGATE_SECRET`, `COMGATE_TEST_MODE=true`. Do **not** set
   `COMGATE_ALLOW_LIVE`. Leave `PAYMENT_PROVIDER` as is for now.
3. Deploy functions: `comgate-callback`, then `reap-stripe-sessions`, `cancel-order`, `create-payment`
   (`supabase functions deploy <name> --project-ref <ref>`; `verify_jwt = false` for
   `comgate-callback` is set in `config.toml`, and Comgate cannot send a Supabase JWT). **No database migration is required.**
4. Comgate administration: enter the four values from §4; decide the IP allow-list question (§9, blocker 1).
5. Switch `PAYMENT_PROVIDER=comgate` (this stops new Stripe sessions; existing Stripe attempts stay settleable).
6. Run the acceptance checklist (§8) behind the prelaunch password.
7. Cleanup of test orders (`supabase/ops/cleanup-test-orders.sql`, test addresses only; it refuses to touch orders
   paid with `livemode = true`). Test payments never reach Comgate statements.
8. **Only after your explicit approval:** `COMGATE_ALLOW_LIVE=true` then `COMGATE_TEST_MODE=false` (secrets are read
   per request, no redeploy), make one controlled real payment and verify the full lifecycle, then open sales.

## 8. Hosted test-mode acceptance checklist

Use a test e-mail address that matches the cleanup pattern. Your portal user needs the *Tester* right.

- [ ] Reserve seats, pay: `create-payment` returns a `payments.comgate.cz` redirect; the payment shows up under
      *Platby → Seznam plateb → Testovací* with refId = our attempt id and the hosted page lists the available methods.
- [ ] In the portal press **Změnit stav na Zaplacená**: `comgate-callback` log shows `finalized`, the browser lands on
      `/objednavka/<id>` and shows the tickets, the confirmation e-mail arrives, `payment_attempts.provider =
      comgate_test`, status `PAID`.
- [ ] Payment log in the portal shows our status request (not only the create) and the push acknowledged with 200.
- [ ] **Změnit stav na Zrušena**: attempt `CANCELLED`, order still `PENDING` until its own deadline; paying again works.
- [ ] Press the gateway's back arrow / "back to shop": lands on checkout with `?payment=incomplete`, details restored,
      same deadline; the extra `transId`/`refId` query parameters do no harm.
- [ ] Abandon a payment past the 10 min hold: within ~30 s order `EXPIRED`, payment `CANCELLED` at Comgate, no
      tickets, no mails.
- [ ] Customer cancel while on the payment page: payment cancelled at Comgate first, seats released.
- [ ] Mark a payment paid *after* its hold expired (seats free) → late finalization; repeat with the seats reserved by
      a second order → `SEAT_CONFLICT`, no tickets, a `REQUESTED` refund row.
- [ ] Forged request: `curl` the callback URL with a wrong secret → 400, nothing changes. (Never send the real secret.)
- [ ] Callback reachable without the prelaunch password (the checks above prove it).
- [ ] Confirm the *Allowed IP addresses* behaviour (blocker 1) and that no secret appears in function logs.

## 8a. First hosted test-mode purchase (21 Dec 2026): PASSED

Reported by the owner; DB evidence is read with `supabase/ops/comgate-evidence.sql` (read-only, no personal data).

| Check | Result |
| --- | --- |
| Payment creation and hosted redirect | Worked after **Allowed IP addresses** was opened to all addresses in the Comgate administration (blocker 1: with no allow-list configured the first attempt was refused; Supabase Edge Functions have no fixed egress IP, so the secret is now the only API protection) |
| Test mode | Confirmed (test payment, no money moved) |
| Callback | `comgate-callback` answered HTTP 200 at 2026-12-21 18:10:34 UTC, 692 ms |
| Ticket e-mail | Received |

**Payment-method selection is required.** On the Comgate test payment page the simulated outcome buttons
(*Zm�nit stav na Zaplacen� / Zru�ena*) only produce a successful payment after a payment method has been chosen on
the hosted page first. Pressing the status change without selecting a method does not give a paid result. Include
"select a method (e.g. a bank button) first" in every hosted test run.

Still to run: cancellation, expiration and duplicate-notification checks (section 8).

## 9. Concrete launch blockers and open questions

1. **IP allow-list.** Comgate protects the REST API with an IPv4 allow-list ("Allowed IP addresses: none configured"
   today). Supabase Edge Functions have no fixed, published egress address. The documentation does not say whether an
   empty list rejects or accepts everything. If the first call is refused you must choose, consciously, between
   "allow all" (`0.0.0.0/0`, documented as risky; the secret then is the only protection) and routing calls through a
   fixed-IP proxy. The code works either way. **Decision needed from you.**
2. **Card payments** await VISA/Mastercard approval: until then only bank buttons exist, and the `/platba` page
   copy still says the connection is not in operation.
3. **Bank payments in flight when we cancel.** The documentation says a `PENDING` payment may be "waiting for the
   bank's confirmation" and that cancel succeeds only for `PENDING`. It does not say what happens to money already
   sent by the customer's bank when the cancel arrives. Our handling is safe whichever way (a later verified `PAID` is
   finalized late or refunded), but ask Comgate in writing and observe it in the hosted test.
4. **Settlement terms and refund funding** are still the open items of
   [COMGATE_INTEGRATION_INPUTS.md](./COMGATE_INTEGRATION_INPUTS.md).
5. **Test method coverage** (§1): confirm which methods the simulation offers, and the *Tester* right.
6. Unverifiable offline (hence the test phase): the exact shape of the push body for your connection (JSON expected
   for REST; form-encoded also handled), that `fullName` and the `refId` are accepted as sent, and that
   `dynamicExpiration=false` is honoured.
