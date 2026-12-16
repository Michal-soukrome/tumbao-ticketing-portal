# Production readiness checklist

This is a release checklist, not a statement that the items are implemented.
See [backend topology](./BACKEND.md), [sales requirements](./SALES_REQUIREMENTS.md),
the [architecture](./ARCHITECTURE.md), the [staging runbook](./STAGING_RUNBOOK.md) and the
[backup procedure](./BACKUP_RESTORE.md).

The checklist has two independent parts:

- **Part A - Sales readiness**: the portal may take real money and issue real tickets
  (target: 22 December 2026; a target, never a reason to skip a financial or inventory check).
- **Part B - Event readiness**: the doors can open and tickets can be checked in on
  29 May 2027. Sales may open long before this part is finished, but Part B must be
  signed off before the event.

## Current state of the hosted project (G0 inspection, read-only, 16 Dec 2026)

There is **no separate staging project**: the existing hosted Supabase project holds the real
event configuration and is used for controlled pre-launch tests (decision of the owner). It is
production-critical: never reset, reseed or truncate it.

| Fact | Consequence |
| --- | --- |
| PostgreSQL **17.12** hosted; suite passes locally on 17.12, 15.20 and 19; `config.toml` and CI now use 17. **Not yet run on the hosted project.** | Run the suite's checks against hosted only via the runbook. |
| Schema equals the expected baseline (no drift). 8 of 9 original migrations recorded; `20261204195600` missing from history. | G2a repair, then G2: four new migrations. |
| None of the new functions is deployed (11 functions deployed, all old). `create-payment` v6 is the **demo** version. Some functions were deployed from another machine, so deployed code is **not proven equal to the repo**. | G4: deploy; see pre-launch item B below. |
| Demo payment path is live on the remote. **8 legacy PAID orders** (28 tickets, 12 CHECKED_IN, 28 seats sold) were made through it, with the old weak ticket format. | Owner decision needed (private inspection, section 3.4 of the runbook). |
| `pg_net` not installed, Vault empty, `pg_cron` installed (job `expire-stale-ticket-orders`, 30 s). | G5. |
| `payment_attempts`, `payment_events`, `refunds`, `email_outbox`, `admin_audit_log` are empty. | New constraints cannot be violated by existing rows. |
| No backup has been taken or restore-tested yet. | G1 is the first step. |

### Pre-launch items found by G0 (resolve before sales open, not before)

- [ ] **A. Mutable `search_path`** (Supabase advisor WARN): `public.events_default_sales_close`.
      Fix in a future migration (e.g. `alter function public.events_default_sales_close(...) set search_path = pg_catalog, public;`),
      applied only after approval and after the backup. Re-run advisors afterwards.
- [ ] **B. Deployed Edge Function version uncertainty**: compare each deployed function's source
      (read-only) with the repository, or simply redeploy all functions from the repo at G4, and
      record the resulting versions. Do not rely on the old deployments.
- [ ] **C. Leaked-password protection** (Auth setting) is disabled; enable it in the dashboard
      (owner action) before real staff accounts are used.

## Part A - Sales readiness

### A1. Organizer decisions

- [ ] Approve the authoritative venue map, seats, prices, reserved seats, and
      seats excluded from sale (hosted: 1 event, 791 seats, 24 inactive/reserved, 5 price categories).
