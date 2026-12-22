-- PILOT REFUND RECONCILIATION: record the 4 requested Comgate refunds, void their tickets, release exactly their seats. ONE transaction.
-- Gate: pilot-refund-preview.sql with "ready_to_refund": true + refund requested for each payment in Comgate + explicit approval.
-- Refunds are recorded as PENDING (non-terminal); mark them SUCCEEDED later, once Comgate confirms completion.
-- As shipped it ends with ROLLBACK (dry run that prints the same final JSON). To execute change the last line to COMMIT.
--   psql "$DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -f pilot-refund-reconcile.sql
--
-- Writes ONLY: 4 refunds (PENDING = requested in Comgate, awaiting completion; 2000 minor units total) + 4 refund_tickets, 4 tickets -> VOID, 4 seat_allocations deleted, 4 audit rows.
-- Never touches: orders, order_seats, payment_attempts, payment_events (financial history stays as it was; hash-verified below),
-- email_outbox, seats, price_categories, any other ticket / allocation / order. Pilot seats are identified by the immutable
-- order_seats snapshot (BROWN @ 500), so regular 35000 purchases can never be matched.
begin;

lock table public.tickets, public.seat_allocations, public.refunds in share row exclusive mode;

-- The 4 pilot transIds (TUM-2026-00060, 00062, 00063, 00064). Refunds are requested in Comgate and still pending ("Čeká na refundaci"); seats are released without waiting for completion.
create temp table confirmed (provider_ref text primary key) on commit drop;
insert into confirmed values ('F5QR-W9BM-OTWF'), ('R86T-OSYI-FCFG'), ('6HIV-OMD3-6R8D'), ('5I52-CNSI-CV87');

create temp table p on commit drop as
  select 'BROWN'::text as pilot_category, 500::bigint as pilot_price_minor, 4 as expected;

create temp table tgt on commit drop as
select o.id as order_id, o.order_number, a.id as attempt_id, a.provider_ref, t.id as ticket_id, s.id as seat_id,
       os.price_minor, os.currency
  from confirmed c
  join public.payment_attempts a on a.provider = 'comgate' and a.status = 'PAID' and a.provider_ref = c.provider_ref
  join public.orders o on o.id = a.order_id and o.status = 'PAID'
  join public.order_seats os on os.order_id = o.id
  join public.seats s on s.id = os.seat_id
  join public.tickets t on t.order_id = o.id and t.seat_id = s.id and t.status = 'VALID'
  join public.seat_allocations al on al.seat_id = s.id and al.order_id = o.id and al.status = 'SOLD', p
 where os.price_category_name = p.pilot_category and os.price_minor = p.pilot_price_minor
   and not exists (select 1 from public.refunds r where r.order_id = o.id);

create temp table before on commit drop as
  select (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.orders t) as orders_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.order_id, t.seat_id), '')) from public.order_seats t) as order_seats_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.payment_attempts t) as attempts_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.payment_events t) as events_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.email_outbox t) as outbox_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.tickets t where t.id not in (select ticket_id from tgt)) as other_tickets_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.seat_id), '')) from public.seat_allocations t where t.seat_id not in (select seat_id from tgt)) as other_allocs_hash,
         (select count(*) from public.refunds) as refunds_all,
         (select count(*) from public.seat_allocations) as allocs_all,
         (select count(*) from public.admin_audit_log) as audit_all;

do $$
declare v integer;
begin
  select count(*) into v from confirmed where provider_ref like 'PASTE%';
  if v > 0 then raise exception 'RECONCILE_ABORTED: fill in the confirmed Comgate transIds first'; end if;
  select count(*) into v from tgt;
  if v <> (select expected from p) or (select count(distinct provider_ref) from tgt) <> (select expected from p) then
    raise exception 'RECONCILE_ABORTED: % target(s) matched, expected % (every transId must match one PAID live pilot order with a VALID ticket, SOLD allocation and no refund yet)', v, (select expected from p);
  end if;
  select count(*) into v from tgt t join public.orders o on o.id = t.order_id
   where o.total_minor <> t.price_minor or (select count(*) from public.order_seats x where x.order_id = o.id) <> 1
      or (select amount_minor from public.payment_attempts where id = t.attempt_id) <> t.price_minor;
  if v > 0 then raise exception 'RECONCILE_ABORTED: % order(s) are mixed or not exactly the 5 CZK pilot amount (needs a partial refund: stop)', v; end if;
  select count(*) into v from public.seat_allocations where seat_id in (select seat_id from tgt) and status <> 'SOLD';
  if v > 0 then raise exception 'RECONCILE_ABORTED: allocation not SOLD'; end if;
end $$;

