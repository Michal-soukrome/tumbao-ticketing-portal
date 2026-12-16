-- READ-ONLY inspection of an existing project BEFORE any migration. SELECT statements only; no
-- personal data is returned (counts and technical values only, no e-mail addresses).
-- Run in the Supabase SQL editor, or with a read-only session:
--   PGOPTIONS="-c default_transaction_read_only=on" psql "$DATABASE_URL" -X -f inspect-remote-readonly.sql
-- Each section is independent; a failing section (for example a table that does not exist yet) is itself a finding.
BEGIN TRANSACTION READ ONLY;
-- 1. Server and extensions (pg_cron >= 1.5 is needed for the existing '30 seconds' schedule).
select version() as postgres_version;
select extname, extversion, extnamespace::regnamespace as schema from pg_extension order by extname;
select name, default_version, installed_version from pg_available_extensions where name in ('pg_net', 'supabase_vault', 'pg_cron', 'pgcrypto');

-- 2. Which local migrations does the project believe it has applied?
select version, name from supabase_migrations.schema_migrations order by version;

-- 3. Tables that exist and how big they are (estimates, no table scans).
select c.relname as table_name, c.reltuples::bigint as approx_rows, c.relrowsecurity as rls
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1;

-- 4. Exact counts of what must be preserved and what proves the project is in use.
select 'events' as what, count(*) from public.events
union all select 'price_categories', count(*) from public.price_categories
union all select 'seats', count(*) from public.seats
union all select 'seats_active', count(*) from public.seats where is_active
union all select 'admin_users', count(*) from public.admin_users
union all select 'admin_users_active', count(*) from public.admin_users where is_active
union all select 'orders', count(*) from public.orders
union all select 'tickets', count(*) from public.tickets
union all select 'payment_attempts', count(*) from public.payment_attempts
union all select 'payment_events', count(*) from public.payment_events
union all select 'refunds', count(*) from public.refunds
union all select 'email_outbox', count(*) from public.email_outbox
union all select 'seat_allocations', count(*) from public.seat_allocations;

select status, count(*) from public.orders group by 1 order by 1;
select status, count(*) from public.seat_allocations group by 1 order by 1;
select status, count(*) from public.email_outbox group by 1 order by 1;
select provider, status, count(*) from public.payment_attempts group by 1, 2 order by 1, 2;

-- 5. Pre-checks for constraints the new migrations add. Every query below must return 0 rows/0.
--    (A violation would make that migration fail and roll back; nothing would be half-applied.)
select count(*) as attempts_with_provider_not_matching_new_slug_rule
  from public.payment_attempts where provider !~ '^[a-z][a-z0-9_]{1,31}$';
select count(*) as outbox_processing_rows_would_violate_lease_constraint
  from public.email_outbox where status::text = 'PROCESSING';
select count(*) as outbox_sent_without_timestamp
  from public.email_outbox where status::text = 'SENT' and sent_at is null;
select count(*) as auto_refund_duplicates_per_attempt from (
  select payment_attempt_id from public.refunds
   where requested_by is null and reason like 'AUTO\_%' group by 1 having count(*) > 1) d;

-- 6. Behaviour the migrations change that the live app may depend on.
select p.oid::regprocedure as function_signature, md5(pg_get_functiondef(p.oid)) as definition_md5
  from pg_proc p where p.pronamespace = 'public'::regnamespace
   and p.proname in ('demo_fake_pay', 'expire_stale_orders', 'cancel_pending_order', 'reserve_seats') order by 1;
select jobid, jobname, schedule, active, command from cron.job order by jobid;

-- 7. Seeded-looking configuration, for a human to confirm it is the real event (names/dates/prices only).
select id, name, event_date, venue, sales_open_at, sales_close_at from public.events order by event_date;
select event_id, name, price_minor, currency from public.price_categories order by event_id, sort_order;
select role, is_active, count(*) from public.admin_users group by 1, 2 order by 1, 2;

-- 8. Anything that looks like leftover test data (counts only).
select count(*) filter (where status = 'PAID') as paid_orders,
       count(*) filter (where status = 'PENDING') as pending_orders,
       min(created_at) as oldest_order, max(created_at) as newest_order
  from public.orders;
ROLLBACK;