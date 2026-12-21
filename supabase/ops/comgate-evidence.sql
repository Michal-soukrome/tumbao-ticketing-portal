-- READ-ONLY evidence for the latest Comgate order (test or live provider slug). SELECTs only, no personal
-- data (no names, e-mail addresses or access tokens). Run in the Supabase SQL editor, or:
--   PGOPTIONS="-c default_transaction_read_only=on" psql "$DATABASE_URL" -X -f comgate-evidence.sql
-- To inspect a specific order instead, replace the `latest` CTE body with:  select 'ORDER_NUMBER'::text as order_number
BEGIN TRANSACTION READ ONLY;

-- 0. Which order is being inspected.
with latest as (
  select o.id, o.order_number from public.payment_attempts a join public.orders o on o.id = a.order_id
   where a.provider in ('comgate', 'comgate_test') order by a.created_at desc limit 1)
select o.order_number, o.status as order_status, o.currency, o.created_at, o.expires_at
  from public.orders o join latest l on l.id = o.id;

-- 1. Payment attempts for that order. Expect: provider comgate_test while in test mode, status PAID, provider_ref = Comgate transId.
select a.provider, a.status, a.amount_minor, a.currency, a.provider_ref, a.created_at
  from public.payment_attempts a
 where a.order_id = (select o.id from public.payment_attempts x join public.orders o on o.id = x.order_id
                      where x.provider in ('comgate', 'comgate_test') order by x.created_at desc limit 1)
 order by a.created_at;
[
  {
    "provider": "comgate_test",
    "status": "FAILED",
    "amount_minor": 65000,
    "currency": "CZK",
    "provider_ref": null,
    "created_at": "2026-12-21 18:02:08.283412+00"
  },
  {
    "provider": "comgate_test",
    "status": "CANCELLED",
    "amount_minor": 65000,
    "currency": "CZK",
    "provider_ref": "0MDI-41WD-F1X4",
    "created_at": "2026-12-21 18:04:18.488784+00"
  },
  {
    "provider": "comgate_test",
    "status": "PAID",
    "amount_minor": 65000,
    "currency": "CZK",
    "provider_ref": "0P16-CWAC-M1DJ",
    "created_at": "2026-12-21 18:07:24.724488+00"
  }
]
-- 2. Payment events. Expect exactly one '<transId>:PAID' event, metadata.provider.livemode = false, test = true.
select e.provider, e.provider_event_id, e.payment_attempt_id, e.metadata
  from public.payment_events e
 where e.payment_attempt_id in (select a.id from public.payment_attempts a
        where a.order_id = (select o.id from public.payment_attempts x join public.orders o on o.id = x.order_id
                             where x.provider in ('comgate', 'comgate_test') order by x.created_at desc limit 1));
[
  {
    "provider": "comgate_test",
    "provider_event_id": "0P16-CWAC-M1DJ:PAID",
    "payment_attempt_id": "e10857c0-d8ea-4b16-a7b8-5f7dbdfd676b",
    "metadata": {
      "reason": null,
      "outcome": "FINALIZED",
      "provider": {
        "test": true,
        "method": "BANK_CZ_OTHER",
        "livemode": false
      },
      "provider_ref": "0P16-CWAC-M1DJ",
      "verified_currency": "CZK",
      "verified_amount_minor": 65000
    }
  }
]
-- 3. Seat allocations. Expect one SOLD row per seat of the order, none HELD/RELEASED left over.
select s.status, count(*) as seats
  from public.seat_allocations s
 where s.order_id = (select o.id from public.payment_attempts x join public.orders o on o.id = x.order_id
                      where x.provider in ('comgate', 'comgate_test') order by x.created_at desc limit 1)
 group by 1;
[
  {
    "status": "SOLD",
    "seats": 1
  }
]
-- 4. Tickets. Expect VALID tickets = number of seats, unique codes.
select t.status, count(*) as tickets, count(distinct t.ticket_code) as distinct_codes
  from public.tickets t
 where t.order_id = (select o.id from public.payment_attempts x join public.orders o on o.id = x.order_id
                      where x.provider in ('comgate', 'comgate_test') order by x.created_at desc limit 1)
 group by 1;
[
  {
    "status": "VALID",
    "tickets": 1,
    "distinct_codes": 1
  }
]
-- 5. E-mail outbox for the order. Expect exactly one confirmation job, SENT, attempts 1, no last_error.
select b.kind, b.status, b.attempts, b.last_error, b.created_at, b.sent_at
  from public.email_outbox b
 where b.order_id = (select o.id from public.payment_attempts x join public.orders o on o.id = x.order_id
                      where x.provider in ('comgate', 'comgate_test') order by x.created_at desc limit 1);
[
  {
    "kind": "order_confirmation",
    "status": "SENT",
    "attempts": 1,
    "last_error": null,
    "created_at": "2026-12-21 18:10:34.346135+00",
    "sent_at": "2026-12-21 18:10:41.892726+00"
  }
]
-- 6. Refund requests for the order. Expect none for a clean paid order.
select r.provider, r.status, r.amount_minor, r.currency, r.reason, r.created_at
  from public.refunds r
 where r.order_id = (select o.id from public.payment_attempts x join public.orders o on o.id = x.order_id
                      where x.provider in ('comgate', 'comgate_test') order by x.created_at desc limit 1);
success
-- 7. Outbox health, project-wide. Expect no dead and no stuck jobs.
select * from public.email_outbox_health();
[
  {
    "email_outbox_health": {
      "dead": 0,
      "overdue": 0,
      "stuck_processing": 0,
      "oldest_unsent_age_seconds": null
    }
  }
]
-- 8. Anomalies recorded in the audit log for Comgate in the last day (TEST_LIVE_MISMATCH, UNEXPECTED_PREAUTH, ...). Expect none.
select a.action, a.entity_id, a.metadata, a.created_at
  from public.admin_audit_log a
 where a.created_at > now() - interval '1 day' and a.action = 'PAYMENT_ANOMALY'
 order by a.created_at desc;
 success
ROLLBACK;