-- 1. Record the requested (pending) refunds and which ticket each one covers.
create temp table new_refunds on commit drop as
with ins as (
  insert into public.refunds (order_id, payment_attempt_id, provider, provider_ref, amount_minor, currency, status, reason)
  select order_id, attempt_id, 'comgate', provider_ref, price_minor, currency, 'PENDING', 'PILOT_REFUND_REQUESTED_IN_COMGATE'
    from tgt
  returning id, order_id
)
select ins.id as refund_id, ins.order_id from ins;

insert into public.refund_tickets (refund_id, ticket_id, order_id)
select n.refund_id, t.ticket_id, t.order_id from new_refunds n join tgt t using (order_id);

-- 2. Void the refunded tickets.
update public.tickets set status = 'VOID', voided_at = now() where id in (select ticket_id from tgt) and status = 'VALID';

-- 3. Release only the corresponding allocations (the seat is free and sellable at its regular price).
delete from public.seat_allocations a using tgt t where a.seat_id = t.seat_id and a.order_id = t.order_id and a.status = 'SOLD';

-- 4. Audit trail (no personal data).
insert into public.admin_audit_log (action, entity_type, entity_id, metadata)
select 'PILOT_REFUND_RECONCILED', 'order', t.order_id::text,
       jsonb_build_object('order_number', t.order_number, 'refund_id', n.refund_id, 'ticket_id', t.ticket_id,
                          'seat_id', t.seat_id, 'provider_ref', t.provider_ref, 'amount_minor', t.price_minor)
  from tgt t join new_refunds n using (order_id);

-- 5. Post-conditions: raise (so nothing can be committed) unless exactly as intended.
do $$
declare b before%rowtype; k integer := (select expected from p);
begin
  select * into b from before;
  if (select count(*) from public.refunds) <> b.refunds_all + k then raise exception 'RECONCILE_VERIFY: refund count'; end if;
  if (select count(*) from public.refunds r join tgt t on t.order_id = r.order_id where r.status = 'PENDING' and r.completed_at is null and r.amount_minor = t.price_minor and r.provider_ref = t.provider_ref and r.payment_attempt_id = t.attempt_id) <> k then raise exception 'RECONCILE_VERIFY: refund rows'; end if;
  if (select count(*) from public.refund_tickets rt join tgt t on t.ticket_id = rt.ticket_id and t.order_id = rt.order_id) <> k then raise exception 'RECONCILE_VERIFY: refund_tickets'; end if;
  if (select count(*) from public.tickets where id in (select ticket_id from tgt) and status = 'VOID' and voided_at is not null) <> k then raise exception 'RECONCILE_VERIFY: tickets not void'; end if;
  if (select count(*) from public.seat_allocations) <> b.allocs_all - k then raise exception 'RECONCILE_VERIFY: allocation count'; end if;
  if exists (select 1 from public.seat_allocations where seat_id in (select seat_id from tgt)) then raise exception 'RECONCILE_VERIFY: pilot seat still allocated'; end if;
  if (select count(*) from public.admin_audit_log) <> b.audit_all + k then raise exception 'RECONCILE_VERIFY: audit rows'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.orders t) <> b.orders_hash then raise exception 'RECONCILE_VERIFY: orders changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.order_id, t.seat_id), '')) from public.order_seats t) <> b.order_seats_hash then raise exception 'RECONCILE_VERIFY: order_seats changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.payment_attempts t) <> b.attempts_hash then raise exception 'RECONCILE_VERIFY: payment_attempts changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.payment_events t) <> b.events_hash then raise exception 'RECONCILE_VERIFY: payment_events changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.email_outbox t) <> b.outbox_hash then raise exception 'RECONCILE_VERIFY: email_outbox changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.tickets t where t.id not in (select ticket_id from tgt)) <> b.other_tickets_hash then raise exception 'RECONCILE_VERIFY: another ticket changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.seat_id), '')) from public.seat_allocations t) <> b.other_allocs_hash then raise exception 'RECONCILE_VERIFY: another allocation changed'; end if;
end $$;

-- 6. The ONE result: the seats as a customer would see them through the real public seat-map function.
with m as (
  select s.value from public.get_public_seat_map((select id from public.events)) j, lateral jsonb_array_elements(j -> 'seats') s
)
select jsonb_pretty(jsonb_build_object(
  'verification', 'PASS (all post-conditions held)',
  'refunded', (select jsonb_agg(jsonb_build_object('order_number', order_number, 'provider_ref', provider_ref, 'amount_minor', price_minor) order by order_number) from tgt),
  'released_seats', (select jsonb_agg(jsonb_build_object(
      'section', m.value ->> 'section', 'row', m.value ->> 'row_label', 'seat', m.value ->> 'seat_number',
      'status', m.value ->> 'status', 'price_minor', (m.value ->> 'price_minor')::bigint) order by m.value ->> 'seat_number')
    from m where (m.value ->> 'id')::uuid in (select seat_id from tgt))));

commit;  -- DRY RUN. To execute (after approval) change this line to COMMIT.