- [x] Payment provider: **Comgate is the selected production provider** (agreement
      reached; decision recorded in
      [PAYMENT_ADAPTER_CONTRACT.md](./PAYMENT_ADAPTER_CONTRACT.md#provider-decision)).
      Stripe stays as a fallback and as the test provider.
- [ ] Obtain the signed Comgate terms and confirm fees, refunds, who pays transaction
      fees, accounting references, **and the settlement terms** (Comgate said ticket
      sales may require withholding proceeds until after the event: obtain the
      written conditions and decide how refunds are funded in that case).
- [ ] Obtain the Comgate technical documentation and credentials; see
      [COMGATE_INTEGRATION_INPUTS.md](./COMGATE_INTEGRATION_INPUTS.md). **No
      Comgate code is written before that.**
- [ ] Assign owners for deployment, support, payment reconciliation, and gate
      operations; agree launch and incident escalation procedures.
- [ ] Complete and obtain legal review of the draft privacy page: controller's
      legal identity and address, purposes and legal bases, actual recipients,
      international transfers and safeguards, retention periods, and rights.
      Approve customer terms and support contact details before sales open.
- [x] Legacy demo PAID orders: owner confirmed they are internal tests. Cleanup script prepared (`supabase/ops/cleanup-legacy-demo-orders.sql`, dry run); execution needs verified G1 + explicit approval.

### A2. Backend, deployment and payment

- [ ] **G1** Backup taken and restore-tested ([BACKUP_RESTORE.md](./BACKUP_RESTORE.md)); result recorded.
- [ ] **G2a/G2** Migration history repaired and the four new migrations applied; schema fingerprint equals
      `supabase/ops/expected/fingerprint-after-all-migrations.txt`.
- [ ] **G3/G4** Secrets set and all functions deployed from the repository (see item B above).
      The repository contains `get-seat-map`, `get-seat-availability`, `reserve-seats`,
      `update-order-customer`, `get-order-status`, `cancel-order`, `get-admin-stats`,
      `list-orders`, `checkin-ticket`, and the payment functions `create-payment`,
      `stripe-webhook`, `reap-stripe-sessions`, `process-email-outbox`.
- [x] Demo payments are isolated at database level: `demo_fake_pay()`,
      `create_payment_attempt('demo')` and `finalize_payment('demo')` raise
      `DEMO_PAYMENTS_DISABLED` unless `app_flags.demo_payments` is on, and no
      migration turns it on (tested in `credentials-and-isolation.test.ts`).
      **Caution:** the deployed demo `create-payment` breaks as soon as the migration is applied;
      apply G2 and deploy G4 in one window.
- [ ] Remove the demo payment path for production: unset `DEMO_FAKE_PAYMENT` and
      `VITE_DEMO_PAYMENT`, confirm `app_flags.demo_payments` is `false`, drop `demo_fake_pay()`
      (later migration, with approval). Follow [DEMO_DEPLOYMENT.md](./DEMO_DEPLOYMENT.md).
- [x] Provider-independent `finalize_payment()` with `create_payment_attempt()`,
      `attach_provider_session()` and `mark_payment_attempt_failed()`: atomic and
      idempotent, verifies amount/currency/reference, checks seat ownership,
      issues tickets and queues the e-mail in one transaction. See
      [PAYMENT_ADAPTER_CONTRACT.md](./PAYMENT_ADAPTER_CONTRACT.md). Verified by
      `tests/database/` on local PostgreSQL 15.20, 17.12 and 19, **not yet on the hosted project**.
- [x] Stripe Hosted Checkout adapter (**fallback and test provider**): `create-payment`,
      `stripe-webhook`, `reap-stripe-sessions`. See [STRIPE.md](./STRIPE.md). Verified with a fake
      Stripe against a real database, unit tests of signature and client, and a smoke test of the
      request shape against the real Stripe **sandbox API**. **Not yet verified:** a real
      hosted-page payment, real webhook delivery, the Edge Functions actually running.
- [ ] **G6** Staging run of the Stripe flow on the hosted project: deploy, register the
      webhook endpoint, pay with test card 4242 4242 4242 4242, then the failure
      (4000 0000 0000 0002), redelivery (`stripe events resend`) and 3-D Secure
      (4000 0025 0000 3155) cases, and confirm the reaper expires an abandoned session.
- [ ] **Comgate adapter** (blocked on documentation and credentials). The
      finalization contract, the e-mail outbox and the database stay as they are; the
      adapter must answer the points listed in COMGATE_INTEGRATION_INPUTS.md (callback
      authentication, server-side status verification, amount/currency units, session
      lifetime versus our 10-minute hold, delayed payments, refunds). Then repeat the
      Stripe verification set for it: database tests with a fake provider, then the provider's test mode.
- [ ] Before the real launch the production configuration must use Comgate only:
      Stripe secrets unset (or the Stripe functions undeployed), and a written
      decision on whether Stripe remains reachable as a fallback.
- [ ] Release gate: the provider-independent flow (reservation, finalization,
      tickets, outbox, reconciliation, cleanup) validated end to end on the real project
      with the Stripe sandbox (matrix in [STAGING_RUNBOOK.md](./STAGING_RUNBOOK.md)) before
      the Comgate adapter is trusted.
- [ ] Keep `STRIPE_API_VERSION` pinned (default `2026-11-18.endive`) and re-run
      `scripts/stripe-sandbox-smoke.ts` before changing it.
- [x] Failed, duplicated, delayed and late payments are handled in the database
      without taking a seat from another order; duplicate charges and
      unhonourable payments are flagged `RECONCILIATION_REQUIRED` with an audit
      row and a `REQUESTED` refund row.
- [ ] Act on those `REQUESTED` refund rows: nothing refunds automatically. Build or
      agree an operator procedure, plus alerting on `payment_attempts` /
      `orders` in `RECONCILIATION_REQUIRED` and on `admin_audit_log` actions
      `PAYMENT_RECONCILIATION_REQUIRED`, `PAYMENT_DUPLICATE_DETECTED`,
      `PAYMENT_NOTIFICATION_INCONSISTENT`.
- [x] The order page shows dedicated text for `RECONCILIATION_REQUIRED` and
      `CANCELLED` (not covered by an automated test).
- [ ] Support procedure and customer e-mail for `RECONCILIATION_REQUIRED` orders.
- [ ] Implement provider-confirmed ticket-level refund finalization and
      reconciliation, including refunds initiated in the provider dashboard.
      Keep refunded seats unavailable for manual review and require manual
      review for tickets already checked in. `refund_tickets` records the
      intended mapping only; it does not refund or void anything.
- [x] Transactional e-mail outbox worker (`process-email-outbox`): safe claiming, backoff
      retries, lease recovery, dead-lettering, idempotency-keyed sends. Verified with a fake
      mailer against a real database; the Edge Function type-checks with Deno but **has not been run**.
- [ ] **G5** Schedule the worker and the Stripe reaper (`pg_net` is not installed yet; Vault secret;
      `OUTBOX_WORKER_SECRET`), set `RESEND_API_KEY` and `MAIL_FROM`, then send a real order
      confirmation in staging.
- [x] Confirmation e-mail redesign visually approved (see [EMAIL_TEMPLATES.md](./EMAIL_TEMPLATES.md)).
- [ ] **G6** Verify the e-mail in real Gmail, Outlook and Apple Mail (desktop and mobile) and
      scan the QR code from the screen; provide the real organizer contact (optional `organizer`
      field, not yet passed by the worker).
- [ ] Alert on `select public.email_outbox_health()` (`dead`, `stuck_processing`, `overdue`).
- [ ] Authorized resend that creates a new deduplicated outbox job without
      changing existing ticket credentials, and a secure web-ticket link.
- [ ] Verify accounting exports include the agreed order reference or variable symbol.

- [ ] Temporary pre-launch access gate (PRELAUNCH_PASSWORD, function prelaunch-access; see [PRELAUNCH_GATE.md](./PRELAUNCH_GATE.md)): built and unit-tested locally; deploy with G3/G4, verify in G6, and **unset the secret when sales open**.

### A3. Tickets as credentials

- [x] Tickets issued by `finalize_payment()` get a CSPRNG QR token (256 bits) and
      manual code (50 bits, `TMB-XXXXX-XXXXX`); uniqueness is enforced by the
      database; format, uniqueness and absence of bias are tested over 20 000 codes.
      The generator functions are not callable by any API role.
- [ ] Treat both codes as admission credentials: restrict access to authorized
      staff, avoid logging them, and protect any exported lists (and the backups).
- [ ] (Resolved by the legacy cleanup above, once executed.) Procedure for the **28 legacy tickets** in the weak demo format (`TMB-` + 8 hex,
      `tumbao_ticket_` + 32 hex): keep, void or reissue is an owner decision; do not silently
      invalidate or replace tickets already delivered to real customers.

### A4. Security, deployment and verification

- [ ] Review RLS, privileged functions, staff roles, and authentication; ensure
      service-role and payment secrets never reach the browser or source code.
      (G0: RLS enabled on all 14 public tables, no API-role privileges; advisors see item A above and C.)
- [ ] Configure production secrets, allowed origins, HTTPS, monitoring and alerts. Record what the
      dump does not cover (cron job, Auth settings, secrets, Vault).
- [ ] Build with `VITE_TEST_MODE` disabled; verify demo access and simulated
      payments cannot be used in production (`DEMO_FAKE_PAYMENT` unset, no demo banner).
- [ ] Replace the dummy staff account with named accounts, strong passwords and
      MFA; confirm sign-in rate limits.
- [ ] CI (`workflow_dispatch`, `supabase start` with `major_version = 17`) has been run once
      including `supabase test db`, `supabase db lint` and `npm run test:db`; the new tests so far ran
      only through `scripts/embedded-test-db.mjs` (no `pg_cron`).
- [ ] Lint is not clean: eight pre-existing errors (seven `no-explicit-any` in `list-orders`,
      `checkin-ticket`, `_shared/orders.ts`; one unused variable in `src/routes/root-layout.tsx`),
      so `npm run lint` fails. The earlier failing `seat-availability` unit test is fixed;
      type-check, unit tests, database tests and the production build pass.
- [ ] Load-test seat-map availability polling and competing reservations with
      at least the expected peak number of simultaneous shoppers (twenty open maps polling
      every five seconds are about 14,400 availability calls per hour).
- [ ] Complete a staging rehearsal on the hosted project: purchase, payment, delivery, admin
      lookup (see runbook matrix); clean up with the approved cleanup script.
- [ ] **Analytics (optional for launch; code is deployed but OFF).** `VITE_ANALYTICS_ENABLED` stays unset/`false`
      and no `VITE_GTM_ID` is configured in Render until all of the following are done (see `docs/ANALYTICS.md`):
      - [ ] Configure the GTM container and the GA4 property exactly as described there (automatic page view off,
            `page_location` / `page_referrer` taken from the data layer, no built-in URL variables, Enhanced
            Measurement URL options off).
      - [ ] Verify with GTM Preview and GA4 DebugView on a production-like build: nothing loads before consent, revoking
            consent stops events, no order id / query string / fragment / provider URL appears in any event, and the
            ecommerce events (`view_item`, `begin_checkout`, `add_payment_info`, `purchase` once per order) carry the
            expected values in CZK.
      - [ ] Complete and review the privacy policy (analytics section is a draft: retention, processors, non-EEA
            transfer, legal basis) before enabling analytics.
      - [ ] Only then set `VITE_ANALYTICS_ENABLED=true` and `VITE_GTM_ID` in Render (analytics also stays off while the
            pre-launch gate is on).
- [ ] **Sales sign-off**: explicit organizer and technical-owner approval before opening sales.

## Part B - Event readiness (before 29 May 2027)

### B1. Check-in

- [ ] Implement authenticated, role-restricted staff access and a staff order
      view showing each ticket's manual code, seat, and current status.
- [ ] Server-side check-in by QR token **or** manual code with rate limits and an
      atomic single-use transition; distinct results for valid, already-used, void and unknown tickets.
- [ ] Test simultaneous attempts on the same ticket from different devices: exactly one may succeed.
- [ ] Reconcile the 12 check-ins stored on legacy demo orders (they must not affect real admission).

### B2. Gate operations and fallback

- [ ] Use HTTPS with a trusted certificate on staff devices and test camera
      permissions, rear-camera scanning, screen brightness, and manual entry on
      actual phones and printed tickets.
- [ ] Test check-in with different devices using the same production backend;
      check network coverage and provide a backup connection and power.
- [ ] Train staff to enter the ticket code beneath the QR when the camera
      fails, and to check the returned status before admission.
- [ ] Approve an outage procedure. Prepare a protected, up-to-date ticket-code/seat/status
      list, designate who controls it, and record every admitted ticket. Coordinate gates so a
      ticket cannot be accepted twice; reconcile recorded entries after service returns.
- [ ] Restrict, account for, and securely destroy any printed or downloaded
      lists after reconciliation. An offline list is not implemented; stale or
      independently marked copies cannot guarantee single-use entry.
- [ ] Rehearse camera failure, internet failure, duplicate tickets, and escalation of disputed entries.
- [ ] Take a fresh backup shortly before the event and agree who may restore it.
- [ ] **Event sign-off**: explicit organizer and technical-owner approval before doors open.

## Backlog (non-blocking, not part of the release path)

- **Persistent test/live order classification (`SALES_MODE`, immutable `orders.environment`)**: **deferred.**
  It would need a migration, changes in `reserve_seats`/`create_payment_attempt`/`finalize_payment`, the
  statistics functions and tests, which is disproportionate for a single event. Interim controls that cost nothing:
  (1) before launch only Stripe sandbox keys exist, so a test order can never take real money, and
  `STRIPE_ALLOW_LIVE_KEYS` stays unset (the webhook rejects live-mode events); (2) every test purchase uses a
  plus-tagged address (`name+tumbaotest@...`) and finalized payments already record `livemode` in
  `payment_events.metadata`, which `supabase/ops/cleanup-test-orders.sql` uses to refuse live payments;
  (3) **go-live step:** run the cleanup script once to remove all test orders, then switch to Comgate production
  keys; holds last 10 minutes, so no pending test order survives the switch; (4) sales statistics are checked
  right after that cleanup. Revisit only if test and live sales must overlap.
- Pre-existing lint errors (8) and items A/B/C above.
