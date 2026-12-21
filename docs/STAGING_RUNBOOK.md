# Pre-launch deployment and test runbook (existing hosted Supabase project)

The target is an **existing, production-critical** Supabase project that already holds the real
event, venue map, seats, prices and administrator accounts. Nothing in this document resets,
reseeds or truncates it. **Nothing is executed against the project until the person who owns it
approves the specific gate (G1-G6).**

## HANDOVER - state after session 2 (16 Dec 2026): G1-G5 done, G6 in progress

The section below ("resume directly at G1") is historical. Current state of the **hosted production project**
(sandbox payments only, nothing real sold):

| Area | State |
| --- | --- |
| Gates | G0, G1 (backup + restore proof), G2a (history repair), G2 (4 migrations), G3 (secrets), G4 (functions), G5 (pg_net, Vault, cron) **done**. G6 in progress. |
| Migrations | 14 recorded, newest `20261218100000_order_cancellation_gate` (adds `orders.cancel_requested_at`, `begin_/abort_order_cancellation`, `create_payment_attempt` refuses while a cancellation settles the provider session). Hosted fingerprint == `supabase/ops/expected/fingerprint-after-all-migrations.txt`, zero differences. |
| Functions | All 15 repo functions deployed; payment functions redeployed with the cancellation change (`cancel-order` v12, `create-payment` v13, `stripe-webhook` v5, `reap-stripe-sessions` v5). |
| Secrets (names) | `STRIPE_SECRET_KEY` (sandbox), `STRIPE_WEBHOOK_SECRET`, `APP_BASE_URL`, `MAIL_FROM`, `OUTBOX_WORKER_SECRET`, `RESEND_API_KEY`, `PRELAUNCH_PASSWORD`. `DEMO_FAKE_PAYMENT` is **unset** (it made `create-payment` answer 503 together with Stripe). Worker secret copy: `~/.tumbao-secrets/outbox_worker_secret` (needed again only for rotation). |
| Cron | `expire-stale-ticket-orders`, `process-email-outbox`, `reap-stripe-sessions`, all every 30 s, active and succeeding. |
| Frontend | Render, branch **`main`**, https://vstupenky.tumbao.cz, last pushed commit `66f652a`. Prelaunch gate **on**, `VITE_ANALYTICS_ENABLED` **unset** (banner and footer link hidden). Render build vars: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_TEST_MODE=false`, `VITE_DEMO_PAYMENT=false`. |
| Stripe | Sandbox only; webhook endpoint with the four `checkout.session.*` events; `STRIPE_ALLOW_LIVE_KEYS` unset. Comgate remains the production provider (adapter not started, waiting for its documentation and credentials). |
| Backup | Logical dump + restore proof under `~/tumbao-backups/` on the owner's MacBook (outside Git; contains customer data). |

### G6 matrix result so far

| Test | Result | Note |
| --- | --- | --- |
| T1 happy path | PASS | order 00034 (and 00041-era runs); QR e-mail delivered to a real mailbox |
| T2 webhook redelivery | PASS | HTTP 200, evidence unchanged, no second e-mail |
| T3 declined card, then paid | PASS | order 00042 |
| T4 3-D Secure | PASS | order 00043 |
| T5 abandoned payment page | PASS (database) | order 00045: EXPIRED, attempt CANCELLED/`SESSION_EXPIRED`, no tickets/e-mails/refunds. **Direct check in the Stripe dashboard that the session shows "expired" is still outstanding.** |
| T9 hold nearly over | PASS | order 00044: `HOLD_EXPIRING`, no session created |
| T10 bad webhook signature | PASS | 400 |
| T11 worker authentication | PASS | 401 without / with wrong header |
| T12 demo isolation | PASS | anon RPC 401/404, flag false, no anon/authenticated privileges |
| T6 late payment, seats free | **SIMULATED PASS** (local) | 2 variants (swept / not swept), see "G6 evidence classes" below. **Not run on the hosted project or against real Stripe.** |
| T7 late payment, seats taken | **SIMULATED PASS** (local) | newcomer HELD, newcomer PAID with partial overlap, reaper-discovered. **Not run hosted / real Stripe.** |
| T8 pay after cancel | **SIMULATED PASS** (local) | through the real cancel flow and through the reaper path. **Not run hosted / real Stripe; real Stripe cannot produce it after our cancel (session is expired).** |
| T13 mail retry | **SIMULATED PASS** (local) | real `sendWithResend` classifier against a fake Resend API, real worker and Postgres. **Real Resend behaviour (401 body/status, idempotency window) not verified; T1 only proves the happy path.** |
| T14 admin check-in | optional | |
| T15 amount mismatch | automated tests only | cannot be produced through Stripe Checkout |
| T16 cleanup | **not run** | see below |

Also verified outside the matrix (G7): Stripe Back arrow returns to checkout with `?payment=incomplete`, details restored,
original deadline kept, styled cancel dialog, explicit cancel expires the Stripe session and releases seats (order 00041:
CANCELLED, attempt `SESSION_EXPIRED`), a new reservation after explicit cancel gets a fresh 10-minute hold (bug found and fixed
in `551287f`: cancel was inheriting the old deadline). Local DB tests cover cancel vs concurrent payment and provider outage;
the concurrent-payment-during-cancel case was **not** exercised against real Stripe.

### G6 evidence classes (T6, T7, T8, T13)

Two kinds of evidence exist and must not be mixed up:

| Class | What it is | Covers | Does **not** cover |
| --- | --- | --- | --- |
| **Simulated integration** (local, repeatable) | Real PostgreSQL 17.12 with all repository migrations; the real Edge Function modules (`stripe-payments`, `payment-finalization`, `order-cancellation`, `outbox-worker`, `resend`) driven in-process; Stripe and Resend replaced by fakes in the test file. No network, no hosted project, no secret, no cron touched. | Our state machine: finalization, seat ownership, tickets, refunds requested, reconciliation, outbox, idempotency, redelivery, the reaper and worker code paths | Real Stripe / Resend behaviour, hosted `pg_cron`/`pg_net`/Vault timing, Edge Function runtime, real mail delivery |
| **Real hosted provider E2E** | Real Stripe sandbox + real Resend + hosted project (G6 rows T1-T5, T9-T12) | What was actually exercised, as listed in the matrix | Anything marked SIMULATED above |

Where the simulations live (run with `npm run test:db:embedded`; needs `embedded-postgres`, see header of `scripts/embedded-test-db.mjs`):

| Test | File and block | Scenarios |
| --- | --- | --- |
| T6 | `tests/database/stripe-flow.test.ts` > "G6 simulations T6-T8" > T6 | Late verified payment, original seats free: (a) order already EXPIRED by the sweeper, (b) hold lapsed but not swept. Reaper deliberately not run (that is what "reaper disabled" meant in the hosted plan). Asserts PAID, seats SOLD to the order, tickets = seats with unique codes, exactly one outbox job, no refund, `PAYMENT_FINALIZED_LATE` audit, no anomaly audit; then same-id redelivery, sibling event and a reaper run change nothing |
| T7 | same, T7 | Late payment after the seats were taken by another customer: (a) newcomer HELD: `RECONCILIATION_REQUIRED/SEAT_CONFLICT`, newcomer holds byte-identical, no tickets, no outbox, exactly one `REQUESTED` refund `AUTO_SEAT_CONFLICT` with the order amount, three redeliveries + reaper change nothing, newcomer then pays and is the only ticket holder; (b) newcomer already PAID on one of three seats: the two free seats are **not** given to the late order (all-or-nothing); (c) discovered by the reaper instead of the webhook |
| T8 | same, T8 | Verified payment after explicit cancel: (a) through the real `cancelOrderWithProviders` (session expired, then a paid notification is forced onto it): `ORDER_CANCELLED`, order stays CANCELLED, seats free, then re-reserved by another customer and untouched by redeliveries; (b) database-only cancel, session left open, the reaper settles the paid session as refund-only. Both: one `AUTO_ORDER_CANCELLED` refund request, no tickets, no outbox |
| T13 | `tests/database/email-outbox.test.ts` > "G6 simulation T13" | Fake Resend API with key check, 503 outage and Idempotency-Key de-duplication behind the **real** `sendWithResend`: wrong key (HTTP 401) x3 -> key rotates, job FAILED with growing `attempts`; a duplicate payment notification meanwhile adds no job/ticket; outage (503) keeps the idempotency key; recovery delivers exactly **one** mail containing the original ticket codes; tickets/outbox rows unchanged; health clean. Second test: 8 failed attempts -> DEAD, `email_outbox_health().dead = 1`, tickets intact, nothing sends by itself, manual requeue sends exactly one mail |
| invariants | helper `expectEventInvariants` (same file) | After every scenario: every SOLD seat has an active ticket of its owning order and vice versa; no seat with two active tickets; active tickets only on PAID orders; PAID order tickets == its seats; e-mail jobs only for PAID orders and at most one per order; at most one refund request per payment attempt; no refund on a ticketed order except the duplicate-payment case. A self-test proves the checker fails on a planted violation |

Findings from this work (behaviour as implemented, not changed):

1. **E-mail retry budget is about one hour.** `HTTP 401/403/429` are "certainly not sent" retryable rejections (fresh idempotency key each time);
   5xx/408/409/timeouts are "unknown" and keep the key. Back-off is 30 s doubling per attempt with 10 % jitter, 8 attempts, so a provider key
   problem that lasts longer than roughly **one hour** parks the confirmation as `DEAD`. Nothing revives a `DEAD` job automatically and the
   customer's tickets stay valid but unmailed. `select public.email_outbox_health()` shows it (`dead`), so **alert on `dead > 0`** before launch.
   Manual recovery (verified locally in the T13 test; only safe when `last_error` is a definitive rejection such as `HTTP_401`, because then nothing
   was ever sent; for other causes check the Resend dashboard first, the unchanged idempotency key de-duplicates within Resend's retention window):
   `update public.email_outbox set status='PENDING', attempts=0, next_attempt_at=now(), last_error=null where id='<job>' and status='DEAD';`
2. **T8 against real Stripe is structurally unreachable** after our cancel flow (the session is expired at Stripe first). The simulation therefore
   forces a paid notification onto an expired session as a *defensive* case; the reachable real-world variant is the narrow race already documented
   (payment landing between the cancel gate and the cancel), which ends in the same refund-only reconciliation path or a PAID order.
3. **Refunds are only ever requested, never executed** (section 10.2 manual procedure). The simulations prove the `REQUESTED` row is created once with
   the right reason, amount and currency; they do not prove any money moved.
4. Test-suite housekeeping found on the way: `stripe-flow` "e-mail retries always send the originally issued tickets" was order-dependent (the
   outbox claim is global and earlier tests left queued jobs); it now parks other queued jobs first (same idiom as `email-outbox.test.ts`).
   `ops-scripts.test.ts` had 2 failures on a Windows checkout only (`core.autocrlf=true` turns the committed LF SQL files into CRLF); fixed in the test's `read()` helper, no SQL or migration changed.

**Mandatory prelaunch operational requirements (not yet implemented, do not launch without them):**

1. **DEAD outbox monitoring.** Someone must be told when `public.email_outbox_health()` reports `dead > 0` (also watch `overdue` and `stuck_processing`). No notification system is built yet; until one exists, the owner checks the query at least daily during sales and before/after any provider key or domain change.
2. **Safe manual requeue procedure.** A `DEAD` confirmation is requeued only by the owner, one job at a time, after reading `last_error`: a definitive rejection (`HTTP_401/403/429/422`) means nothing was sent and requeue is safe; `LEASE_EXPIRED_ON_FINAL_ATTEMPT` or an unknown outcome (`TIMEOUT`, `HTTP_5xx`) requires checking the Resend dashboard for the idempotency key `outbox-<job id>-<send_generation>` first. SQL as in finding 1. This procedure is verified **only in the local simulation**, not against real Resend or the hosted project.

**Evidence separation:** everything in this section is *simulated integration evidence*. It is not hosted evidence and not real-provider evidence; the matrix rows above stay "SIMULATED PASS" until a real run is explicitly approved.

Local test results after this work (PostgreSQL 17.12, 16 Dec 2026 + 1 session): database suite **135 passed, 1 skipped, 0 failed** (the 2 Windows CRLF failures were fixed by normalising line endings in the `read()` helper of `ops-scripts.test.ts`); unit suite **86 passed**; `tsc -b` clean; eslint clean on the two edited files.

### Reservation concurrency and load (LOCAL DATABASE ONLY, 17 Dec 2026)

**Evidence class: local database concurrency.** One throw-away PostgreSQL 17.12 on the developer machine (`max_connections=300`), the real SQL functions
(`reserve_seats`, `finalize_payment`, `expire_stale_orders`), **one separate connection and backend process per simulated customer** (the test asserts the
backend PIDs are distinct), all calls released together by a barrier. No Supabase pooler, Edge Function, HTTP, Stripe or Resend is involved, so these numbers say
**nothing about hosted capacity** (pooler limits, cold starts, network latency, function concurrency). Hosted capacity is untested and no hosted load test was run.
Test file: `tests/database/reservation-load.test.ts` (existing helpers from `support.ts`; the older `reservation-concurrency.test.ts` is unchanged). Re-run:
`npm run test:db:embedded`; each scenario prints a `LOADREPORT {json}` line.

| Scenario | Customers | Successes | Business conflicts (`SEAT_UNAVAILABLE`) | Unexpected errors / deadlocks | Total | p50 | p95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Same seat | 5 | 1 | 4 | 0 | 95 ms | 76 ms | 94 ms |
| Same seat | 100 | 1 | 99 | 0 | 1060 ms | 630 ms | 1021 ms |
| Distinct seats | 50 | 50 | 0 | 0 | 268 ms | 220 ms | 265 ms |
| Overlapping groups of 2-4 seats in mixed order (8 rounds x 40, 12 seats) | 320 calls | 30 winners | 290 | 0 | 3309 ms (sum of rounds) | 223 ms | 413 ms |
| Stale-hold reclaim by 4 reservations vs 2 sweepers (60 rounds) | 360 calls | 216 | 144 | 0 | 4481 ms (sum) | 47 ms | 84 ms |
| Expiry sweep + late verified payment + 8 rivals for one seat (40 rounds; payer first in half the rounds) | 400 calls | 116 | 284 | 0 | 7869 ms (sum) | 122 ms | 219 ms |

Figures are from one representative run; repeat runs differ by 10-25 % (the 100-customer case measured 1060-1296 ms total). Latency is per call, measured from the
barrier release, so it includes queueing behind the seat lock: it is serialisation delay, not a per-call cost.

Verified after every scenario: no seat owned twice (primary key plus an explicit check), no seat with two active tickets, every order holds **all** of its seats or none (no partial
reservation), a failed reservation leaves no order behind, winners of overlapping groups are pairwise disjoint and hold exactly what they asked for, order numbers stay
unique under contention. Expiry/payment/rival race: in 40 rounds the payment won 4 and a rival won 36 (both branches exercised); when the payment won, every rival
lost and exactly one ticket and one outbox job exist; when a rival won, the payer got `RECONCILIATION_REQUIRED/SEAT_CONFLICT`, one `AUTO_SEAT_CONFLICT` refund request, no ticket,
no outbox job. Only `SEAT_UNAVAILABLE` was ever returned as a failure.

**Open finding (not reproduced, no code changed):** during one of the full-suite runs the older test `payment-finalization.test.ts` "lock ordering under mixed
concurrent load" failed once with `deadlock detected (40P01)`, raised inside `reserve_seats` at its stale-hold `DELETE FROM seat_allocations WHERE seat_id = any(...)`.
That statement cannot be ordered, so it locks rows in physical scan order, while `expire_stale_orders` and `cancel_pending_order` lock allocation rows in ascending `seat_id`
(a plausible, **unconfirmed** cause; `finalize_payment` has the same kind of unordered `DELETE` for foreign expired holds). It passed in 5 consecutive full-suite
runs afterwards and in about 1,950 targeted rounds with 7-21 simultaneous independent backends (descending-order owners, extra background orders), so the rate is low and
the second participant was never identified. A speculative migration was **not** added: it would change the function fingerprint and need its own gated deployment.
Candidate fix if it recurs: in `reserve_seats` and `finalize_payment`, take `SELECT ... FROM seat_allocations WHERE <same predicate> ORDER BY seat_id FOR UPDATE`
before the `DELETE`. Customer impact if it happens: that one reservation or webhook call fails with a database error and is retried (webhook) or reported (reservation); no
partial state is committed. **Owner decision (17 Dec 2026): accepted as a residual risk; the ordered-lock migration is deliberately NOT implemented.**

**Recovery check (code reading only, nothing executed, no hosted behaviour verified).** How a `40P01` is handled:

| Path | What happens | Safe to retry? |
| --- | --- | --- |
| `reserve_seats` (`reserve-seats` function) | The error text matches none of the known business codes, so the function rethrows and answers HTTP 500 `INTERNAL_ERROR` (logged as `reserve-seats-failed`). The function is one transaction: nothing is committed, no order or hold remains. | Yes. The customer sees a generic error and must press reserve again; there is no automatic retry. |
| `finalize_payment` via `stripe-webhook` | The RPC error is not a contract code, so `finalizeVerifiedPayment` throws `PaymentTransientError` and the webhook answers **503**, which makes Stripe redeliver. The whole function (including the `payment_events` row) is one transaction and rolled back, so the redelivery is processed as a first delivery. Idempotency of redeliveries is covered by the existing tests (same event id, new event id, 20 concurrent deliveries). | Yes. |
| `finalize_payment` via `reap-stripe-sessions` | Caught per session (`failed` counter, logged `stripe-reap-failed`); the attempt stays `CREATED`/`PENDING`, so the next 30 s cron run picks it up again once the order is no longer a live `PENDING` hold. | Yes. |

Net effect of a deadlock on a paid customer: the order stays `PENDING` ("processing") until Stripe redelivers or, at the latest, until the hold lapses (about 10 minutes) and the reaper settles the paid session as a late payment (honoured if the seats are still free, otherwise reconciliation with an automatic refund request). No tickets are lost or duplicated. Not verified: Stripe's actual retry schedule for 503, and the hosted logs. Operator signal to watch: `stripe-webhook-failed` and `stripe-reap-failed` log lines, and `payment_attempts` stuck in `CREATED`/`PENDING` for longer than the hold. No defect found, no code changed.

Harness change: `scripts/embedded-test-db.mjs` now starts the throw-away server with `max_connections=300` (the default 100 cannot hold 100 independent customers plus the shared test pool).

### Remaining tasks for the next session (each remote change needs the owner's explicit approval)

1. Confirm in the Stripe sandbox dashboard that the sessions of orders 00041 and 00045 show as expired.
2. T6, T7, T8, T13 are covered by **isolated simulations** (section "G6 evidence classes" below). The earlier plan to unschedule the
   hosted `reap-stripe-sessions` cron and to swap the hosted `RESEND_API_KEY` for a wrong one is **withdrawn**: it would put the
   production project's cron and secrets at risk for evidence the simulations already give. Do not do either unless the owner
   explicitly asks for a hosted E2E run later. T14 optional.
3. Test-data cleanup (needs "approved cleanup", dry run first): orders **00032-00045** from the G6/G7 testing. **PAID** (real
   tickets, sold seats, outbox rows; each needs explicit confirmation): 00032, 00033, 00034, 00036, 00042, 00043. Others are
   cancelled/expired/pending test orders. 00032 (typo e-mail) and the newer regular-address orders lack the `+tumbaotest@`
   marker, so `cleanup-test-orders.sql` will not match them: handle as explicit exceptions. Re-verify every status first.
4. Legacy demo orders (8, section 3.4): still untouched, separate approval.
5. Before go-live: Comgate adapter (provider contract, cancel/expire semantics, webhook), live keys and `STRIPE_ALLOW_LIVE_KEYS`
   decision, remove the prelaunch gate, verify the cleanup once more, then the sales sign-off in `PRODUCTION_CHECKLIST.md`.
6. Analytics launch tasks (checklist A4): GTM/GA4 configuration, GTM Preview + DebugView verification, privacy policy review,
   only then `VITE_ANALYTICS_ENABLED=true` + `VITE_GTM_ID` in Render.
7. Known open items, not caused by this work: 8 pre-existing lint errors (seven `no-explicit-any`, one unused `Icon` in
   `root-layout.tsx`); 6 Playwright tests in `purchase-flow.spec.ts` / `privacy.spec.ts` fail on the baseline too (heading
   mismatch, unresolved); documented residual race: a session created in the instant between the cancellation gate closing and
   the cancel finishing is expired by the reaper within ~30 s, a payment in that gap lands in reconciliation with an automatic refund.

### Operator tooling (outside the repo, no secrets in it)

`~/tumbao-ops-scripts/` holds the helper scripts (`g6-evidence.sh <ORDER>`, `g5-verify.sh`, `g7-db-check.sh pre|post`,
`g7-recent-orders.sh`, `g6-t12.sh`, `g2-verify.sh`, `hosted-gate-test.sh`, and the one-time `g1`, `g2a`, `g3`, `g5` scripts).
`source ~/.tumbao-secrets/db-env.sh` once per terminal asks for the pooler host, user and password (hidden, never written to disk);
`tumbao-db-forget` clears it. Reads are read-only; writes always ask for a typed confirmation.

## HANDOVER - resume directly at G1 (written 16 Dec 2026)

Scope is frozen: no new features, audits or refactors. Continue on a machine **with Docker**.
Everything local is done and committed on branch `codex`; nothing was ever written to the hosted project.

### Gate status

| Gate | What | Status |
| --- | --- | --- |
| G0 | Read-only inspection of the hosted project (Supabase MCP, read-only) | **Done, accepted** (section 0a) |
| G1 prep | Backup script, restore proof, count fingerprints, docs | **Done locally, never executed** (Docker was missing) |
| **G1** | Take the backup and prove the restore | **NEXT - you run it** (below) |
| G2a | `migration repair 20261204195600` (section 3.3) | Prepared, needs "approved G2a" |
| G2 | Apply the 4 new migrations | Not approved |
| Legacy cleanup | `supabase/ops/cleanup-legacy-demo-orders.sql` (8 owner-confirmed demo orders, section 3.4) | Prepared as dry run, needs verified G1 + explicit approval |
| G3 | Secrets (incl. optional PRELAUNCH_PASSWORD, see [PRELAUNCH_GATE.md](./PRELAUNCH_GATE.md)) | Not approved |
| G4 | Deploy all functions from the repo, incl. new prelaunch-access (also resolves "deployed code unknown") | Not approved |
| G5 | pg_net + Vault + cron for outbox worker and Stripe reaper | Not approved |
| G6 | End-to-end sandbox purchase with a real e-mail | Not approved |

Order: G1 -> (approval) G2a -> G2 **and** G4 in one window (the old deployed demo `create-payment`
breaks once G2 lands) -> G3 -> G5 -> G6 -> legacy cleanup/test cleanup -> go-live switch to Comgate.
Standing rules: no remote write, repair, deploy, secret change, cron creation or deletion without the explicit
approval of that gate; never print or paste credentials or customer data; Comgate adapter not started
(waiting for docs and credentials); the owner decided against a separate staging project and against a
persistent test/live column (backlog in PRODUCTION_CHECKLIST.md).

### Verified state of the repository (last runs)

| Check | Result |
| --- | --- |
| Database tests (`tests/database`, 7 files) | 112 passed, 1 skipped on PostgreSQL **17.12** and **15.20** (earlier runs also PG 19) |
| Unit tests | 45 passed |
| `npx tsc -b` | clean |
| `deno check` of the 4 payment functions | passes (earlier run; code unchanged except e-mail template, re-checked) |
| Production build with dummy env | passes, no project URL or Stripe key in the bundle |
| Real Stripe sandbox smoke test | passed on API version `2026-11-18.endive` |
| Lint | 8 pre-existing errors (not from this work), listed in the checklist backlog |
| **Never verified** | backup script execution, restore proof, `migration repair`, pg_net/Vault scheduling, Edge Functions actually running, real hosted-checkout payment and webhook delivery, e-mail in Gmail/Outlook/Apple Mail, QR scan |

Local test commands (any OS with Node): `npm ci`, `npm run test:db:embedded` (starts a throw-away Postgres via
`embedded-postgres`; see `scripts/embedded-test-db.mjs`), `npx vitest run tests/unit`, `npx tsc -b`.

### G1 - exact next steps (Docker machine)

1. Install Docker Desktop, clone/pull branch `codex`.
2. Get, from the Supabase dashboard (Connect -> Session pooler): host `aws-0-<region>.pooler.supabase.com`, port 5432,
   user `postgres.<project-ref>`; and the **existing** database password from your password manager (do not reset it).
3. Run the backup (below). Expect `RESULT: backup verified.` / empty `diff`.
4. Reply with only: PASS/FAIL, table counts if any differ. Do not paste the password, host credentials or the dump.
5. Then give the written approvals gate by gate (G2a, G2+G4, ...).

**Windows (PowerShell):** see [BACKUP_RESTORE.md](./BACKUP_RESTORE.md): `.\scripts\ops\Backup-RemoteDatabase.ps1 -DbHost <host> -DbUser <user>`.

**macOS (Terminal, zsh/bash)** - same procedure, same read-only behaviour, credentials only via the environment
(never on a command line, never in a URI):

```bash
cd <repo>
HOST='aws-0-<region>.pooler.supabase.com'; DBUSER='postgres.<project-ref>'
OUT="$HOME/tumbao-backups/$(date +%Y%m%d-%H%M%S)"; mkdir -p "$OUT"; chmod 700 "$OUT"   # outside the repo
read -rs -p 'Database password (hidden): ' PGPASSWORD; echo; export PGPASSWORD; export PGSSLMODE=require
docker pull postgres:17

# 1. fingerprint of the hosted data BEFORE (session forced read-only; counts and hashes only)
docker run --rm -e PGPASSWORD -e PGSSLMODE -v "$PWD/supabase/ops:/ops:ro" postgres:17 \
  psql -X -q -A -t -h "$HOST" -p 5432 -U "$DBUSER" -d postgres \
  -c 'set default_transaction_read_only = on' -f /ops/backup-counts.sql > "$OUT/counts-before.txt"

# 2. logical dump (custom format) + readable schema-only copy
docker run --rm -e PGPASSWORD -e PGSSLMODE -v "$OUT:/out" postgres:17 \
  pg_dump -h "$HOST" -p 5432 -U "$DBUSER" -d postgres --no-owner --no-privileges \
  --schema=public --schema=auth --schema=supabase_migrations -Fc --compress=6 -f /out/tumbao.dump
docker run --rm -e PGPASSWORD -e PGSSLMODE -v "$OUT:/out" postgres:17 \
  pg_dump -h "$HOST" -p 5432 -U "$DBUSER" -d postgres --no-owner --no-privileges \
  --schema=public --schema=auth --schema=supabase_migrations --schema-only -f /out/tumbao-schema.sql

# 3. fingerprint AFTER, checksum, and forget the password
docker run --rm -e PGPASSWORD -e PGSSLMODE -v "$PWD/supabase/ops:/ops:ro" postgres:17 \
  psql -X -q -A -t -h "$HOST" -p 5432 -U "$DBUSER" -d postgres \
  -c 'set default_transaction_read_only = on' -f /ops/backup-counts.sql > "$OUT/counts-after.txt"
shasum -a 256 "$OUT/tumbao.dump" | tee "$OUT/tumbao.dump.sha256"
unset PGPASSWORD PGSSLMODE
ls -l "$OUT"            # dump must be well over 10 KB

# 4. restore proof in an isolated container (no network, no published ports)
docker run -d --name tumbao-restore --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17
until docker exec tumbao-restore pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done; sleep 5
docker cp supabase/ops/restore-prelude.sql tumbao-restore:/tmp/restore-prelude.sql
docker cp supabase/ops/backup-counts.sql   tumbao-restore:/tmp/backup-counts.sql
docker cp "$OUT/tumbao.dump"               tumbao-restore:/tmp/tumbao.dump
docker exec tumbao-restore psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 -f /tmp/restore-prelude.sql
docker exec tumbao-restore pg_restore --no-owner --no-privileges -U postgres -d postgres /tmp/tumbao.dump 2> "$OUT/restore.log"; echo "pg_restore exit: $?"
grep -c 'error:' "$OUT/restore.log"      # expect 0
docker exec tumbao-restore psql -X -q -A -t -U postgres -d postgres -f /tmp/backup-counts.sql > "$OUT/counts-restored.txt"
docker rm -f tumbao-restore

# 5. verdict: all three files identical = PASS (a difference between before/after only means a customer
#    ordered during the dump: repeat in a quiet moment)
diff "$OUT/counts-before.txt" "$OUT/counts-restored.txt" && echo "RESTORE PROOF: PASS"
diff "$OUT/counts-before.txt" "$OUT/counts-after.txt"  && echo "NO WRITES DURING DUMP"
```

The dump contains customer data and ticket credentials: keep it outside the repo (`backups/` and `*.dump` are
git-ignored anyway), turn on FileVault, and never upload it. The manual macOS commands above are **untested** like the PowerShell
script; if a step misbehaves, stop and report the message (not the password).

Not covered by the dump, record separately: `cron` job `expire-stale-ticket-orders`, Auth settings, secrets,
Vault, deployed function source.
**Provider context:** Comgate is the production provider, but its adapter does not exist yet (waiting
for documentation and credentials). This runbook therefore validates the *provider-independent*
parts on the real project - reservation, finalization, tickets, outbox/e-mail, reconciliation,
cleanup, scheduling, access control - using the Stripe sandbox as the test provider. The
Stripe-specific steps (secrets, webhook, `create-payment`, reaper) are the only parts that will be
replaced when the Comgate adapter exists; the database migrations, the e-mail worker and the
cleanup/reconciliation procedures are shared. A pass here does **not** certify Comgate.

Legend: **[YOU]** only you can do it (credentials, dashboards, decisions). **[ME]** I can run it from
this repository, with the credential you hand over for that step only. **[LOCAL]** already done
here, on a throw-away local database.

Stop rules: any unexpected result in a read-only step stops the process and is reported before
anything is changed. Every change step has a way back (section 11).

## 0. What was verified before touching the project [LOCAL]

| Check | Result |
| --- | --- |
| Full migration set + all tests on **PostgreSQL 17.12** (hosted major, `config.toml`) and 15.20 | 105 database tests pass |
| Same suite on PostgreSQL 19 | passes |
| Edge Functions type-check with Deno | passes (they have **never been executed** on Supabase) |
| Real Stripe sandbox API accepts our request shape (`scripts/stripe-sandbox-smoke.ts`) | passes |
| Schema fingerprints for "migrations up to `20261204195600`" and "all migrations" | `supabase/ops/expected/` |
| Cleanup script: dry run changes nothing; commit removes only matching test orders; guards abort | tested on PG 15 and 17 |

Not verified anywhere yet: hosted Supabase specifics (`pg_cron`, `pg_net`, Vault, the `extensions`
schema), a real hosted-checkout payment, real webhook delivery, Resend delivery from this code.

## 0a. G0 findings: read-only inspection of the hosted project (2026-12-16, via MCP, read-only session)

Only SELECTs and the MCP list calls were run. No personal data was read out (counts, statuses and
technical values only).

| Area | Finding |
| --- | --- |
| Server | **PostgreSQL 17.12** (not 15: `supabase/config.toml` says `major_version = 15`; the suite passes on 15.20, 17.12 and 19) |
| Migration history | 8 of 9 original versions recorded. **`20261204195600_preserve_seat_change_hold_deadline` is missing from the history**, although its effect is present (see next row). Needs `migration repair` (G2a) before `db push`, otherwise the push would try to apply it again |
| Schema drift | **None.** The fingerprint of schema `public` (columns, constraints, indexes, enums, RLS flags, policies, function body hashes, API-role EXECUTE grants, triggers) is identical to `expected/fingerprint-baseline-before-payments.txt` (0 differences either way) |
| RLS | Enabled on all 14 public tables, no policies, no privileges for `anon`/`authenticated`: access is through `service_role` only. Advisors: INFO `rls_enabled_no_policy` (intended), WARN `events_default_sales_close` mutable search_path (pre-existing), WARN leaked-password protection off (Auth setting) |
| Extensions | `pg_cron` 1.6.4, `pgcrypto` 1.3 in schema `extensions` (needed by `generate_qr_token`), `supabase_vault` installed (no secrets stored). **`pg_net` is NOT installed** (available 0.20.4): the scheduling SQL in 7.4 needs `create extension pg_net` first, which is a remote change (G5) |
| Cron | One job `expire-stale-ticket-orders`, every 30 s, active, 2,876 successful runs in 24 h, no failures |
| Edge Functions | 11 deployed (all `verify_jwt=false`): the original customer/staff functions. None of `stripe-webhook`, `process-email-outbox`, `reap-stripe-sessions`. `create-payment` v6 is the demo version. Some were deployed from another machine, so the deployed code is not provably identical to this repository |
| Event configuration | 1 event (Galavečer Tumbao 2027, GoJa Music Hall, 29 May 2027), 791 seats (24 inactive/reserved), 5 price categories, 2 admin users (both active, 2 auth users). All untouched by the migrations |
| Pre-checks for new constraints | `payment_attempts`, `payment_events`, `refunds`, `email_outbox`, `admin_audit_log` are **all empty**: no existing row can violate any new constraint or the new unique index |
| Demo flag | `demo_fake_pay` is the current (pre-migration) version; the DEMO_FAKE_PAYMENT secret cannot be read through MCP: check it with `supabase secrets list` |

### The 8 existing PAID orders

- Created 4-5 Dec 2026, each paid **5-35 seconds after creation**, with `payment_attempts = 0`,
  `payment_events = 0`, `email_outbox = 0`, no `admin_audit_log`. That is the signature of the old
  `demo_fake_pay()` (no payment record exists for any of them). Total 28 tickets, 12 `CHECKED_IN`
  (by admin accounts, so check-in was exercised), 16 `VALID`.
- They come from **two** distinct e-mail addresses (one free-mail, one other domain), none
  containing an obvious test marker. Whether those are staff/testers or real people **cannot be
  determined from the data**: please confirm.
- Ticket credentials are in the old demo format (`TMB-` + 8 hex characters, QR token with 32 hex),
  i.e. the weaker generation the checklist already flags.
- **Migrations:** no effect. No migration reads or rewrites orders, tickets or allocations, and every
  constraint added touches only the empty tables.
- **E-mail outbox:** no effect. The outbox is empty and nothing enqueues for existing orders, so no
  e-mail will ever be sent for them.
- **Seat availability:** they hold **28 seats as SOLD** permanently (ORANGE 18, GREEN 5, BLUE 4,
  BROWN 1), 3.7 % of the 767 sellable seats, until someone decides what to do with them. The
  cleanup script will not match them (their e-mail has no `+tumbaotest` marker). They must be
  handled by an explicit decision (keep as real, or cancel/void with a refund where money really
  moved), **not** by the cleanup script.
- 11 CANCELLED and 10 EXPIRED orders also exist (no payments, no holds left: 28 allocations, all SOLD).

## 1. Facts about the repository that drive the plan

- 13 migrations. The first nine (`20260820150000` ... `20261204195600`) are the original app; the
  four new ones are `20261216100000_outbox_terminal_states`, `20261216100100_payment_finalization`,
  `20261216100200_email_outbox_worker`, `20261217100000_stripe_support`.
- **No `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, type change or data `UPDATE` in the new migrations.**
  The only `DELETE`/`UPDATE` statements are inside function bodies (release of seat holds).
- What they do change:
  - drops and re-adds `payment_attempts_provider_check` as a *wider* rule (`gopay|comgate` becomes
    a lowercase slug) - every existing value already satisfies it;
  - adds enum values `DEAD`, `CANCELLED` to `outbox_status`;
  - adds columns and two CHECK constraints to `email_outbox`; adds a partial unique index on
    `refunds`; adds table `app_flags`;
  - replaces functions with `create or replace`: `expire_stale_orders`, `cancel_pending_order`,
    `demo_fake_pay`, plus new ones. New functions are executable by `service_role` only.
- **Behaviour change you must plan for:** after migration `20261216100100`, `demo_fake_pay()` and
  demo payments raise `DEMO_PAYMENTS_DISABLED` unless `app_flags.demo_payments` is true (it is
  false and nothing sets it). The currently deployed `create-payment` is the demo version, so
  **checkout stops working between "migrations applied" and "new `create-payment` deployed"**.
  Do both in one maintenance window (sections 6-7).
- Seats, prices, events and `admin_users` are never written by any migration.
  `supabase/seed.sql` must **never** be run on this project (fixed event id, would conflict or
  duplicate); `supabase db push` does not run it.
- The initial migration contains `create extension pg_cron` and `cron.schedule(... '30 seconds' ...)`.
  If the remote migration history lacks it, a blind push would try to re-run it (see 3.3).
- All Edge Functions already have `verify_jwt = false` in `supabase/config.toml`; the new ones
  (`process-email-outbox`, `reap-stripe-sessions`, `stripe-webhook`) are added there. CORS is `*`.

## 2. Read-only inspection of the remote project

Pick one. None of them changes anything.

**Option A [YOU] - SQL editor (simplest, no tooling).** Open the project's SQL editor, paste
`supabase/ops/inspect-remote-readonly.sql` section by section, send me the results (counts and
technical values only; the script returns no e-mail addresses).

**Option B [YOU, then ME] - read-only connection.** In the dashboard open *Connect* and copy the
**Session pooler** connection string (IPv4-friendly). Put it in an environment variable in your
own shell, not in chat or in a file in the repo:
`$env:REMOTE_DATABASE_URL = "postgresql://..."`. Tell me it is set and approve **G0 (read-only
inspection)**. I will run the two scripts inside `BEGIN READ ONLY` transactions, with the
`postgres` driver already used by the tests, and print only the results. I do not read the
variable's value.

**Option C [YOU] - Supabase CLI.** `supabase login`, `supabase link --project-ref <ref>`
(writes only `supabase/.temp/` locally), then `supabase migration list` (read-only: compares
local files with `supabase_migrations.schema_migrations`). `supabase db push --dry-run` lists what
*would* be applied and applies nothing. `supabase db diff` and `supabase db dump` need Docker,
which is not available on this machine; use the SQL scripts instead.

What to look at in the output:

| Finding | Meaning / action |
| --- | --- |
| Section 2 lists versions up to `20261204195600`, exactly the first nine | Expected. Four migrations pending. |
| Section 2 is empty or missing versions but tables exist | Project was built by hand or by SQL editor. **Do not push.** Go to 3.3. |
| Section 4: events/seats/prices/admin_users counts | Record them: these are the "must not change" numbers. |
| Section 5: any query returns non-zero | A new constraint would fail and **roll that migration back** (atomic, nothing half-applied). Report it; do not apply. |
| `pgcrypto` not in schema `extensions` | `generate_qr_token()` calls `extensions.gen_random_bytes` and would fail at runtime. Report. |
| `pg_net`/`supabase_vault` not installed | Scheduling (section 8) needs another mechanism. |
| `cron.job` missing `expire-stale-ticket-orders` | Expiry is not running; report before anything else. |
| Orders in `PENDING` with live holds | Real customers or testers are mid-checkout; schedule the window around them. |

## 3. Backup and drift comparison

### 3.1 Backup before any change - gate G1 [YOU]

1. Dashboard -> *Database* -> *Backups*. Note whether daily backups or PITR exist for your plan.
   If PITR is available, note the current timestamp as your restore point.
2. Take an independent logical backup from your machine (PostgreSQL client tools **15 or newer**
   installed; use the Session pooler or direct connection string from *Connect*):

   ```powershell
   $stamp = Get-Date -Format yyyyMMdd-HHmm
   pg_dump "$env:REMOTE_DATABASE_URL" --format=custom --no-owner --no-privileges `
     --schema=public --schema=auth --schema=supabase_migrations `
     --file="tumbao-before-stripe-$stamp.dump"
   pg_dump "$env:REMOTE_DATABASE_URL" --schema-only --no-owner --schema=public `
     --file="tumbao-schema-before-$stamp.sql"
   pg_restore --list "tumbao-before-stripe-$stamp.dump" | Select-String "TABLE DATA" | Measure-Object
   ```
   `auth` is included because administrator accounts live in `auth.users` (`public.admin_users`
   references it). Store the files encrypted and outside the repository (they contain customer data
   and password hashes). Never commit them.
3. Prove it restores: restore into a **local or throw-away** PostgreSQL (never into the project)
   and compare the counts from inspection section 4. A backup that was not restored is not a backup.
4. Record the counts and the dump file names in your notes. **No change step starts without this.**

I cannot do this for you: `pg_dump`/`psql` are not installed here and the dump needs your
database password.

### 3.2 Drift comparison [ME after G0, or YOU]

`supabase/ops/schema-fingerprint.sql` prints one line per column, constraint, index, enum, RLS flag,
policy, trigger, function body hash and API-role `EXECUTE` grant in `public`.

1. Run it on the remote project (SQL editor or via G0) and save the output as `remote-before.txt`.
2. Compare with `supabase/ops/expected/fingerprint-baseline-before-payments.txt` (what migrations
   up to `20261204195600` produce on PostgreSQL 15; function hashes and grants matched the hosted PG 17 exactly).
   - Identical -> remote matches the first nine migrations; no drift.
   - Differences -> each line is either drift (somebody changed the project by hand), or a
     difference because a function was edited in the dashboard. **Report every difference; do not
     continue** until each one is explained and either adopted into a new migration or accepted.
   - Function `md5` lines differing only because the hosted server rewrote formatting are possible;
     I will show the actual definitions side by side before drawing a conclusion.

### 3.3 Migration history out of sync [YOU decide, ME prepare]

If the schema matches the baseline but `schema_migrations` is missing versions, the history table
must be corrected first. That is a write to `supabase_migrations` (no application table), so it needs
explicit approval (**G2a**). **Prepared, NOT executed.**

Known case (G0): `20261204195600` (`preserve_seat_change_hold_deadline`) is missing although its
effect is present (fingerprint identical to baseline).

Preconditions (all must hold right before running):

1. G1 done: backup script ended with `RESULT: backup verified.`
2. Re-run `supabase/ops/inspect-remote-readonly.sql` and `schema-fingerprint.sql` the same day: schema still equals the baseline, history still lacks exactly that one version.
3. Written approval "approved G2a".

Command (PowerShell, from the repo; `supabase login` and `supabase link --project-ref <ref>` first - linking
asks for the DB password interactively, never put it on the command line):

```powershell
supabase migration repair 20261204195600 --status applied
```

Check `supabase migration repair --help` first; flag names are CLI-version dependent. The command only
inserts a row into `supabase_migrations.schema_migrations`; it runs no migration SQL.

SQL fallback (SQL editor, only if the CLI cannot connect):

```sql
insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261204195600', 'preserve_seat_change_hold_deadline', array[]::text[]);
```

Post-checks: `supabase migration list` shows 9 matching local/remote rows;
`supabase db push --dry-run` lists **exactly** the four new files
(`20261216100000_outbox_terminal_states`, `20261216100100_payment_finalization`,
`20261216100200_email_outbox_worker`, `20261217100000_stripe_support`). Anything else: stop.

Rollback: `delete from supabase_migrations.schema_migrations where version = '20261204195600';`
(or `supabase migration repair 20261204195600 --status reverted`).

### 3.4 Legacy PAID orders - confirmed internal demo tests [cleanup needs G1 + approval]

**Owner confirmation (recorded):** all eight legacy PAID orders (`TUM-2026-00006`, `-00010`, `-00016`,
`-00018`, `-00025`, `-00026`, `-00027`, `-00028`) are the owner's own internal demo purchases: no real
customers, no real payments, no refunds due. They hold 28 tickets (12 CHECKED_IN) and 28 SOLD seats.

Cleanup script: `supabase/ops/cleanup-legacy-demo-orders.sql` (**prepared, NOT executed**).

- Dry run by default (ends with `ROLLBACK`); targets only those eight order numbers.
- Aborts unless: exactly 8 orders, all PAID; 28 tickets, 12 CHECKED_IN, none VOID; 28 SOLD allocations
  (no HELD); 28 `order_seats`; and **no** payment attempts, payment events, refunds or refund links
  (any of them would mean a provider was involved).
- Deletes children first (refund links, refunds, payment events, e-mail outbox, tickets), then the orders;
  the cascade removes `order_seats` and `seat_allocations`, so the 28 seats become AVAILABLE.
- Verifies afterwards, and raises (so it cannot commit a wrong result) unless: events, price categories,
  seat definitions, admin users, all other orders/tickets/allocations are byte-identical (hashes), HELD
  allocations unchanged, the freed seats have no allocation, audit log untouched, and `order_seq` unchanged
  (next order number is **not** reset).
- Tests: `tests/database/ops-scripts.test.ts` ("legacy demo order cleanup script"): dry run no-op, commit
  result and inventory, six abort cases, typo case.

Execution steps (only after "G1 verified" **and** a separate explicit "approved legacy cleanup"):
1. Re-run the script as shipped in the SQL editor; read the counts (8 / 28 / 12 / 28) and the result row (no error).
2. Change the last line `rollback;` to `commit;`, run once, keep the output.
3. Expect afterwards: `seats_released = 28`, 28 fewer SOLD allocations.

The older private inspection script (`inspect-legacy-paid-orders.sql`) is no longer needed for the decision.
## 4. Destructive operations and compatibility - summary of findings

| Item | Verdict |
| --- | --- |
| Data loss from migrations | None found: no drops of tables/columns, no truncate, no row rewrites. |
| Existing rows vs new constraints | Checked by inspection section 5 before applying. Local reasoning: `payment_attempts.provider` values (`gopay`, `comgate`) satisfy the new slug rule. `email_outbox` constraints only reject `PROCESSING`/`SENT`-without-timestamp rows, which the old code never produced. Confirm with section 5. |
| Enum `ADD VALUE` | Each in its own file, so the new labels are used only after commit. |
| PostgreSQL 17 (hosted) | Full suite passes on 17.12, 15.20 and 19; fingerprints produced on 15.20 matched the hosted 17.12 schema. |
| Locks during apply | `ALTER TABLE email_outbox` and the constraint changes take short `ACCESS EXCLUSIVE` locks; tables are tiny. Apply when nobody is mid-checkout. |
| Behaviour change | Demo payments off by default, see section 1. |
| Privileges | New functions have `EXECUTE` revoked from `public`, `anon`, `authenticated`. The fingerprint after apply must match `fingerprint-after-all-migrations.txt` exactly. |
| Not covered | Hosted-only objects (`cron`, `vault`, `net`, `supabase_migrations`) and the Supabase-managed roles' default privileges differ from a plain server. |

## 5. Restricting public access during pre-launch testing [YOU]

Edge Functions are public URLs by design and CORS is `*`; the protection is the access-token model
plus the fact that nobody knows the storefront URL. For controlled testing:

1. Host the test frontend on a URL behind access control (host-level password or SSO protection,
   IP allow-list) and do not link it anywhere.
2. Use a Stripe **sandbox** key only: no real money can move even if someone finds the URL.
   `STRIPE_ALLOW_LIVE_KEYS` stays unset, and the code refuses an `sk_live_` key without it.
3. Test purchases do hold real seats for up to 10 minutes and can mark them sold until cleanup.
   Test in a quiet window and pick seats nobody will look for (for example, last row), and run the
   cleanup (section 10) immediately afterwards.
4. Decision for you: `events.sales_open_at` already allows sales. Changing the event is a data
   change and is **not** part of this plan; host-level protection is the control.

## 6. Secrets - gate G3 [YOU set, ME verify names]

Exact names used by the code (`Deno.env.get`):

| Secret | Required | Value / rule |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | yes | Sandbox `sk_test_...` or restricted `rk_test_...` (Checkout Sessions: write; read) |
| `STRIPE_WEBHOOK_SECRET` | yes | `whsec_...` of the endpoint in section 7; comma-separate two values during rotation |
| `APP_BASE_URL` | yes | Test storefront origin, `https://...`, no trailing slash (or `http://localhost:PORT` for local) |
| `OUTBOX_WORKER_SECRET` | yes | 32+ random characters; used by both workers |
| `RESEND_API_KEY` | yes | Already configured per your note - check the exact name below |
| `MAIL_FROM` | yes | Sender on the verified Resend domain, e.g. `Tumbao <tickets@your-domain>` |
| `STRIPE_API_VERSION` | no | Default `2026-11-18.endive`, the version the request shape was tested on |
| `STRIPE_ALLOW_LIVE_KEYS` | **never set now** | Only for the real launch, deliberately |
| `DEMO_FAKE_PAYMENT` | **must be unset** | If `true` together with Stripe, `create-payment` answers 503 |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | automatic | Injected by the platform |

1. `supabase secrets list --project-ref <ref>` shows names and digests, never values. Check whether
   `RESEND_API_KEY`, `MAIL_FROM` already exist under exactly these names, and that
   `DEMO_FAKE_PAYMENT` is present or not. Send me the list of names.
2. Generate the worker secret with a cryptographic generator (not `Get-Random`) and never paste it into chat:
   ```powershell
   $b = New-Object byte[] 36; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
   ```
3. Set them (your shell, values typed there, not pasted into chat or files):
   ```powershell
   supabase secrets set --project-ref <ref> STRIPE_SECRET_KEY=sk_test_... APP_BASE_URL=https://<test-site> `
     OUTBOX_WORKER_SECRET=<generated> MAIL_FROM="Tumbao <tickets@your-domain>"
   supabase secrets set --project-ref <ref> RESEND_API_KEY=re_...      # only if not already present
   supabase secrets unset --project-ref <ref> DEMO_FAKE_PAYMENT        # only if present
   ```
   `STRIPE_WEBHOOK_SECRET` is set in step 7.3 because it does not exist yet.
4. The keys in `.env.local` are used by local scripts only. Edge Functions never read that file, and
   its Stripe variable names contain spaces (`STRIPE SECRET KEY`) - rename them if a tool must load it.

## 7. Deployment sequence

Gates: **G2** apply the four migrations; **G4** deploy functions; **G5** schedule workers;
**G6** begin testing. Do not start G2 until G1 is done and section 2/3 findings are accepted.

### 7.1 Migrations - G2

1. [YOU] Announce a short window; confirm no real order is `PENDING` (inspection section 4).
2. [YOU/ME on approval] `supabase db push --dry-run --project-ref <ref>` must list exactly:
   `20261216100000`, `20261216100100`, `20261216100200`, `20261217100000`, in that order. If it lists
   anything else, stop.
3. [YOU/ME on approval] `supabase db push --project-ref <ref>`. Each file runs in its own
   transaction; a failure leaves that file unapplied and the earlier ones applied. Do **not** pass
   `--include-seed`. Never `db reset`.
4. [ME or YOU] Verify:
   - fingerprint of the remote == `supabase/ops/expected/fingerprint-after-all-migrations.txt`;
   - inspection section 4 counts for events/price_categories/seats/admin_users identical to the
     numbers you recorded in 3.1;
   - `select enabled from public.app_flags where name = 'demo_payments'` (or `demo_payments_enabled()`) is false;
   - `cron.job` still contains `expire-stale-ticket-orders`.

### 7.2 Edge Functions - G4

[YOU, or ME on approval] Order matters: the workers and webhook first (no customer traffic), the
customer-facing function last.

```powershell
supabase functions deploy process-email-outbox  --project-ref <ref>
supabase functions deploy reap-stripe-sessions   --project-ref <ref>
supabase functions deploy stripe-webhook         --project-ref <ref>
supabase functions deploy create-payment         --project-ref <ref>
```
JWT verification: `supabase/config.toml` sets `verify_jwt = false` for each of these, and the CLI
reads it; pass `--no-verify-jwt` as well if you want the command to be explicit. This is correct
because none of them can use a Supabase user JWT:

| Function | Caller | Authentication |
| --- | --- | --- |
| `stripe-webhook` | Stripe | `Stripe-Signature` HMAC over the raw body; 503 if `STRIPE_WEBHOOK_SECRET` is unset |
| `process-email-outbox`, `reap-stripe-sessions` | `pg_cron` | `x-outbox-worker-secret` header compared in constant time with `OUTBOX_WORKER_SECRET` (min 32 chars); 401 otherwise |
| `create-payment` | browser | order id + order access token (hashed), same model as the other customer functions |

Redeploy-only-what-changed: other existing functions are unchanged by this work. Checking a deploy
took effect: `supabase functions list --project-ref <ref>`.

### 7.3 Stripe sandbox webhook [YOU]

1. Stripe Dashboard, **sandbox mode** -> Developers -> Webhooks -> *Add endpoint*.
2. Endpoint URL: `https://<project-ref>.supabase.co/functions/v1/stripe-webhook`
3. Events (exactly these four): `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed`, `checkout.session.expired`.
4. Copy the *Signing secret* (`whsec_...`) and run
   `supabase secrets set --project-ref <ref> STRIPE_WEBHOOK_SECRET=whsec_...`. Until this is set the
   function answers 503 and Stripe redelivers, which is safe.
5. Check: Dashboard -> the endpoint -> *Send test webhook* is not useful (it sends a synthetic object
   we ignore); use the real test in section 9 (T1) and read the endpoint's delivery log (expect 200).
6. Local alternative, no deployed endpoint needed: `stripe listen --forward-to <url>` prints a
   temporary `whsec_...` for that listener.

### 7.4 Schedule the workers - G5 [YOU run SQL, I wrote it]

The scheduler is `pg_cron`, already used by this project. `pg_cron` calls the functions through `pg_net`,
with the secret read from Vault at call time so it is not stored in the job text. Confirm in
inspection section 1 that `pg_net` and `supabase_vault` exist. Run in the SQL editor:

```sql
-- once; paste the same value you set as OUTBOX_WORKER_SECRET
select vault.create_secret('<OUTBOX_WORKER_SECRET value>', 'outbox_worker_secret');

select cron.schedule('process-email-outbox', '30 seconds', $$
  select net.http_post(
    url := 'https://<project-ref>.supabase.co/functions/v1/process-email-outbox',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-outbox-worker-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'outbox_worker_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 20000) $$);

select cron.schedule('reap-stripe-sessions', '30 seconds', $$
  select net.http_post(
    url := 'https://<project-ref>.supabase.co/functions/v1/reap-stripe-sessions',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-outbox-worker-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'outbox_worker_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 20000) $$);
```
Notes: the `'30 seconds'` syntax is already used by this project's expiry job. The secret sits only in
Vault and in the function's own secrets. Check it works with
`select * from cron.job_run_details order by start_time desc limit 10;` and the function logs
(*Edge Functions -> Logs*): expect `stripe-reap-finished` and a worker batch summary.
Switch off any time: `select cron.unschedule('process-email-outbox'); select cron.unschedule('reap-stripe-sessions');`.
Rotation: `supabase secrets set OUTBOX_WORKER_SECRET=<new>` and update the Vault secret in the same step.
This SQL has not been run on a hosted project yet; the first run is a real check.

### 7.5 Frontend [YOU]

Build for the test site with the project's **API** URL and **anon** key and with test mode off:

```powershell
$env:VITE_SUPABASE_URL = "https://<project-ref>.supabase.co"
$env:VITE_SUPABASE_ANON_KEY = "<anon key>"
$env:VITE_TEST_MODE = "false"
$env:VITE_DEMO_PAYMENT = "false"
npm run build
```
Process variables override `.env.local` (which has `VITE_TEST_MODE=true` and would make the build
refuse). Never put the service-role key or any Stripe key in a `VITE_` variable. Deploy `dist/` to the
protected host from section 5. Set `APP_BASE_URL` (section 6) to that origin. Check also that the
project's Auth *Site URL* / redirect list (used by the admin login) includes that origin - this is a
remote configuration change, so I only tell you what to look at; I do not change it.
A build with dummy variables was verified here and the bundle contains no project URL or Stripe key.

## 8. Test identity and isolation

- Use one mailbox you control with plus tagging for **every** test purchase:
  `you+tumbaotest@your-domain`. The cleanup script identifies test orders only by this marker.
- Write down the UTC time the test session starts; the cleanup script needs it.
- Use Stripe **sandbox** cards. Test e-mails go to your mailbox through the real Resend account.
- Test seats: choose a small fixed set (for example the last row) and note their ids.

## 9. End-to-end test matrix - gate G6

Run in order. "DB evidence" queries are read-only; replace `<order>` with the order number.

```sql
-- generic evidence
select o.order_number, o.status, o.paid_at, (select count(*) from public.tickets t where t.order_id=o.id) tickets
  from public.orders o where o.customer_email ilike '%+tumbaotest@%' order by o.created_at desc limit 20;
select a.status, a.provider, a.provider_ref, a.failure_code from public.payment_attempts a
  join public.orders o on o.id=a.order_id where o.order_number = '<order>' order by a.created_at;
select status, attempts, last_error, sent_at from public.email_outbox e join public.orders o on o.id=e.order_id where o.order_number='<order>';
select action, entity_id, created_at from public.admin_audit_log order by id desc limit 20;
```

| # | Scenario | Steps | Expected | Notes |
| --- | --- | --- | --- | --- |
| T0 | Preconditions | Secrets listed, functions deployed, webhook created, `app_flags.demo_payments` false, cron jobs present | `create-payment` answers 503 `PAYMENT_NOT_CONFIGURED` only if Stripe is unset; otherwise redirect | |
| T1 | Happy path | Reserve 2 test seats, enter test e-mail, pay with `4242 4242 4242 4242` | Redirect to Stripe; after paying, `/objednavka/<id>` shows "Probíhá zpracování" then tickets; order `PAID`, 2 tickets, attempt `PAID`, outbox `PENDING` then `SENT`; Stripe endpoint log 200; e-mail arrives with QR codes; ticket codes in mail equal DB | The return from Stripe alone must not mark paid: check the order is still `PENDING` if the webhook is delayed |
| T2 | Redelivery | Dashboard -> webhook endpoint -> resend the `checkout.session.completed` event | 200; no second ticket set; no second e-mail; no refund row | |
| T3 | Declined card | New order, `4000 0000 0000 0002` | Stripe shows decline; order stays `PENDING`; retry with `4242...` on the same session succeeds | |
| T4 | 3-D Secure | `4000 0025 0000 3155`, authenticate | As T1 | |
| T5 | Abandon | Open Stripe page, close it, wait > 10 min + 1 reaper cycle | Order `EXPIRED`, seats free; Stripe session status `expired`; attempt `CANCELLED` (`SESSION_EXPIRED`) | |
| T6 | Late payment, seats free | Disable the reaper (`cron.unschedule('reap-stripe-sessions')`), open Stripe page, wait > 10 min, pay | `PAID`, `late` recorded in audit; tickets issued; e-mail sent. Re-schedule the reaper afterwards | **Superseded**: covered by the isolated simulation (see "G6 evidence classes"); do not disable the hosted cron for this. Hosted run only on explicit owner request |
| T7 | Late payment, seats taken | As T6, but before paying reserve the same seats in another browser (different session) | Payment lands in `RECONCILIATION_REQUIRED` / reason `SEAT_CONFLICT`; **no tickets**; order page shows "Platbu jsme přijali a ověřujeme ji"; a `REQUESTED` refund row `AUTO_SEAT_CONFLICT`; other customer's hold untouched | Then perform the refund procedure (section 10). **Superseded** by the isolated simulation; hosted run only on explicit owner request |
| T8 | Cancelled order | Reserve, start payment, cancel the order in the UI, pay in the open Stripe tab **before** the reaper runs (disable the reaper first) | `RECONCILIATION_REQUIRED` / `ORDER_CANCELLED`, order stays `CANCELLED`, no tickets, refund requested | **Superseded**: simulated (real Stripe cannot produce it after our cancel). Do not disable the hosted cron for this |
| T9 | Hold nearly over | Start payment when under 2 minutes of hold remain | Error `HOLD_EXPIRING`, no Stripe session created | |
| T10 | Bad signature | `curl -X POST <webhook url> -H "stripe-signature: t=1,v1=00" -d "{}"` | 400, no database change | Safe: no valid event |
| T11 | Worker auth | POST to `process-email-outbox` and `reap-stripe-sessions` without header, then with a wrong value | 401 both times | Never print the real secret |
| T12 | Demo isolation | As `anon` key, call RPC `demo_fake_pay`; `select public.demo_payments_enabled()` | permission denied / false | |
| T13 | Mail retry | Temporarily set a wrong `RESEND_API_KEY`, pay (T1), watch outbox `FAILED` with growing `attempts`, restore key | Outbox becomes `SENT`; the mail contains the **same** ticket codes as the first state; `tickets` rows unchanged | **Superseded**: simulated; do not change the hosted `RESEND_API_KEY` for this |
| T14 | Admin check-in (if staff accounts exist) | Scan/enter a test ticket | Becomes `CHECKED_IN`; second scan rejected | Optional |
| T15 | Amount/currency mismatch | Cannot be produced through Stripe Checkout | Covered by automated tests (`stripe-flow.test.ts`) only | State this limitation in your sign-off |
| T16 | Cleanup | Section 10.3 | Test orders gone; counts of events/seats/prices/admins identical to 3.1 | |

Pass criteria: every row behaves as expected, the Stripe endpoint log shows only 200 (except T10),
and `email_outbox_health()` shows no `dead` and no `stuck_processing`.

## 10. Reconciliation, refunds and cleanup

### 10.1 What needs a human

Nothing refunds automatically. Check at least daily during testing and launch week:

```sql
select r.id, r.order_id, o.order_number, r.reason, r.amount_minor, r.currency, r.status, r.created_at
  from public.refunds r join public.orders o on o.id = r.order_id
 where r.status = 'REQUESTED' order by r.created_at;
select order_number, status, customer_email, created_at from public.orders where status = 'RECONCILIATION_REQUIRED';
select action, entity_id, metadata, created_at from public.admin_audit_log
 where action in ('PAYMENT_ANOMALY','PAYMENT_RECONCILIATION_REQUIRED','PAYMENT_DUPLICATE_DETECTED','PAYMENT_NOTIFICATION_INCONSISTENT')
 order by id desc limit 50;
select public.email_outbox_health();
```

### 10.2 Minimal refund procedure (manual, one order at a time) [YOU]

1. Pick a `REQUESTED` row. `reason` says why: `AUTO_AMOUNT_MISMATCH`, `AUTO_CURRENCY_MISMATCH`,
   `AUTO_SEAT_CONFLICT`, `AUTO_SEAT_NOT_SELLABLE`, `AUTO_ORDER_CANCELLED`, `AUTO_DUPLICATE_PAYMENT`, ...
2. Find the payment: the Checkout Session id is `payment_attempts.provider_ref` (`cs_...`); in the
   Stripe Dashboard search it, open the payment and **refund it in full** (for `AUTO_DUPLICATE_PAYMENT`
   refund the *duplicate* attempt's payment, not the one that produced tickets).
3. Record it (SQL editor, replace the ids; this is the only manual write procedure):
   ```sql
   update public.refunds set status = 'SUCCEEDED', completed_at = now(), provider_ref = '<re_...>', updated_at = now()
    where id = '<refund id>' and status = 'REQUESTED';
   insert into public.admin_audit_log (action, entity_type, entity_id, metadata)
   values ('REFUND_COMPLETED_MANUALLY', 'refund', '<refund id>', jsonb_build_object('stripe_refund', '<re_...>', 'by', '<your name>'));
   ```
4. E-mail the customer yourself (order number, refund amount, 5-10 days to appear on the card).
   The order stays in its status (`RECONCILIATION_REQUIRED` or `CANCELLED`); it holds no seats and
   issues no tickets. If the customer instead wants the seats and they are still free, do **not**
   hand-edit orders: ask for a new purchase and refund the old payment.
5. Refunds started in the Stripe Dashboard without step 3 leave `REQUESTED` rows behind - always do step 3.
6. Not covered: partial refunds, refunds of issued tickets (voiding tickets and releasing seats is
   a separate, unimplemented procedure).

### 10.3 Cleaning up test data

1. [YOU] Confirm the Stripe side needs nothing: sandbox objects are harmless and stay in the sandbox.
2. [YOU/ME on approval] Open `supabase/ops/cleanup-test-orders.sql`, set the e-mail pattern and the
   UTC start time. **Run it as shipped**: it ends with `ROLLBACK`, so it only reports what it
   *would* delete. Read the counts. The script aborts instead of deleting if nothing matches, more than
   100 orders match, or any payment was made in Stripe live mode.
3. Change the last line to `COMMIT;` and run it again.
4. Verify with the final select (orders left = 0, events/price_categories/seats/admin_users identical to 3.1).
   Seat allocations are removed with the orders, so the seats are sellable again.
5. Not deleted on purpose: `admin_audit_log` (evidence), the Stripe sandbox data, e-mails already sent.
   Never run the script with a pattern broader than your test marker.

## 11. Rollback and kill switches

| Situation | Action |
| --- | --- |
| Stop taking payments immediately | `supabase secrets unset STRIPE_SECRET_KEY` -> `create-payment` answers 503 |
| Stop workers | `select cron.unschedule('process-email-outbox'); select cron.unschedule('reap-stripe-sessions');` |
| Stop webhook traffic | Disable the endpoint in the Stripe dashboard (Stripe retries for up to 3 days when re-enabled) |
| Bad function code | Redeploy the previous revision from git: `git checkout <sha> -- supabase/functions` then deploy |
| Migration failed | That file rolled back by itself; nothing to undo. Report the error |
| Migrations applied but wrong | Prefer a forward fix migration. Full restore from the G1 backup loses everything written after the backup (orders, payments) - only with your explicit decision |
| Test left real seats held | They expire in 10 minutes by themselves; sold test seats need section 10.3 |

## 12. Gates and who does what - summary

| Gate | Action | Needs from you |
| --- | --- | --- |
| G0 | Read-only inspection and fingerprint of the remote | Option A results, or `REMOTE_DATABASE_URL` set in your shell + "approved G0" |
| G1 | Backup + restore proof | You run it; confirm done |
| G2 | Apply the four migrations (+ `migration repair` only if 3.3 applies) | Explicit "approved G2" after reviewing findings |
| G3 | Secrets | You set them; I check names only |
| G4 | Deploy four functions | Explicit "approved G4" (you may run the commands yourself) |
| G5 | Create cron jobs | You run the SQL (contains the secret) |
| G6 | Test session and cleanup | You, with me watching evidence queries; cleanup needs "approved cleanup" |

Until a gate is approved I execute nothing against the project and I make no remote connection.
